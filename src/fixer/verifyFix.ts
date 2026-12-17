import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { SonarClient, SonarIssue } from '../triage/sonarClient.js';
import { logEvent } from '../checkpoint/checkpoint.js';

export interface VerifyResult {
  passed: boolean;
  localGatePassed: boolean;
  changedFiles: boolean;
  smellCleared: boolean | null;
  sonarIssueCleared: boolean | null;
  qualityGatePassed: boolean;
  details: string[];
}

function componentRelPath(component: string): string {
  const idx = component.indexOf(':');
  return idx >= 0 ? component.slice(idx + 1) : component;
}

function runVerifyCmd(targetPath: string): { ok: boolean; output: string } {
  const cmd = process.env.NIGHTGATE_VERIFY_CMD || 'npm run lint';
  const result = spawnSync(cmd, {
    cwd: targetPath,
    encoding: 'utf8',
    shell: true,
    env: process.env,
    timeout: Number(process.env.NIGHTGATE_VERIFY_TIMEOUT_MS || 120_000)
  });
  const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
  return { ok: (result.status ?? 1) === 0, output: output.slice(0, 2000) };
}

function gitChanged(targetPath: string, relFile?: string): boolean {
  const status = spawnSync('git', ['status', '--porcelain'], {
    cwd: targetPath,
    encoding: 'utf8'
  });
  if (status.status !== 0) {
    // Not a git repo — fall back to "assume changed" only if file exists
    return relFile ? existsSync(join(targetPath, relFile)) : true;
  }
  const lines = (status.stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  if (!relFile) return true;
  const norm = relFile.replace(/^\.\//, '');
  return lines.some((line) => {
    const path = line.replace(/^[A-Z? ]+\s+/, '').replace(/.* -> /, '');
    return path === norm || path.endsWith('/' + norm) || path.includes(norm);
  });
}

/**
 * Best-effort check that the reported smell is gone from the file.
 * Returns null when we cannot judge (unknown rule / missing file).
 */
function checkSmellCleared(issue: SonarIssue, targetPath: string): boolean | null {
  const rel = componentRelPath(issue.component);
  const abs = resolve(targetPath, rel);
  if (!existsSync(abs)) return null;

  const source = readFileSync(abs, 'utf8');
  const lines = source.split('\n');
  const lineIdx = issue.line ? issue.line - 1 : -1;
  const focus = lineIdx >= 0 && lineIdx < lines.length ? lines[lineIdx] : '';
  const rule = issue.rule.replace(/^(typescript|javascript):/, '');

  if (rule === 'S3504') {
    // var → let/const: the reported line should no longer start a var statement
    if (lineIdx < 0) return !/\bvar\b/.test(source);
    return !/\bvar\b/.test(focus);
  }

  if (rule === 'S4138') {
    // prefer for-of: classic index loop at that line should be gone
    if (lineIdx < 0) return null;
    return !/for\s*\(\s*(var|let|const)\s+\w+\s*=\s*0/.test(focus);
  }

  if (rule === 'S1854' || rule === 'S1481') {
    const m = issue.message.match(/["']([A-Za-z_$][\w$]*)["']/);
    if (!m) return null;
    const name = m[1];
    // Variable should no longer be declared/assigned as a dead local in that area
    const decl = new RegExp(`\\b(var|let|const)\\s+${name}\\b`);
    if (lineIdx >= 0) {
      const window = lines.slice(Math.max(0, lineIdx - 2), lineIdx + 3).join('\n');
      return !decl.test(window);
    }
    return !decl.test(source);
  }

  return null;
}

/**
 * Post-fix verification: Tirion output is not enough.
 * Default gate = local lint/build + working-tree change (+ smell heuristic when possible).
 * Sonar issue clearance / project QG are recorded; required only when env says so.
 */
export async function verifyFix(
  issue: SonarIssue,
  targetPath: string,
  sonarClient: SonarClient,
  options: { dryRun: boolean }
): Promise<VerifyResult> {
  const details: string[] = [];
  const rel = componentRelPath(issue.component);
  const requireQg = process.env.NIGHTGATE_REQUIRE_QG === '1';
  const requireIssueCleared = process.env.NIGHTGATE_REQUIRE_ISSUE_CLEARED === '1';
  const requireChange = process.env.NIGHTGATE_REQUIRE_DIFF !== '0';

  // 1) Local command gate (tsc / lint)
  let localGatePassed = true;
  if (options.dryRun) {
    details.push('dry-run: skipped verify command');
  } else {
    logEvent(`Verify local command for ${issue.key} in ${targetPath}`);
    const local = runVerifyCmd(targetPath);
    localGatePassed = local.ok;
    details.push(
      local.ok
        ? `local gate OK (${process.env.NIGHTGATE_VERIFY_CMD || 'npm run lint'})`
        : `local gate FAILED: ${local.output.slice(0, 400) || 'non-zero exit'}`
    );
  }

  // 2) Something must have changed (Tirion wrote code)
  let changedFiles = true;
  if (options.dryRun) {
    details.push('dry-run: skipped diff check');
  } else if (requireChange) {
    changedFiles = gitChanged(targetPath, rel) || gitChanged(targetPath);
    details.push(
      changedFiles
        ? `working tree changed (focus ${rel})`
        : `no git changes detected after fix (expected touch on ${rel})`
    );
  }

  // 3) Smell heuristic on the component file
  let smellCleared: boolean | null = null;
  if (options.dryRun) {
    smellCleared = true;
    details.push('dry-run: smell check assumed cleared');
  } else {
    smellCleared = checkSmellCleared(issue, targetPath);
    if (smellCleared === null) {
      details.push('smell heuristic: inconclusive (not required)');
    } else {
      details.push(smellCleared ? 'smell heuristic: cleared' : 'smell heuristic: still present');
    }
  }

  // 4) Sonar project quality gate (soft unless REQUIRE_QG)
  let qualityGatePassed = true;
  if (options.dryRun) {
    details.push('dry-run: QG assumed OK');
  } else {
    try {
      qualityGatePassed = await sonarClient.checkQualityGate();
      details.push(`project QG: ${qualityGatePassed ? 'OK/NONE' : 'ERROR'}`);
    } catch (err: any) {
      qualityGatePassed = false;
      details.push(`project QG check failed: ${err.message}`);
    }
  }

  // 5) Issue-level Sonar status (soft unless REQUIRE_ISSUE_CLEARED — needs push + re-analysis)
  let sonarIssueCleared: boolean | null = null;
  if (options.dryRun) {
    sonarIssueCleared = true;
    details.push('dry-run: Sonar issue assumed cleared');
  } else {
    try {
      sonarIssueCleared = await sonarClient.isIssueResolved(issue.key);
      details.push(
        sonarIssueCleared
          ? `Sonar issue ${issue.key} resolved/absent from open set`
          : `Sonar issue ${issue.key} still open (push + re-analyze may be required)`
      );
    } catch (err: any) {
      sonarIssueCleared = null;
      details.push(`Sonar issue status check failed: ${err.message}`);
    }
  }

  const smellOk = smellCleared !== false; // null = inconclusive → allow
  const qgOk = !requireQg || qualityGatePassed;
  const issueOk = !requireIssueCleared || sonarIssueCleared === true;
  const changeOk = !requireChange || options.dryRun || changedFiles;

  const passed = localGatePassed && changeOk && smellOk && qgOk && issueOk;

  logEvent(
    `Verify ${issue.key}: passed=${passed} local=${localGatePassed} diff=${changedFiles} smell=${smellCleared} qg=${qualityGatePassed} issueCleared=${sonarIssueCleared}`
  );

  return {
    passed,
    localGatePassed,
    changedFiles,
    smellCleared,
    sonarIssueCleared,
    qualityGatePassed,
    details
  };
}

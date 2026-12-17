import { mkdirSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CommandSubagentRunner,
  FileSubagentSessionStore,
  InMemoryTraceSink,
  LocalSandbox,
  SubagentSupervisor,
  createShellSubagentProfile
} from '@future-agi/omega-core';
import { SonarClient, SonarIssue } from '../triage/sonarClient.js';
import { logEvent } from '../checkpoint/checkpoint.js';
import { verifyFix, type VerifyResult } from './verifyFix.js';

export interface FixResult {
  success: boolean;
  output: string;
  qualityGatePassed: boolean;
  tirionOk: boolean;
  verified: boolean;
  verify?: VerifyResult;
  mode: 'live' | 'dry-run';
  subagentSessionId?: string;
  subagentStatus?: string;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const WORKER = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../workers/tirion-stdin-worker.mjs'
);

function tirionProfile(issue: SonarIssue, resolvedTarget: string) {
  return createShellSubagentProfile({
    id: 'tirion-fixer',
    name: 'Tirion coding agent (NightGate Fixer)',
    command: process.execPath,
    args: [WORKER],
    cwd: resolvedTarget,
    timeoutMs: Number(process.env.NIGHTGATE_TIRION_TIMEOUT_MS || 300_000),
    description: 'Headless Tirion worker supervised by Omega CommandSubagentRunner / SubagentSupervisor',
    metadata: {
      role: 'fixer',
      issueKey: issue.key,
      rule: issue.rule,
      component: issue.component
    },
    env: {
      NIGHTGATE_DRY_RUN: process.env.NIGHTGATE_DRY_RUN || '0',
      NIGHTGATE_TIRION_CMD: process.env.NIGHTGATE_TIRION_CMD || 'tirion',
      NIGHTGATE_TIRION_WORKDIR: resolvedTarget,
      NIGHTGATE_TIRION_TIMEOUT_MS: process.env.NIGHTGATE_TIRION_TIMEOUT_MS || '300000',
      TIRION_BUILD_PROVIDER: process.env.TIRION_BUILD_PROVIDER || 'google',
      TIRION_BUILD_MODEL: process.env.TIRION_BUILD_MODEL || 'gemini-3.5-flash-lite',
      // Needed so Docker Tirion / host tools remain reachable from the sandbox child
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
      TIRION_LINUX_HOME: process.env.TIRION_LINUX_HOME || ''
    }
  });
}

/**
 * Run Tirion as an Omega-supervised CLI subagent (cookbook 52 pattern).
 * Task goes on stdin → workers/tirion-stdin-worker.mjs → tirion --prompt.
 */
export async function runFixer(
  issue: SonarIssue,
  targetPath: string,
  sonarClient: SonarClient
): Promise<FixResult> {
  const resolvedTarget = resolve(targetPath);
  const dryRun = process.env.NIGHTGATE_DRY_RUN === '1';
  const delayMs = Number(process.env.NIGHTGATE_FIX_DELAY_MS || 0);
  const sessionsDir = resolve('runs');
  if (!existsSync(sessionsDir)) mkdirSync(sessionsDir, { recursive: true });
  const storePath = join(sessionsDir, 'subagent-sessions.json');

  logEvent(
    `Starting Omega→Tirion subagent for ${issue.key} (${issue.rule}) at ${resolvedTarget} mode=${dryRun ? 'dry-run' : 'live'}`
  );

  if (delayMs > 0) {
    logEvent(`Fix delay ${delayMs}ms before Tirion (pull-the-plug window)`);
    await sleep(delayMs);
  }

  const prompt = [
    `Fix SonarQube issue ${issue.key} with rule ${issue.rule}.`,
    `Component: ${issue.component}${issue.line ? `:${issue.line}` : ''}.`,
    `Message: "${issue.message}".`,
    'Keep changes minimal and safe. Do not refactor unrelated code.',
    'Do not use eval or weaken security. Prefer let/const over var, remove unused locals, simple loop refactors only when that is the finding.'
  ].join(' ');

  const profile = tirionProfile(issue, resolvedTarget);
  // inheritEnv true: Docker socket / Tirion home must remain visible for live fixes.
  const sandbox = new LocalSandbox({
    mode: 'local',
    root: resolvedTarget,
    inheritEnv: true
  });
  const store = new FileSubagentSessionStore(storePath);
  const trace = new InMemoryTraceSink();
  const runner = new CommandSubagentRunner({ defaultTimeoutMs: profile.timeoutMs });
  const supervisor = new SubagentSupervisor({
    store,
    runner,
    supervisorId: 'nightgate-fixer'
  });

  try {
    const session = await supervisor.start({
      task: prompt,
      profile,
      sandbox,
      trace,
      parent: { agentId: 'nightgate-triage-fixer-crew' }
    });
    logEvent(`Omega subagent session started id=${session.id} status=${session.status}`);

    const done = await supervisor.wait(session.id);
    const stdout = done.result?.stdout || done.result?.evidence?.stdoutPreview || '';
    const stderr = done.result?.stderr || done.result?.evidence?.stderrPreview || '';
    const output = [stdout, stderr].filter(Boolean).join('\n');
    const tirionOk = done.status === 'succeeded';

    logEvent(
      `Omega subagent finished id=${done.id} status=${done.status} exit=${done.result?.exitCode ?? 'n/a'}`
    );

    if (!tirionOk) {
      return {
        success: false,
        output: output || done.error || `subagent status=${done.status}`,
        qualityGatePassed: false,
        tirionOk: false,
        verified: false,
        mode: dryRun ? 'dry-run' : 'live',
        subagentSessionId: done.id,
        subagentStatus: done.status
      };
    }

    logEvent(`Post-fix verification for ${issue.key}`);
    const verify = await verifyFix(issue, resolvedTarget, sonarClient, { dryRun });
    for (const line of verify.details) {
      logEvent(`  verify: ${line}`);
    }

    const success = tirionOk && verify.passed;
    if (success) {
      logEvent(`Issue ${issue.key} verified OK (local gate + policy checks)`);
    } else {
      logEvent(`Issue ${issue.key} FAILED verification — not marking done`);
    }

    return {
      success,
      output:
        (output || `[omega-subagent] succeeded ${issue.key}`) +
        `\n[verify] ${verify.details.join(' | ')}`,
      qualityGatePassed: verify.qualityGatePassed,
      tirionOk: true,
      verified: verify.passed,
      verify,
      mode: dryRun ? 'dry-run' : 'live',
      subagentSessionId: done.id,
      subagentStatus: done.status
    };
  } catch (err: any) {
    logEvent(`Fixer Omega subagent error for ${issue.key}: ${err.message}`);
    return {
      success: false,
      output: err.message,
      qualityGatePassed: false,
      tirionOk: false,
      verified: false,
      mode: dryRun ? 'dry-run' : 'live'
    };
  } finally {
    supervisor.dispose();
  }
}

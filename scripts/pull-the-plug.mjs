#!/usr/bin/env node
/**
 * Phase 3 pull-the-plug test (no model spend).
 *
 * 1) Start NightGate in dry-run with a long per-issue delay
 * 2) SIGKILL the whole process group after issue #1 is saved and #2 has started
 * 3) Restart and assert issue #1 is skipped (not redone)
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const RUNS = join(ROOT, 'runs');
const STATE = join(RUNS, 'state.json');
const LOG = join(RUNS, 'plug-test-child.log');

function resetRuns() {
  if (existsSync(RUNS)) rmSync(RUNS, { recursive: true, force: true });
  mkdirSync(RUNS, { recursive: true });
}

function readState() {
  if (!existsSync(STATE)) return null;
  return JSON.parse(readFileSync(STATE, 'utf8'));
}

function killTree(child) {
  if (!child.pid) return;
  try {
    // Negative PID = process group (spawned detached)
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already dead */
    }
  }
}

function startChild({ fresh }) {
  const child = spawn(
    process.execPath,
    ['./node_modules/tsx/dist/cli.mjs', 'src/index.ts'],
    {
      cwd: ROOT,
      detached: true,
      env: {
        ...process.env,
        NIGHTGATE_FORCE_FRESH: fresh ? '1' : '0',
        NIGHTGATE_DRY_RUN: '1',
        NIGHTGATE_FIX_DELAY_MS: '5000',
        NIGHTGATE_MAX_ISSUES_PER_NIGHT: '3',
        SONAR_TOKEN: 'sqp_mock_token_phase3',
        SONAR_PROJECT_KEY: 'mock-nightgate'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );

  let out = '';
  const onData = (d) => {
    const s = d.toString();
    out += s;
    process.stdout.write(s);
    appendFileSync(LOG, s);
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);

  return {
    child,
    getOut: () => out,
    exited: new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })))
  };
}

function waitFor(predicate, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      try {
        if (predicate()) return resolve(true);
      } catch {
        /* ignore */
      }
      if (Date.now() - started > timeoutMs) {
        return reject(new Error(`timeout: ${label}`));
      }
      setTimeout(tick, 150);
    };
    tick();
  });
}

console.log('🧪 Pull-the-plug test starting…');
resetRuns();

const run1 = startChild({ fresh: true });

try {
  await waitFor(() => (readState()?.completedIssueKeys?.length || 0) >= 1, 90000, 'first issue completed');
  console.log(`\n⚡ First issue checkpointed: ${readState().completedIssueKeys.join(', ')}`);

  await waitFor(
    () => run1.getOut().includes('BEGIN fix ISSUE-003') || run1.getOut().includes('Processing safe issue ISSUE-003'),
    30000,
    'second issue started'
  );
  console.log('⚡ Second issue started — SIGKILL process group…');
  killTree(run1.child);
  const exit1 = await run1.exited;
  console.log(`⚡ Child stopped signal=${exit1.signal} code=${exit1.code}`);
} catch (err) {
  killTree(run1.child);
  console.error('Failed before kill window:', err.message);
  process.exit(1);
}

const completedBefore = readState()?.completedIssueKeys || [];
if (!completedBefore.includes('ISSUE-001')) {
  console.error('ISSUE-001 missing from state before resume');
  process.exit(1);
}

// Ensure ISSUE-003 did not finish before kill (best-effort)
const completedAtKill = [...completedBefore];
console.log('State at kill:', completedAtKill);

console.log('\n🔄 Restarting (resume)…');
const run2 = startChild({ fresh: false });
const exit2 = await run2.exited;
const out2 = run2.getOut();
const stateFinal = readState();

const skipped =
  out2.includes('already completed') ||
  out2.includes('SKIP completed ISSUE-001') ||
  out2.includes('⏭️ Issue ISSUE-001');

console.log('\n======= RESULT =======');
console.log('resume exit:', exit2.code, 'signal:', exit2.signal);
console.log('ISSUE-001 still completed:', stateFinal?.completedIssueKeys?.includes('ISSUE-001'));
console.log('resume skipped ISSUE-001:', skipped);
console.log('final completed:', stateFinal?.completedIssueKeys);

if (exit2.code === 0 && stateFinal?.completedIssueKeys?.includes('ISSUE-001') && skipped) {
  console.log('✅ Pull-the-plug PASSED');
  process.exit(0);
}

console.error('❌ Pull-the-plug FAILED');
process.exit(1);

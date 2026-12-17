import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { SonarClient } from './triage/sonarClient.js';
import { triageIssues } from './triage/triageAgent.js';
import { runFixer } from './fixer/fixerAgent.js';
import { generateMorningReport } from './reporter/morningReporter.js';
import { CheckpointStore, logEvent, type StateRecord } from './checkpoint/checkpoint.js';
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  toolStep,
  outputStep,
  tool
} from '@future-agi/omega-core';

/** Load agent/.env into process.env without overriding existing vars. */
function loadDotEnv(filePath = '.env') {
  if (!existsSync(filePath)) return;
  for (const line of readFileSync(filePath, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

loadDotEnv();

const RUNS_DIR = 'runs';
const QUEUE_FILE = join(RUNS_DIR, 'queue.json');
const FIX_RESULTS_FILE = join(RUNS_DIR, 'fix-results.json');

function ensureRunsDir() {
  if (!existsSync(RUNS_DIR)) mkdirSync(RUNS_DIR, { recursive: true });
}

function atomicWrite(filePath: string, data: unknown) {
  ensureRunsDir();
  const tmp = `${filePath}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, filePath);
}

function readJson<T>(filePath: string, fallback: T): T {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

/** Cookbook 39-style checkpoint saver: temp file + rename before next superstep. */
export function checkpointSaver(dir: string) {
  return (event: { kind?: string; workflowRunId?: string; checkpoint?: unknown }) => {
    if (event.kind !== 'workflow.checkpointed') return;
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const checkpointFile = join(dir, 'checkpoint.json');
    const payload = { workflowRunId: event.workflowRunId, checkpoint: event.checkpoint };
    writeFileSync(`${checkpointFile}.tmp`, JSON.stringify(payload));
    renameSync(`${checkpointFile}.tmp`, checkpointFile);
    const cp = event.checkpoint as { phase?: string; superstep?: number; nextNodeIds?: string[] };
    appendFileSync(
      join(dir, 'checkpoints.jsonl'),
      JSON.stringify({ phase: cp?.phase, superstep: cp?.superstep, next: cp?.nextNodeIds, at: new Date().toISOString() }) + '\n',
      'utf8'
    );
  };
}

export function readSavedCheckpoint(dir: string) {
  return JSON.parse(readFileSync(join(dir, 'checkpoint.json'), 'utf8'));
}

async function main() {
  console.log('🌙 Starting NightGate Night Shift Omega Crash-Safe Workflow...');
  ensureRunsDir();
  logEvent('NightGate session started');

  const hostUrl = process.env.SONAR_HOST_URL || process.env.SONARQUBE_HOST_URL || 'https://sonarcloud.io';
  const token = process.env.SONAR_TOKEN || process.env.SONARQUBE_TOKEN || 'sqp_mock_token_123456789';
  const projectKey =
    process.env.SONAR_PROJECT_KEY || process.env.SONARQUBE_PROJECT_KEY || 'maannaan_nightgate-target';
  const targetPath = process.env.NIGHTGATE_TARGET_PATH || '../target-playground';
  const maxIssues = Number(process.env.NIGHTGATE_MAX_ISSUES_PER_NIGHT || 12);

  const organization = process.env.SONAR_ORGANIZATION || process.env.SONARQUBE_ORGANIZATION;
  const sonarClient = new SonarClient({ hostUrl, token, projectKey, organization });
  const issueStateStore = new CheckpointStore(RUNS_DIR);
  const issueState = issueStateStore.loadState();

  const workflow = defineWorkflow({
    id: 'nightgate-workflow',
    name: 'NightGate Crash-Safe Workflow',
    steps: [
      inputStep(),
      toolStep('triage', 'triage_issues', {
        arguments: { allowlistPath: 'config/allowlist.json' }
      }),
      toolStep('execute_fixes', 'fix_issues', {
        arguments: { targetPath }
      }),
      toolStep('morning_report', 'generate_report', {}),
      outputStep('final', { inputFrom: 'nodes.morning_report.content' })
    ]
  }).workflow;

  const tools = new ToolRegistry();

  tools.register(
    tool({
      name: 'triage_issues',
      description: 'Fetch Sonar issues and triage using allowlist; persist queue to disk',
      inputSchema: { allowlistPath: 'string' },
      execute: async () => {
        console.log(`📋 Triaging open SonarQube issues for project ${projectKey}...`);
        const result = await triageIssues(sonarClient, 'config/allowlist.json');
        const queue = {
          safeIssues: result.safeIssues.slice(0, maxIssues),
          skippedIssues: result.skippedIssues,
          at: new Date().toISOString()
        };
        atomicWrite(QUEUE_FILE, queue);
        issueState.skippedIssueKeys = result.skippedIssues.map((s) => s.issue.key);
        issueState.lastRunTimestamp = new Date().toISOString();
        issueStateStore.saveState(issueState);
        logEvent(`Triage complete: ${queue.safeIssues.length} safe, ${result.skippedIssues.length} skipped`);
        console.log(
          `✅ Triage complete: ${queue.safeIssues.length} safe issues queued, ${result.skippedIssues.length} skipped.`
        );
        // Omega tools require JsonValue — serialize plain objects
        return JSON.parse(JSON.stringify(queue));
      }
    })
  );

  tools.register(
    tool({
      name: 'fix_issues',
      description: 'Run Tirion on each queued safe issue; require post-fix verification',
      inputSchema: { targetPath: 'string' },
      execute: async (input: { targetPath?: string }) => {
        const queue = readJson<{
          safeIssues: Array<{ key: string; rule: string; component: string; message: string }>;
          skippedIssues: unknown[];
        }>(QUEUE_FILE, { safeIssues: [], skippedIssues: [] });

        const resolvedTarget = input.targetPath || targetPath;
        const fixResults: Array<{
          issueKey: string;
          success: boolean;
          qualityGatePassed: boolean;
          tirionOk: boolean;
          verified: boolean;
          output: string;
          verifyDetails?: string[];
          subagentSessionId?: string;
          subagentStatus?: string;
        }> = [];

        for (const issue of queue.safeIssues) {
          if (issueState.completedIssueKeys.includes(issue.key)) {
            console.log(`⏭️ Issue ${issue.key} already completed. Skipping.`);
            logEvent(`SKIP completed ${issue.key}`);
            continue;
          }
          if (issueState.failedIssueKeys.includes(issue.key)) {
            console.log(`⏭️ Issue ${issue.key} previously failed. Skipping.`);
            logEvent(`SKIP failed ${issue.key}`);
            continue;
          }

          console.log(`🛠️ Processing safe issue ${issue.key} (Rule: ${issue.rule})...`);
          logEvent(`BEGIN fix ${issue.key}`);
          const fixRes = await runFixer(issue as any, resolvedTarget, sonarClient);
          fixResults.push({
            issueKey: issue.key,
            success: fixRes.success,
            qualityGatePassed: fixRes.qualityGatePassed,
            tirionOk: fixRes.tirionOk,
            verified: fixRes.verified,
            output: fixRes.output,
            verifyDetails: fixRes.verify?.details,
            subagentSessionId: fixRes.subagentSessionId,
            subagentStatus: fixRes.subagentStatus
          });

          // Done only when Tirion succeeded AND post-fix verification passed.
          if (fixRes.success && fixRes.verified) {
            issueState.completedIssueKeys.push(issue.key);
            console.log(
              `✨ Issue ${issue.key} verified (tirion=ok qg=${fixRes.qualityGatePassed ? 'ok/none' : 'not-ok'}).`
            );
          } else {
            if (!issueState.failedIssueKeys.includes(issue.key)) {
              issueState.failedIssueKeys.push(issue.key);
            }
            const why = !fixRes.tirionOk
              ? 'Tirion failed'
              : `verification failed: ${(fixRes.verify?.details || []).join('; ') || 'unknown'}`;
            console.log(`❌ Issue ${issue.key} — ${why}`);
          }
          issueState.lastRunTimestamp = new Date().toISOString();
          issueStateStore.saveState(issueState);
          atomicWrite(FIX_RESULTS_FILE, { fixResults, at: new Date().toISOString() });
        }

        atomicWrite(FIX_RESULTS_FILE, { fixResults, at: new Date().toISOString() });
        logEvent(`Fixer complete: ${fixResults.length} attempts`);
        return { fixResults };
      }
    })
  );

  tools.register(
    tool({
      name: 'generate_report',
      description: 'Write morning report from queue + fix results + issue state',
      inputSchema: {},
      execute: async () => {
        const queue = readJson<{
          skippedIssues: Array<{ issue: unknown; reason: string }>;
        }>(QUEUE_FILE, { skippedIssues: [] });
        const { fixResults } = readJson<{ fixResults: Array<{ issueKey: string; success: boolean; qualityGatePassed: boolean }> }>(
          FIX_RESULTS_FILE,
          { fixResults: [] }
        );

        let fixedCount = 0;
        let failedCount = 0;
        for (const res of fixResults) {
          if (res.success) fixedCount++;
          else failedCount++;
        }

        const state: StateRecord = issueStateStore.loadState();
        const report = await generateMorningReport({
          state,
          skippedIssues: queue.skippedIssues || [],
          fixedCount,
          failedCount
        });
        console.log(`📄 Morning report generated at ${report.reportPath}`);
        if (report.notify.attempted) {
          console.log(
            report.notify.ok
              ? `📣 Morning notify delivered (${report.notify.channel})`
              : `⚠️ Morning notify failed (${report.notify.channel}): ${report.notify.error}`
          );
        } else {
          console.log('📣 Morning notify skipped (no webhook configured)');
        }
        logEvent(`Morning report written: ${report.reportPath}; notify=${JSON.stringify(report.notify)}`);
        return JSON.parse(
          JSON.stringify({
            reportPath: report.reportPath,
            fixedCount,
            failedCount,
            notify: report.notify
          })
        );
      }
    })
  );

  const runtime = new OmegaRuntime({ tools });
  const runner = new AgentWorkflowRunner({
    runtime,
    onEvent: checkpointSaver(RUNS_DIR)
  });

  const inputData = { projectKey, targetPath };
  const checkpointFile = join(RUNS_DIR, 'checkpoint.json');

  let result;
  if (existsSync(checkpointFile) && process.env.NIGHTGATE_FORCE_FRESH !== '1') {
    console.log('🔄 Resuming workflow from saved checkpoint...');
    const { checkpoint } = readSavedCheckpoint(RUNS_DIR);
    result = await runner.resume(workflow, { input: inputData }, { checkpoint });
  } else {
    console.log('🚀 Starting new workflow execution...');
    result = await runner.run(workflow, { input: inputData });
  }

  console.log(`✨ Workflow finished with status: ${result.status}`);
  logEvent(`NightGate session ended with status ${result.status}`);
}

main().catch((err) => {
  console.error('Fatal error in NightGate runner:', err);
  logEvent(`Fatal error: ${err?.message || err}`);
  process.exit(1);
});

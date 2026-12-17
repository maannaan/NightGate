#!/usr/bin/env node
/**
 * Omega CLI subagent worker (cookbook 52 style).
 * Reads the fix task from stdin, runs Tirion headlessly (or dry-run).
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const task = readFileSync(0, 'utf8').trim();
if (!task) {
  console.error('tirion-stdin-worker: empty task on stdin');
  process.exit(2);
}

if (process.env.NIGHTGATE_DRY_RUN === '1') {
  console.log(`[dry-run] Omega→Tirion worker received task (${task.length} chars)`);
  console.log(task.slice(0, 240));
  process.exit(0);
}

const tirionCmd = process.env.NIGHTGATE_TIRION_CMD || 'tirion';
const workdir = resolve(process.env.NIGHTGATE_TIRION_WORKDIR || process.cwd());

const result = spawnSync(tirionCmd, ['--prompt', task], {
  cwd: workdir,
  encoding: 'utf8',
  env: process.env,
  timeout: Number(process.env.NIGHTGATE_TIRION_TIMEOUT_MS || 300000)
});

if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);

if (result.error) {
  console.error(`tirion-stdin-worker: ${result.error.message}`);
  process.exit(1);
}

process.exit(result.status ?? 1);

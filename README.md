# NightGate

Safe SonarQube auto-fix night crew. **Omega** runs the shift; **Tirion** is the only code writer; risky issues wait for morning.

Public repo: [`maannaan/NightGate`](https://github.com/maannaan/NightGate). Target backlog: [`maannaan/nightgate-target`](https://github.com/maannaan/nightgate-target).

## What it does

1. **Triage** — fetch unresolved SonarCloud issues, keep allowlisted rules, skip the rest with reasons  
2. **Fixer** — Omega supervises Tirion as a **CLI subagent** (cookbook 52). Task → stdin → `workers/tirion-stdin-worker.mjs` → `tirion --prompt`.  
3. **Verify** — fail-closed post-fix gate: target `npm run lint` (or `NIGHTGATE_VERIFY_CMD`), git diff must show a change, smell heuristic when possible; Sonar QG / issue clearance logged (optional hard require via env).  
4. **Morning report** — markdown in `reports/` + optional **Discord/Slack webhook** handoff (`NIGHTGATE_NOTIFY_WEBHOOK`)

**Best-tier loop:** Omega orchestrates · Tirion is the only writer · allowlist skips unsafe · verify before done · checkpoints survive SIGKILL.

## Safety policy

- Only rules in `config/allowlist.json` are auto-fixed (e.g. unused locals, `var`→`let`/`const`, simple for-of)  
- **Never** auto-fix: eval/dynamic code (`S1523`), empty catch (`S2486`), security hotspots, multi-file refactors  
- Tirion failure is a **failure** (no fake success)  
- Tirion OK without verification is still a **failure** (lint/diff/smell gate)  
- No auto-merge — you review in the morning  

## Setup

```bash
cd agent
cp .env.example .env   # set SONAR_TOKEN, paths
npm install
npm run build
```

Intel Mac Tirion (Docker):

```bash
NIGHTGATE_TIRION_CMD=../tooling/tirion-prompt.sh
```

Target app (debt sandbox): `../target-playground` → GitHub `maannaan/nightgate-target` (14 TS modules; ~67 allowlisted S1854/S4138 findings for the overnight queue).

## Commands

| Command | Purpose |
|---|---|
| `npm start` | Run a night shift (loads `.env`) |
| `npm run fetch-issues` | Dump live Sonar issues + rule histogram |
| `npm run plug-test` | Pull-the-plug crash/resume (dry-run, no model spend) |
| `NIGHTGATE_FORCE_FRESH=1 npm start` | Ignore workflow checkpoint; still honors completed issue keys in `runs/state.json` |
| `NIGHTGATE_DRY_RUN=1 npm start` | Simulate Tirion (hardening / demos) |
| `NIGHTGATE_REQUIRE_QG=1` | Also require project quality gate OK |
| `NIGHTGATE_REQUIRE_ISSUE_CLEARED=1` | Also require Sonar issue resolved (needs push + re-analyze) |
| `NIGHTGATE_NOTIFY_WEBHOOK=…` | Post morning report to Discord or Slack incoming webhook |
| `npm run notify-test` | Re-send latest `reports/morning-*.md` to the configured webhook |

## Pull-the-plug

```bash
npm run plug-test
```

Kills the process after the first issue is checkpointed, restarts, and asserts that issue is **not** redone.

## 6-hour unattended run (hackathon window only)

During Dec 17–23:

```bash
# real Sonar + Tirion; leave running ≥6h
npm start
# keep laptop awake; do not answer agent prompts
# evidence: runs/*.log, runs/checkpoints.jsonl, reports/morning-*.md
```

## Layout

```
src/triage/     Sonar client + allowlist filter
src/fixer/      Omega→Tirion CLI subagent + post-fix verify
workers/        tirion-stdin-worker.mjs
src/checkpoint/ atomic state.json
src/reporter/   morning markdown + Discord/Slack notify
config/         allowlist.json
runs/           checkpoints, logs, queue, subagent-sessions.json
reports/        morning handoff
```

## Stack

- Node / TypeScript  
- `@future-agi/omega-core` (+ sdk/memory) — crash-safe workflow  
- Tirion (Docker on Intel Mac) — only writer  
- SonarQube Cloud — issue source + project gate status  

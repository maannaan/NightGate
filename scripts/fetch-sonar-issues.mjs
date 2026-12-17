#!/usr/bin/env node
/**
 * Phase 2 helper: fetch live SonarCloud issues and print rule-key histogram.
 * Usage (from agent/): node --env-file=.env scripts/fetch-sonar-issues.mjs
 */
import { writeFileSync } from 'node:fs';

const host = (process.env.SONAR_HOST_URL || 'https://sonarcloud.io').replace(/\/$/, '');
const token = process.env.SONAR_TOKEN || process.env.SONARQUBE_TOKEN;
const projectKey = process.env.SONAR_PROJECT_KEY || 'maannaan_nightgate-target';
const organization = process.env.SONAR_ORGANIZATION || 'maannaan';

if (!token || token.startsWith('sqp_mock')) {
  console.error('Missing real SONAR_TOKEN. Create one at https://sonarcloud.io/account/security');
  console.error('Then put it in agent/.env and re-run.');
  process.exit(1);
}

const params = new URLSearchParams({
  componentKeys: projectKey,
  resolved: 'false',
  ps: '100'
});
// Do not pass organization — wrong org key returns 0 issues on SonarCloud.

const url = `${host}/api/issues/search?${params}`;
const res = await fetch(url, {
  headers: {
    Authorization: 'Basic ' + Buffer.from(`${token}:`).toString('base64'),
    Accept: 'application/json'
  }
});

if (!res.ok) {
  console.error('API error', res.status, await res.text());
  process.exit(1);
}

const data = await res.json();
const issues = data.issues || [];
const byRule = {};
for (const i of issues) {
  byRule[i.rule] = (byRule[i.rule] || 0) + 1;
}

console.log(`Project ${projectKey}: ${issues.length} unresolved issues (total reported ${data.total})`);
console.log('\nRule histogram:');
for (const [rule, n] of Object.entries(byRule).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${n}\t${rule}`);
}

const out = {
  fetchedAt: new Date().toISOString(),
  projectKey,
  total: data.total,
  issues: issues.map((i) => ({
    key: i.key,
    rule: i.rule,
    severity: i.severity,
    type: i.type,
    component: i.component,
    line: i.line,
    message: i.message
  })),
  byRule
};
writeFileSync('runs/sonar-issues-live.json', JSON.stringify(out, null, 2));
console.log('\nWrote runs/sonar-issues-live.json');

#!/usr/bin/env node
/**
 * Re-send the latest morning report markdown to Discord/Slack webhook.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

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

const url = (
  process.env.NIGHTGATE_NOTIFY_WEBHOOK ||
  process.env.DISCORD_WEBHOOK_URL ||
  process.env.SLACK_WEBHOOK_URL ||
  ''
).trim();

if (!url) {
  console.error('Set NIGHTGATE_NOTIFY_WEBHOOK (or DISCORD_WEBHOOK_URL / SLACK_WEBHOOK_URL) in .env');
  process.exit(2);
}

const reportsDir = join(process.cwd(), 'reports');
if (!existsSync(reportsDir)) {
  console.error('No reports/ directory. Run a night shift first.');
  process.exit(1);
}

const files = readdirSync(reportsDir)
  .filter((f) => f.startsWith('morning-') && f.endsWith('.md'))
  .sort();
if (files.length === 0) {
  console.error('No morning-*.md reports found.');
  process.exit(1);
}

const latest = files[files.length - 1];
const content = readFileSync(join(reportsDir, latest), 'utf8');
const title = content.split('\n')[0].replace(/^#\s*/, '') || latest;

const isDiscord = url.includes('discord.com/api/webhooks') || url.includes('discordapp.com/api/webhooks');
const isSlack = url.includes('hooks.slack.com');
const truncated = content.length > 1700 ? `${content.slice(0, 1680)}\n…(truncated)` : content;

let payload;
if (isDiscord) {
  payload = { username: 'NightGate', content: `**${title}**\n\`\`\`md\n${truncated}\n\`\`\`` };
} else if (isSlack) {
  payload = {
    text: title,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: title.slice(0, 150) } },
      { type: 'section', text: { type: 'mrkdwn', text: truncated.slice(0, 2900) } }
    ]
  };
} else {
  payload = { text: `${title}\n\n${truncated}` };
}

const response = await fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload)
});

const body = await response.text();
console.log(JSON.stringify({ file: latest, status: response.status, ok: response.ok, body: body.slice(0, 200) }, null, 2));
if (!response.ok) process.exit(1);
console.log('✅ Notify sent');

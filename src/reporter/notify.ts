import { logEvent } from '../checkpoint/checkpoint.js';

export type NotifyChannel = 'discord' | 'slack' | 'generic';

export interface NotifyResult {
  attempted: boolean;
  ok: boolean;
  channel: NotifyChannel | null;
  status?: number;
  error?: string;
}

function detectChannel(url: string, explicit?: string): NotifyChannel {
  const forced = (explicit || process.env.NIGHTGATE_NOTIFY_CHANNEL || '').toLowerCase();
  if (forced === 'discord' || forced === 'slack' || forced === 'generic') return forced;
  if (url.includes('discord.com/api/webhooks') || url.includes('discordapp.com/api/webhooks')) {
    return 'discord';
  }
  if (url.includes('hooks.slack.com')) return 'slack';
  return 'generic';
}

function resolveWebhookUrl(): string | null {
  const url =
    process.env.NIGHTGATE_NOTIFY_WEBHOOK ||
    process.env.DISCORD_WEBHOOK_URL ||
    process.env.SLACK_WEBHOOK_URL ||
    '';
  const trimmed = url.trim();
  return trimmed || null;
}

/** Discord content limit is 2000; leave headroom for wrapping. */
function truncate(text: string, max = 1800): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 20)}\n…(truncated)`;
}

function buildPayload(channel: NotifyChannel, markdown: string, title: string): Record<string, unknown> {
  const body = truncate(markdown);
  if (channel === 'discord') {
    return {
      username: 'NightGate',
      content: `**${title}**\n\`\`\`md\n${truncate(markdown, 1700)}\n\`\`\``
    };
  }
  if (channel === 'slack') {
    return {
      text: title,
      blocks: [
        {
          type: 'header',
          text: { type: 'plain_text', text: title.slice(0, 150) }
        },
        {
          type: 'section',
          text: { type: 'mrkdwn', text: truncate(markdown.replace(/^#+\s*/gm, '*').slice(0, 2900), 2900) }
        }
      ]
    };
  }
  return { text: `${title}\n\n${body}`, content: body, markdown: body };
}

/**
 * Post morning report to Discord / Slack incoming webhook.
 * No-op when no webhook URL is configured (local markdown still written).
 */
export async function deliverMorningNotify(markdown: string, title: string): Promise<NotifyResult> {
  const url = resolveWebhookUrl();
  if (!url) {
    logEvent('Notify skipped: no NIGHTGATE_NOTIFY_WEBHOOK / DISCORD_WEBHOOK_URL / SLACK_WEBHOOK_URL');
    return { attempted: false, ok: true, channel: null };
  }

  const channel = detectChannel(url);
  const payload = buildPayload(channel, markdown, title);

  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!response.ok) {
      const errBody = await response.text();
      const error = `${response.status} ${errBody.slice(0, 200)}`;
      logEvent(`Notify FAILED (${channel}): ${error}`);
      return { attempted: true, ok: false, channel, status: response.status, error };
    }
    logEvent(`Notify delivered via ${channel} webhook`);
    return { attempted: true, ok: true, channel, status: response.status };
  } catch (err: any) {
    const error = err?.message || String(err);
    logEvent(`Notify error (${channel}): ${error}`);
    return { attempted: true, ok: false, channel, error };
  }
}

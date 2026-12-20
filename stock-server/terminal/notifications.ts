/**
 * Scheduled-task completion notifications.
 *
 * Configuration is stored in SQLite (single row) and falls back to env vars:
 *   INVEST_NOTIFY_WEBHOOKS          comma/newline separated URLs
 *   INVEST_NOTIFY_TELEGRAM_BOT_TOKEN
 *   INVEST_NOTIFY_TELEGRAM_CHAT_ID
 *
 * Webhook URLs are auto-detected and formatted for common providers:
 * - WeCom (企业微信) bot webhook
 * - DingTalk (钉钉) robot webhook
 * - Feishu / Lark bot webhook
 * - ServerChan (Server酱 sctapi.ftqq.com)
 * - ntfy (ntfy.sh / self-hosted host containing "ntfy")
 * - generic JSON webhook
 */

import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface NotificationConfig {
  enabled: boolean;
  webhooks: string[];
  telegramBotToken: string;
  telegramChatId: string;
}

export interface NotificationResult {
  target: string;
  ok: boolean;
  error?: string;
}

export interface TaskNotificationPayload {
  taskId: number;
  taskTitle: string;
  status: 'success' | 'failed';
  result: string | null;
  error: string | null;
  sessionId: string;
  startedAt: string;
  finishedAt: string;
}

const MAX_BODY_CHARS = 2500;
const SEND_TIMEOUT_MS = 10_000;

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

function splitWebhookList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map(item => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean);
  }
  if (typeof value === 'string') {
    return value
      .split(/[\n,]+/)
      .map(item => item.trim())
      .filter(Boolean);
  }
  return [];
}

export function normalizeNotificationConfig(
  value: Partial<NotificationConfig> | null | undefined,
): NotificationConfig {
  return {
    enabled: value?.enabled !== false,
    webhooks: splitWebhookList(value?.webhooks),
    telegramBotToken:
      typeof value?.telegramBotToken === 'string'
        ? value.telegramBotToken.trim()
        : '',
    telegramChatId:
      typeof value?.telegramChatId === 'string'
        ? value.telegramChatId.trim()
        : '',
  };
}

function envNotificationConfig(): NotificationConfig {
  const webhooks = splitWebhookList(process.env.INVEST_NOTIFY_WEBHOOKS ?? '');
  const telegramBotToken = (
    process.env.INVEST_NOTIFY_TELEGRAM_BOT_TOKEN ?? ''
  ).trim();
  const telegramChatId = (process.env.INVEST_NOTIFY_TELEGRAM_CHAT_ID ?? '').trim();
  const hasTargets =
    webhooks.length > 0 || (Boolean(telegramBotToken) && Boolean(telegramChatId));
  const enabledSetting = process.env.INVEST_NOTIFY_ENABLED;
  const enabled =
    enabledSetting === undefined
      ? hasTargets
      : !['0', 'false', 'no', 'off'].includes(enabledSetting.trim().toLowerCase());
  return {
    enabled,
    webhooks,
    telegramBotToken,
    telegramChatId,
  };
}

export class NotificationStore {
  private readonly db: Database;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.run('PRAGMA journal_mode = WAL;');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS notification_config (
        id     INTEGER PRIMARY KEY CHECK (id = 1),
        config TEXT NOT NULL
      );
    `);
  }

  load(): NotificationConfig {
    try {
      const row = this.db
        .query('SELECT config FROM notification_config WHERE id = 1')
        .get() as { config: string } | null;
      if (row) {
        return normalizeNotificationConfig(
          JSON.parse(row.config) as Partial<NotificationConfig>,
        );
      }
    } catch {
      // Corrupt/missing row falls back to env config.
    }
    return envNotificationConfig();
  }

  save(config: NotificationConfig): NotificationConfig {
    const normalized = normalizeNotificationConfig(config);
    this.db
      .query(
        `INSERT INTO notification_config (id, config)
         VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET config = excluded.config`,
      )
      .run(JSON.stringify(normalized));
    return normalized;
  }

  close(): void {
    this.db.close();
  }
}

export function hasNotificationTargets(config: NotificationConfig): boolean {
  return (
    config.webhooks.length > 0 ||
    (Boolean(config.telegramBotToken) && Boolean(config.telegramChatId))
  );
}

async function postWithTimeout(
  url: string,
  init: RequestInit,
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    if (!response.ok) {
      const detail = await response
        .text()
        .then(text => text.trim().slice(0, 240))
        .catch(() => '');
      throw new Error(
        `HTTP ${response.status}${detail ? `: ${detail}` : ''}`,
      );
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error(`请求超时（${SEND_TIMEOUT_MS / 1000}s）`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function sendWebhook(
  url: string,
  title: string,
  body: string,
): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('无效的 webhook 地址');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('webhook 仅支持 http/https');
  }
  const host = parsed.hostname.toLowerCase();
  const text = `${title}\n\n${body}`;

  // 企业微信群机器人
  if (host.includes('qyapi.weixin.qq.com')) {
    await postWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: { content: `**${title}**\n${body}` },
      }),
    });
    return;
  }

  // 钉钉群机器人
  if (host.includes('oapi.dingtalk.com') || host.includes('api.dingtalk.com')) {
    await postWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: { title, text: `### ${title}\n\n${body}` },
      }),
    });
    return;
  }

  // 飞书 / Lark 机器人
  if (
    host.includes('open.feishu.cn') ||
    host.includes('open.larksuite.com')
  ) {
    await postWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msg_type: 'text',
        content: { text },
      }),
    });
    return;
  }

  // Server酱（URL 形如 https://sctapi.ftqq.com/<KEY>.send）
  if (host.includes('sctapi.ftqq.com')) {
    await postWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ title, desp: body }).toString(),
    });
    return;
  }

  // ntfy（https://ntfy.sh/<topic> 或自建 ntfy 域名）
  if (host === 'ntfy.sh' || host.includes('ntfy')) {
    await postWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      body: text,
    });
    return;
  }

  // 通用 JSON webhook
  await postWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title,
      body,
      text,
      source: 'StockAssistant',
    }),
  });
}

async function sendTelegram(
  token: string,
  chatId: string,
  title: string,
  body: string,
): Promise<void> {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  await postWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: `${title}\n\n${body}`,
      disable_web_page_preview: true,
    }),
  });
}

export function formatTaskNotification(
  payload: TaskNotificationPayload,
): { title: string; body: string } {
  const success = payload.status === 'success';
  const title = success
    ? `✅ StockAssistant 定时任务完成：${payload.taskTitle}`
    : `❌ StockAssistant 定时任务失败：${payload.taskTitle}`;
  const raw = success
    ? payload.result?.trim() || '任务已完成（无文本结果）'
    : `错误：${payload.error?.trim() || '未知错误'}`;
  return { title, body: truncate(raw, MAX_BODY_CHARS) };
}

export async function sendNotification(
  config: NotificationConfig,
  payload: { title: string; body: string },
  options: { force?: boolean } = {},
): Promise<NotificationResult[]> {
  if (!config.enabled && !options.force) return [];
  if (!hasNotificationTargets(config)) return [];

  const jobs: Array<Promise<NotificationResult>> = [];

  for (const webhook of config.webhooks) {
    jobs.push(
      sendWebhook(webhook, payload.title, payload.body).then(
        () => ({ target: webhook, ok: true }),
        (error: unknown) => ({
          target: webhook,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
      ),
    );
  }

  if (config.telegramBotToken && config.telegramChatId) {
    const target = `telegram:${config.telegramChatId}`;
    jobs.push(
      sendTelegram(
        config.telegramBotToken,
        config.telegramChatId,
        payload.title,
        payload.body,
      ).then(
        () => ({ target, ok: true }),
        (error: unknown) => ({
          target,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        }),
      ),
    );
  }

  return Promise.all(jobs);
}

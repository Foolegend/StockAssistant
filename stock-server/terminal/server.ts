/**
 * PTY + WebSocket server that exposes StockAssistant CLI sessions.
 *
 * Sessions are persisted in SQLite (metadata + bounded terminal output), so the
 * sidebar keeps them across backend restarts. The live PTY cannot survive a
 * restart: on re-attach the server starts a new CLI, resuming the CLI's own
 * session file (`--resume`) when it exists, otherwise creating it with the same
 * id (`--session-id`).
 *
 * HTTP:
 *   GET    /health
 *   GET    /sessions
 *   POST   /sessions
 *   DELETE /sessions
 *   PATCH  /sessions/:id                      (rename)
 *   DELETE /sessions/:id
 *   GET    /sessions/export
 *   GET    /sessions/:id/output
 *   GET    /sessions/:id/transcript
 *   GET    /sessions/:id/transcript/stream   (SSE, live transcript)
 *   GET    /files/<repo-relative path>        (artifacts under out/)
 *   GET    /app/update                        (latest Android APK update metadata)
 *   GET    /speech/status                     (offline voice input availability)
 *   POST   /speech/transcribe                 (WAV body -> local SenseVoice transcript)
 *   GET    /agent/preferences
 *   POST   /agent/preferences
 *   PATCH  /agent/preferences/:id
 *   DELETE /agent/preferences/:id
 *   GET    /agent/scheduled-tasks
 *   POST   /agent/scheduled-tasks
 *   PATCH  /agent/scheduled-tasks/:id
 *   DELETE /agent/scheduled-tasks/:id
 *   POST   /agent/scheduled-tasks/:id/run      (run now)
 *   GET    /agent/scheduled-tasks/:id/runs     (run history)
 *   GET    /agent/notifications/config
 *   PATCH  /agent/notifications/config
 *   POST   /agent/notifications/test
 *
 * WebSocket:
 *   /terminal/ws?session=<id>&cols=<n>&rows=<n>
 *   client -> server: {"type":"input","data":"..."} / {"type":"resize","cols":N,"rows":N}
 *   server -> client: session buffer replay + raw ANSI output
 */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { networkInterfaces } from 'node:os';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import type { ServerWebSocket } from 'bun';
import { loadStockExtensions } from '../lib/catalog';
import { PreferenceStore, type Preference } from './preferences';
import {
  computeNextRun,
  normalizeTaskTime,
  ScheduledTaskStore,
  TaskScheduler,
} from './scheduler';
import { SessionStore } from './store';
import {
  formatTaskNotification,
  hasNotificationTargets,
  NotificationStore,
  normalizeNotificationConfig,
  sendNotification,
  type NotificationConfig,
} from './notifications';
import {
  clearTranscriptCache,
  detectPendingApproval,
  hasCliSession,
  prepareCliSessionResume,
  readTranscript,
  stripAnsi,
  type Transcript,
} from './transcript';
import {
  MAX_SPEECH_AUDIO_BYTES,
  SpeechError,
  speechStatus,
  transcribeWav,
} from './speech';
import { buildTerminalLaunch } from './wiring';

const serverDir = import.meta.dir;
const stockRoot = join(serverDir, '..');
const repoRoot = join(stockRoot, '..');

const host =
  process.env.INVEST_TERMINAL_HOST ??
  process.env.INVEST_SERVER_HOST ??
  '127.0.0.1';
const port = Number(
  process.env.INVEST_TERMINAL_PORT ?? process.env.INVEST_SERVER_PORT ?? 8015,
);
const dbPath =
  process.env.INVEST_TERMINAL_DB ??
  process.env.STOCK_CHECKPOINT_DB ??
  join(stockRoot, 'data', 'terminal-sessions.db');

const STATIC_ROOT = join(repoRoot, 'stock-ui', 'dist', 'stock-ui', 'browser');
const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
};

const tokenFile =
  process.env.INVEST_TERMINAL_TOKEN_FILE ??
  join(stockRoot, 'data', 'terminal-token.txt');

function loadOrCreateAuthToken(): string {
  const envToken = (process.env.INVEST_TERMINAL_TOKEN ?? '').trim();
  if (envToken) return envToken;
  try {
    const existing = readFileSync(tokenFile, 'utf8').trim();
    if (existing) return existing;
  } catch {
    // Generate a new token below.
  }
  const token = randomBytes(24).toString('hex');
  try {
    mkdirSync(dirname(tokenFile), { recursive: true });
    writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  } catch (error) {
    console.warn('failed to persist pairing token:', error);
  }
  return token;
}

const authToken = loadOrCreateAuthToken();

const publicUrlFile =
  process.env.INVEST_PUBLIC_URL_FILE ??
  join(stockRoot, 'data', 'public-url.txt');

/**
 * Public HTTPS address written by the remote-access helper (e.g. Tailscale
 * Funnel), or configured via INVEST_PUBLIC_URL. Shown in the local connection
 * dialog so the user can copy it into the mobile app.
 */
function loadPublicUrl(): string | null {
  const envUrl = (process.env.INVEST_PUBLIC_URL ?? '').trim();
  if (envUrl) return envUrl.replace(/\/+$/, '');
  try {
    const raw = readFileSync(publicUrlFile, 'utf8')
      .replace(/^\uFEFF/, '')
      .trim();
    if (raw) return raw.replace(/\/+$/, '');
  } catch {
    // No public URL configured.
  }
  return null;
}

function requestAddress(server: unknown, request: Request): string | null {
  try {
    const candidate = server as {
      requestIP?: (request: Request) => { address?: string } | null;
    };
    return candidate.requestIP?.(request)?.address ?? null;
  } catch {
    return null;
  }
}

function isLoopbackAddress(address: string | null): boolean {
  if (!address) return false;
  const normalized = address.replace(/^::ffff:/i, '');
  return (
    normalized === '::1' ||
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized.startsWith('127.')
  );
}

function safeTokenEqual(presented: string, expected: string): boolean {
  const left = Buffer.from(presented);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function extractRequestToken(request: Request, url: URL): string | null {
  const authorization = request.headers.get('authorization');
  if (authorization?.toLowerCase().startsWith('bearer ')) {
    return authorization.slice(7).trim() || null;
  }
  const headerToken = request.headers.get('x-auth-token');
  if (headerToken?.trim()) return headerToken.trim();
  const queryToken = url.searchParams.get('token');
  if (queryToken?.trim()) return queryToken.trim();
  return null;
}

function isAuthorizedRequest(
  request: Request,
  url: URL,
  server: unknown,
): boolean {
  void server;
  const token = extractRequestToken(request, url);
  return Boolean(token && safeTokenEqual(token, authToken));
}

function lanUrls(): string[] {
  const urls = new Set<string>();
  const interfaces = networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) {
        urls.add(`http://${entry.address}:${port}`);
      }
    }
  }
  return [...urls];
}

function staticResponse(pathname: string): Response | null {
  if (!existsSync(STATIC_ROOT)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    decoded = pathname;
  }
  const relativePath = decoded.replace(/^\/+/, '');
  const candidate = resolve(STATIC_ROOT, relativePath);
  if (
    candidate !== STATIC_ROOT &&
    !candidate.startsWith(STATIC_ROOT + sep)
  ) {
    return null;
  }
  if (relativePath && existsSync(candidate) && statSync(candidate).isFile()) {
    const type =
      STATIC_MIME_TYPES[extname(candidate).toLowerCase()] ??
      'application/octet-stream';
    const cacheControl = relativePath.startsWith('assets/')
      ? 'public, max-age=31536000, immutable'
      : 'no-cache';
    return new Response(Bun.file(candidate), {
      headers: cors({
        'Content-Type': type,
        'Cache-Control': cacheControl,
      }),
    });
  }
  const indexPath = join(STATIC_ROOT, 'index.html');
  if (existsSync(indexPath)) {
    return new Response(Bun.file(indexPath), {
      headers: cors({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
      }),
    });
  }
  return null;
}

interface PseudoTerminal {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

interface TerminalOptions {
  cols: number;
  rows: number;
  data: (term: PseudoTerminal, chunk: Uint8Array) => void;
  exit: (term: PseudoTerminal, code: number) => void;
}

type TerminalConstructor = new (options: TerminalOptions) => PseudoTerminal;
const TerminalCtor = (Bun as unknown as { Terminal: TerminalConstructor })
  .Terminal;

interface Session {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  cols: number;
  rows: number;
  term: PseudoTerminal | null;
  proc: { kill(): void } | null;
  decoder: TextDecoder;
  buffer: string;
  sockets: Set<ServerWebSocket<SocketData>>;
  alive: boolean;
  started: boolean;
  saveTimer?: ReturnType<typeof setTimeout>;
  /**
   * True once the CLI has mounted its prompt and reads stdin.  Input that
   * arrives earlier is swallowed by the CLI, so it is queued instead.
   */
  ready: boolean;
  /** Tail of the CLI output, used to detect the ready marker. */
  readyProbe: string;
  /** True once the ready marker was seen for the current CLI process. */
  readyMarkerSeen: boolean;
  /** Input received before the CLI was ready, replayed once it is. */
  pendingInput: string[];
  /** Timer that replays the queued input, one chunk at a time. */
  flushTimer?: ReturnType<typeof setTimeout>;
  /** Timer that gives up waiting for the ready marker. */
  readyTimer?: ReturnType<typeof setTimeout>;
}

interface SocketData {
  sessionId: string;
  cols: number;
  rows: number;
  /** When false the terminal buffer is not replayed to the client. */
  echo: boolean;
}

const sessions = new Map<string, Session>();
const store = new SessionStore(dbPath);
const preferenceStore = new PreferenceStore(dbPath);
const taskStore = new ScheduledTaskStore(dbPath);
const notificationStore = new NotificationStore(dbPath);
const MAX_BUFFER = 200_000;
/** Upper bound for a manually entered session title. */
const MAX_TITLE_LENGTH = 80;
/** Upper bound for a stored long-term preference. */
const MAX_PREFERENCE_LENGTH = 500;
/** Upper bounds for a scheduled task. */
const MAX_TASK_TITLE_LENGTH = 80;
const MAX_TASK_PROMPT_LENGTH = 4000;
let shuttingDown = false;

/** Skills write their artifacts here; only this tree is exposed over HTTP. */
const ARTIFACT_ROOT = resolve(repoRoot, 'out');

const ARTIFACT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.csv': 'text/csv; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.pdf': 'application/pdf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.apk': 'application/vnd.android.package-archive',
};

/**
 * Serves a file under `<repo>/out/`, addressed by its repo-relative path
 * (`out/index-charts/上证指数/上证指数_走势图.png`).
 *
 * The browser loads generated charts and spreadsheets straight from here, so
 * answers can embed the PNG instead of only printing a filesystem path.  The
 * path is resolved and checked against the artifact root to block `..`
 * traversal.
 */
function artifactResponse(rawPath: string): Response {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return json({ detail: '文件路径无效' }, 400);
  }
  const target = resolve(repoRoot, decoded.replace(/^\/+/, ''));
  if (target !== ARTIFACT_ROOT && !target.startsWith(ARTIFACT_ROOT + sep)) {
    return json({ detail: '禁止访问该路径' }, 403);
  }
  let isFile = false;
  try {
    isFile = statSync(target).isFile();
  } catch {
    // Missing file: fall through to 404.
  }
  if (!isFile) return json({ detail: '文件不存在' }, 404);

  const type = ARTIFACT_TYPES[extname(target).toLowerCase()] ?? 'application/octet-stream';
  const inline =
    type.startsWith('image/') || type.startsWith('text/') || type === 'application/pdf';
  const disposition = `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(
    basename(target),
  )}`;
  return new Response(Bun.file(target), {
    headers: cors({
      'Content-Type': type,
      'Content-Disposition': disposition,
      'Cache-Control': 'no-cache',
    }),
  });
}

/**
 * Latest Android APK metadata written by `npm run cap:build:android`.
 * The APK itself is served through `/files/out/...`; the app compares
 * `versionCode` with its own package version and offers an in-app update.
 */
function updateResponse(): Response {
  const metaPath = join(ARTIFACT_ROOT, 'apk', 'StockAssistant-update.json');
  let meta: Record<string, unknown>;
  try {
    meta = JSON.parse(readFileSync(metaPath, 'utf8')) as Record<string, unknown>;
  } catch {
    return json({ detail: '服务端尚未构建 APK 更新包' }, 404);
  }
  const versionCode = Number(meta.versionCode);
  const apkPath = typeof meta.apkPath === 'string'
    ? meta.apkPath.replace(/\\/g, '/')
    : '';
  const target = resolve(repoRoot, apkPath);
  const safePath =
    apkPath.startsWith('out/') && target.startsWith(ARTIFACT_ROOT + sep);
  if (!Number.isFinite(versionCode) || !safePath || !existsSync(target)) {
    return json({ detail: 'APK 更新包信息无效或文件不存在' }, 404);
  }
  return json({
    ok: true,
    versionCode,
    versionName:
      typeof meta.versionName === 'string' ? meta.versionName : String(versionCode),
    apkPath,
    apkUrl: `/files/${apkPath}`,
    size: typeof meta.size === 'number' ? meta.size : statSync(target).size,
    sha256: typeof meta.sha256 === 'string' ? meta.sha256 : null,
    builtAt: typeof meta.builtAt === 'string' ? meta.builtAt : null,
  });
}

/**
 * The CLI renders its input box with Ink, which turns on bracketed paste
 * mode as soon as the prompt is mounted.  That marker is the earliest sign
 * that the CLI actually reads stdin.
 */
const READY_MARKER = '\u001b[?2004h';
/** How long queued input waits for the ready marker before it is sent anyway. */
const READY_FALLBACK_MS = 15_000;
/**
 * The CLI enables bracketed paste (our ready marker) in a layout effect, while
 * the prompt input listener is registered in a passive effect right after.
 * Flushing on the very same tick can deliver the first question before that
 * listener exists, so give React a short moment to finish mounting the REPL.
 */
const READY_SETTLE_MS = 150;
/** Gap between two replayed input chunks, so a burst is not read as a paste. */
const REPLAY_GAP_MS = 220;

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET,POST,PATCH,DELETE,OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Auth-Token',
};

function cors(extra: Record<string, string> = {}): Record<string, string> {
  return { ...CORS_HEADERS, ...extra };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: cors({ 'Content-Type': 'application/json; charset=utf-8' }),
  });
}

/** Parses a JSON object body, or returns null when it is invalid. */
async function readJsonBody(
  request: Request,
): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await request.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Not JSON.
  }
  return null;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function parseNotificationConfigBody(
  body: Record<string, unknown>,
  current: NotificationConfig,
): NotificationConfig | string {
  let webhooks = current.webhooks;
  if (body['webhooks'] !== undefined) {
    const raw = body['webhooks'];
    let items: string[];
    if (Array.isArray(raw)) {
      items = raw.map(item => (typeof item === 'string' ? item : ''));
    } else if (typeof raw === 'string') {
      items = raw.split(/[\n,]+/);
    } else {
      return 'webhooks 必须是字符串或数组';
    }
    const next: string[] = [];
    for (const item of items) {
      const value = item.trim();
      if (!value) continue;
      let parsed: URL;
      try {
        parsed = new URL(value);
      } catch {
        return `Webhook 地址无效：${value}`;
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return `Webhook 仅支持 http/https：${value}`;
      }
      next.push(value);
    }
    if (next.length > 20) return 'Webhook 最多支持 20 个';
    webhooks = next;
  }
  const enabled =
    typeof body['enabled'] === 'boolean' ? body['enabled'] : current.enabled;
  const telegramBotToken =
    typeof body['telegramBotToken'] === 'string'
      ? body['telegramBotToken'].trim()
      : current.telegramBotToken;
  const telegramChatId =
    typeof body['telegramChatId'] === 'string'
      ? body['telegramChatId'].trim()
      : current.telegramChatId;
  return normalizeNotificationConfig({
    enabled,
    webhooks,
    telegramBotToken,
    telegramChatId,
  });
}

function nowIso(): string {
  return new Date().toISOString();
}

function defaultTitle(): string {
  const now = new Date();
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  const ss = String(now.getSeconds()).padStart(2, '0');
  return `终端会话 ${hh}:${mm}:${ss}`;
}

const PREFERENCE_CATEGORY_LABELS: Record<string, string> = {
  market: '市场',
  investment: '投资',
  style: '风格',
  profile: '个人',
  general: '其他',
};

/** Formats stored preferences as prompt lines for the CLI. */
function preferencePromptLines(items: Preference[]): string[] {
  return items.map((item) => {
    const label = PREFERENCE_CATEGORY_LABELS[item.category] ?? item.category;
    return `[${label}] ${item.content}`;
  });
}

/**
 * Renames a session after its first prompt, so the sidebar shows the question
 * instead of a timestamp.
 */
function syncSessionTitle(session: Session, transcript: Transcript): void {
  const first = transcript.turns[0]?.prompt;
  if (!first) return;
  if (!session.title.startsWith('终端会话 ')) return;
  const title = first.length > 28 ? `${first.slice(0, 28)}…` : first;
  session.title = title;
  store.rename(session.id, title);
}

/**
 * Server-sent events stream of the session transcript.
 *
 * The CLI appends to its JSONL transcript as the conversation progresses, so
 * the stream re-reads the file and pushes it whenever it changed.  The client
 * therefore sees thoughts, tool calls and the answer while they happen,
 * instead of polling for them.
 */
function transcriptEventStream(sessionId: string): Response {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  let last = '';

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const push = (): void => {
        try {
          const payload = readTranscript(sessionId);
          const session = sessions.get(sessionId);
          // The structured view only uses this stream, so the rename that
          // used to live on the polling endpoint must happen here too.
          if (session) syncSessionTitle(session, payload);
          const text = JSON.stringify({
            ...payload,
            // Whether the CLI has mounted its prompt and reads stdin yet.
            ready: session?.ready ?? false,
            alive: session?.alive ?? false,
            // A permission dialog only exists on the terminal screen, so it
            // has to be lifted out of the PTY buffer for the structured view.
            pending_approval: session
              ? detectPendingApproval(session.buffer, payload)
              : null,
          });
          if (text === last) return;
          last = text;
          controller.enqueue(encoder.encode(`data: ${text}\n\n`));
        } catch {
          // The session may be gone; keep the stream open until it closes.
        }
      };
      push();
      timer = setInterval(push, 600);
    },
    cancel() {
      if (timer) clearInterval(timer);
    },
  });

  return new Response(stream, {
    headers: cors({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    }),
  });
}

function summary(session: Session, scheduled?: boolean) {
  return {
    id: session.id,
    title: session.title,
    created_at: session.createdAt,
    updated_at: session.updatedAt,
    alive: session.alive && Boolean(session.proc),
    started: session.started,
    scheduled: scheduled ?? taskStore.isScheduledSession(session.id),
  };
}

function listSessions() {
  const scheduledIds = taskStore.scheduledSessionIds();
  return [...sessions.values()]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map(session => summary(session, scheduledIds.has(session.id)));
}

function scheduleSave(session: Session): void {
  if (session.saveTimer) return;
  session.saveTimer = setTimeout(() => {
    session.saveTimer = undefined;
    store.saveOutput(session.id, session.buffer, session.updatedAt);
  }, 500);
}

function appendOutput(session: Session, text: string): void {
  if (!text) return;
  session.buffer += text;
  if (session.buffer.length > MAX_BUFFER) {
    session.buffer = session.buffer.slice(-MAX_BUFFER);
  }
  session.updatedAt = nowIso();
  scheduleSave(session);
  for (const socket of session.sockets) {
    try {
      socket.send(text);
    } catch {
      // Socket closed between iteration and send.
    }
  }
}

function spawnCli(session: Session, resume: boolean): void {
  const extensions = loadStockExtensions(repoRoot);
  const launch = buildTerminalLaunch(
    repoRoot,
    stockRoot,
    extensions.catalog,
    extensions.agentBodies,
    {
      sessionId: session.id,
      resume,
      // Preferences are read once per CLI start; a new session picks up the
      // latest set, a running one keeps the prompt it was started with.
      preferences: preferencePromptLines(preferenceStore.listEnabled()),
    },
  );

  const decoder = new TextDecoder();
  session.decoder = decoder;
  session.ready = false;
  session.readyProbe = '';
  session.readyMarkerSeen = false;
  session.pendingInput = [];
  if (session.flushTimer) {
    clearTimeout(session.flushTimer);
    session.flushTimer = undefined;
  }
  if (session.readyTimer) {
    clearTimeout(session.readyTimer);
    session.readyTimer = undefined;
  }

  const term = new TerminalCtor({
    cols: session.cols,
    rows: session.rows,
    data(_term, chunk) {
      const text = decoder.decode(chunk, { stream: true });
      appendOutput(session, text);
      if (!session.ready) {
        // The marker can be split across two chunks, so keep a short tail.
        session.readyProbe = (session.readyProbe + text).slice(-64);
        if (
          !session.readyMarkerSeen &&
          session.readyProbe.includes(READY_MARKER)
        ) {
          session.readyMarkerSeen = true;
          scheduleReady(session);
        }
      }
    },
    exit(_term, code) {
      session.alive = false;
      appendOutput(
        session,
        `\r\n\x1b[90m[StockAssistant] CLI 已退出（code=${code}）\x1b[0m\r\n`,
      );
    },
  });

  try {
    const proc = Bun.spawn({
      cmd: [process.execPath, ...launch.args],
      cwd: repoRoot,
      env: launch.env,
      terminal: term,
    } as never);
    session.term = term;
    session.proc = proc;
    session.alive = true;
    session.started = true;
    store.markStarted(session.id);
    console.log(
      `cli ${resume ? 'resume' : 'start'}: session=${session.id} pid=${proc.pid}`,
    );
  } catch (error) {
    session.term = null;
    session.proc = null;
    session.alive = false;
    const message = error instanceof Error ? error.message : String(error);
    appendOutput(
      session,
      `\r\n\x1b[31m[StockAssistant] 无法启动 CLI：${message}\x1b[0m\r\n`,
    );
  }
}

function ensureLiveSession(session: Session): void {
  if (session.term && session.proc && session.alive) return;
  let resume = session.started && hasCliSession(session.id);
  if (resume && !prepareCliSessionResume(session.id)) {
    // The session file exists only in another project dir and could not be
    // migrated; starting a fresh CLI still works instead of exiting on resume.
    resume = false;
  }
  spawnCli(session, resume);
}

/**
 * Replays the input that arrived while the CLI was still starting up.
 *
 * The chunks are written one at a time with a small gap: the CLI treats a
 * burst of characters as a paste, and a paste must not swallow the Enter
 * that submits the prompt.
 */
function flushPendingInput(session: Session): void {
  if (session.flushTimer) return;
  const chunk = session.pendingInput.shift();
  if (chunk === undefined) return;
  try {
    session.term?.write(chunk);
  } catch {
    // The CLI may have exited.
  }
  if (session.pendingInput.length > 0) {
    session.flushTimer = setTimeout(() => {
      session.flushTimer = undefined;
      flushPendingInput(session);
    }, REPLAY_GAP_MS);
  }
}

/** Marks the CLI ready shortly after the marker, then replays queued input. */
function scheduleReady(session: Session): void {
  if (session.ready) return;
  if (session.readyTimer) {
    clearTimeout(session.readyTimer);
    session.readyTimer = undefined;
  }
  session.readyTimer = setTimeout(() => {
    session.readyTimer = undefined;
    if (session.ready || !session.alive) return;
    session.ready = true;
    flushPendingInput(session);
  }, READY_SETTLE_MS);
}

/**
 * Sends input to the CLI, or queues it while the CLI is still booting.
 *
 * The CLI ignores everything that arrives before its prompt is mounted, so
 * an early keystroke would disappear without a trace.
 */
function writeInput(session: Session, data: string): void {
  if (
    !session.ready ||
    session.flushTimer ||
    session.pendingInput.length > 0
  ) {
    session.pendingInput.push(data);
    if (!session.ready && !session.readyTimer) {
      session.readyTimer = setTimeout(() => {
        session.readyTimer = undefined;
        if (session.ready) return;
        // The marker never showed up; send the input anyway.
        session.ready = true;
        flushPendingInput(session);
      }, READY_FALLBACK_MS);
    }
    if (session.ready && !session.flushTimer) {
      flushPendingInput(session);
    }
    return;
  }
  try {
    session.term?.write(data);
  } catch {
    // The CLI may have exited.
  }
}

function createSession(cols: number, rows: number, title?: string): Session {
  const id = crypto.randomUUID();
  const timestamp = nowIso();
  const session: Session = {
    id,
    title: title ?? defaultTitle(),
    createdAt: timestamp,
    updatedAt: timestamp,
    cols,
    rows,
    term: null,
    proc: null,
    decoder: new TextDecoder(),
    buffer: '',
    sockets: new Set(),
    alive: false,
    started: true,
    ready: false,
    readyProbe: '',
    readyMarkerSeen: false,
    pendingInput: [],
  };
  sessions.set(id, session);
  store.insert({
    id,
    title: session.title,
    created_at: timestamp,
    updated_at: timestamp,
    output: '',
    started: true,
  });
  spawnCli(session, false);
  console.log(`session created: id=${id} size=${cols}x${rows}`);
  return session;
}

/**
 * Registers a session produced by a scheduled task run. The CLI already wrote
 * its transcript, so opening the session in the UI resumes it like any other.
 */
function registerScheduledSession(input: {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  output: string;
}): void {
  if (sessions.has(input.id)) return;
  const session: Session = {
    id: input.id,
    title: input.title,
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
    cols: 120,
    rows: 40,
    term: null,
    proc: null,
    decoder: new TextDecoder(),
    buffer: input.output,
    sockets: new Set(),
    alive: false,
    started: true,
    ready: false,
    readyProbe: '',
    readyMarkerSeen: false,
    pendingInput: [],
  };
  sessions.set(input.id, session);
  store.insert({
    id: input.id,
    title: input.title,
    created_at: input.createdAt,
    updated_at: input.updatedAt,
    output: input.output,
    started: true,
  });
  console.log(`scheduled session created: id=${input.id} title=${input.title}`);
}

function loadPersistedSessions(): void {
  const rows = store.loadAll();
  for (const row of rows) {
    sessions.set(row.id, {
      id: row.id,
      title: row.title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      cols: 120,
      rows: 40,
      term: null,
      proc: null,
      decoder: new TextDecoder(),
      buffer: row.output,
      sockets: new Set(),
      alive: false,
      started: row.started,
      ready: false,
      readyProbe: '',
      readyMarkerSeen: false,
      pendingInput: [],
    });
  }
  // Sessions created before automatic naming are still titled with a
  // timestamp. Adopt their first prompt now so the sidebar loads with names.
  for (const session of sessions.values()) {
    if (!session.title.startsWith('终端会话 ')) continue;
    try {
      syncSessionTitle(session, readTranscript(session.id));
    } catch {
      // An unreadable transcript keeps the default title.
    }
  }
  console.log(`sessions loaded: ${rows.length}`);
}

/** Applies a manual rename, both in memory and in SQLite. */
function renameSession(session: Session, title: string): void {
  session.title = title;
  session.updatedAt = nowIso();
  store.rename(session.id, title);
}

function deleteSession(id: string): boolean {
  const session = sessions.get(id);
  if (!session) return false;
  if (session.saveTimer) {
    clearTimeout(session.saveTimer);
    session.saveTimer = undefined;
  }
  if (session.flushTimer) {
    clearTimeout(session.flushTimer);
    session.flushTimer = undefined;
  }
  if (session.readyTimer) {
    clearTimeout(session.readyTimer);
    session.readyTimer = undefined;
  }
  try {
    session.proc?.kill();
  } catch {
    // Already gone.
  }
  try {
    session.term?.close();
  } catch {
    // Already closed.
  }
  for (const socket of [...session.sockets]) {
    try {
      socket.close(4001, 'session deleted');
    } catch {
      // Ignore.
    }
  }
  sessions.delete(id);
  store.delete(id);
  clearTranscriptCache(id);
  console.log(`session deleted: id=${id}`);
  return true;
}

function sessionOutput(id: string): string | null {
  const session = sessions.get(id);
  return session ? stripAnsi(session.buffer) : null;
}

function exportAllSessions(): string {
  const parts: string[] = ['# StockAssistant 终端会话导出', ''];
  for (const session of listSessions()) {
    const output = sessionOutput(session.id) ?? '';
    parts.push(`## ${session.title}`, '', `- 会话 ID：${session.id}`);
    parts.push(`- 最后活动：${session.updated_at}`, '', '```text', output, '```', '');
  }
  return parts.join('\n');
}

const scheduler = new TaskScheduler({
  repoRoot,
  stockRoot,
  store: taskStore,
  getPreferences: () => preferencePromptLines(preferenceStore.listEnabled()),
  onRunFinished: (session) => registerScheduledSession(session),
  onRunCompleted: (info) => {
    const config = notificationStore.load();
    if (!config.enabled || !hasNotificationTargets(config)) return;
    const payload = formatTaskNotification(info);
    void sendNotification(config, payload)
      .then((results) => {
        const failed = results.filter((result) => !result.ok);
        if (failed.length > 0) {
          console.warn('[notify] some targets failed:', failed);
        }
      })
      .catch((error) => console.warn('[notify] send failed:', error));
  },
  log: (message) => console.log(`[scheduler] ${message}`),
  timeoutMs: Number(process.env.INVEST_TASK_TIMEOUT_MS) || undefined,
});

function flushAll(): void {
  for (const session of sessions.values()) {
    if (session.saveTimer) {
      clearTimeout(session.saveTimer);
      session.saveTimer = undefined;
    }
    store.saveOutput(session.id, session.buffer, session.updatedAt);
  }
}

function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    scheduler.stop();
    flushAll();
    store.close();
    preferenceStore.close();
    taskStore.close();
    notificationStore.close();
  } catch {
    // Best effort on shutdown.
  }
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

const server = Bun.serve<SocketData>({
  hostname: host,
  port,
  idleTimeout: 255,
  async fetch(request, srv) {
    const url = new URL(request.url);
    const method = request.method.toUpperCase();

    if (method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors() });
    }

    if (method === 'GET' && url.pathname === '/health') {
      return json({ ok: true });
    }

    // Pairing token bootstrap: only reachable from the local machine.
    // Tunnel proxies (Tailscale Funnel / etc.) also connect from loopback, so
    // additionally require a loopback Host header to avoid exposing the token
    // through a public tunnel URL.
    if (method === 'GET' && url.pathname === '/auth/token') {
      const address = requestAddress(srv, request);
      const rawHost = (request.headers.get('host') ?? '').trim().toLowerCase();
      let hostHeader = rawHost.split(':')[0];
      if (rawHost.startsWith('[')) {
        const end = rawHost.indexOf(']');
        hostHeader = end > 0 ? rawHost.slice(1, end) : rawHost;
      }
      const localHost =
        hostHeader === 'localhost' ||
        hostHeader === '127.0.0.1' ||
        hostHeader === '::1';
      if (!isLoopbackAddress(address) || !localHost) {
        return json({ detail: '配对令牌仅允许从本机获取' }, 403);
      }
      return json({
        token: authToken,
        urls: lanUrls(),
        public_url: loadPublicUrl(),
        listen_host: host,
        port,
      });
    }

    // The built PWA shell (HTML/JS/CSS/icons/manifest) is public; API data
    // behind it still requires the pairing token.
    if (method === 'GET') {
      const assetExt = extname(url.pathname).toLowerCase();
      const isApiPath =
        url.pathname.startsWith('/files/') ||
        url.pathname.startsWith('/sessions') ||
        url.pathname.startsWith('/agent/') ||
        url.pathname.startsWith('/speech/') ||
        url.pathname === '/catalog' ||
        url.pathname === '/terminal/ws';
      const isShellResource =
        !isApiPath &&
        (url.pathname === '/' ||
          url.pathname === '/index.html' ||
          url.pathname === '/terminal' ||
          url.pathname === '/chat' ||
          url.pathname === '/manifest.webmanifest' ||
          url.pathname === '/sw.js' ||
          Boolean(STATIC_MIME_TYPES[assetExt]));
      if (isShellResource) {
        const staticFile = staticResponse(url.pathname);
        if (staticFile) return staticFile;
      }
    }

    // Every other HTTP/SSE/WebSocket endpoint requires the pairing token.
    if (!isAuthorizedRequest(request, url, srv)) {
      return json(
        {
          detail:
            '需要有效的配对令牌（Authorization: Bearer <token> 或 ?token=<token>）',
        },
        401,
      );
    }

    // Generated skill artifacts (charts, spreadsheets) for the web UI.
    if (method === 'GET' && url.pathname.startsWith('/files/')) {
      return artifactResponse(url.pathname.slice('/files/'.length));
    }

    // Android APK update metadata for the native app.
    if (method === 'GET' && url.pathname === '/app/update') {
      return updateResponse();
    }

    // The extension catalog: agents, skills, commands, MCP servers and hooks
    // found in the project's `.stock` directory.
    if (method === 'GET' && url.pathname === '/catalog') {
      const extensions = loadStockExtensions(repoRoot);
      return json(extensions.catalog);
    }

    // Offline voice input: in-process SenseVoice transcription of WAV audio.
    if (method === 'GET' && url.pathname === '/speech/status') {
      try {
        return json(await speechStatus());
      } catch (error) {
        return json(
          {
            available: false,
            engine: 'sensevoice',
            detail:
              error instanceof Error ? error.message : '离线语音状态检查失败',
          },
          500,
        );
      }
    }

    if (method === 'POST' && url.pathname === '/speech/transcribe') {
      const length = Number(request.headers.get('content-length')) || 0;
      if (length > MAX_SPEECH_AUDIO_BYTES) {
        return json({ detail: '音频过长，请控制在 60 秒以内' }, 413);
      }
      const audio = new Uint8Array(await request.arrayBuffer());
      if (!audio.byteLength) {
        return json({ detail: '音频数据为空' }, 400);
      }
      if (audio.byteLength > MAX_SPEECH_AUDIO_BYTES) {
        return json({ detail: '音频过长，请控制在 60 秒以内' }, 413);
      }
      try {
        const result = await transcribeWav(audio);
        return json({ text: result.text });
      } catch (error) {
        const detail =
          error instanceof Error ? error.message : '离线语音识别失败';
        const status = error instanceof SpeechError && error.unavailable ? 503 : 422;
        return json({ detail }, status);
      }
    }

    if (url.pathname === '/agent/preferences') {
      if (method === 'GET') {
        return json({ data: { preferences: preferenceStore.list() } });
      }
      if (method === 'POST') {
        const body = await readJsonBody(request);
        if (!body) return json({ detail: '请求体不是有效的 JSON' }, 400);
        const content =
          typeof body['content'] === 'string' ? body['content'].trim() : '';
        if (!content) return json({ detail: '偏好内容不能为空' }, 400);
        const category =
          typeof body['category'] === 'string' && body['category'].trim()
            ? body['category'].trim().slice(0, 40)
            : 'general';
        const preference = preferenceStore.create({
          content: content.slice(0, MAX_PREFERENCE_LENGTH),
          category,
        });
        return json({ data: { preference } }, 201);
      }
      return json({ detail: '不支持的请求方法' }, 405);
    }

    const preferenceMatch = /^\/agent\/preferences\/(\d+)$/.exec(url.pathname);
    if (preferenceMatch) {
      const id = Number(preferenceMatch[1]);
      if (method === 'PATCH') {
        const body = await readJsonBody(request);
        if (!body) return json({ detail: '请求体不是有效的 JSON' }, 400);
        const changes: {
          content?: string;
          category?: string;
          enabled?: boolean;
        } = {};
        if (typeof body['content'] === 'string') {
          const content = body['content'].trim();
          if (!content) return json({ detail: '偏好内容不能为空' }, 400);
          changes.content = content.slice(0, MAX_PREFERENCE_LENGTH);
        }
        if (typeof body['category'] === 'string' && body['category'].trim()) {
          changes.category = body['category'].trim().slice(0, 40);
        }
        if (typeof body['enabled'] === 'boolean') {
          changes.enabled = body['enabled'];
        }
        const preference = preferenceStore.update(id, changes);
        if (!preference) return json({ detail: '偏好不存在' }, 404);
        return json({ data: { preference } });
      }
      if (method === 'DELETE') {
        return preferenceStore.delete(id)
          ? json({ data: { ok: true } })
          : json({ detail: '偏好不存在' }, 404);
      }
      return json({ detail: '不支持的请求方法' }, 405);
    }

    if (url.pathname === '/agent/scheduled-tasks') {
      if (method === 'GET') {
        return json({ tasks: scheduler.listTasks() });
      }
      if (method === 'POST') {
        const body = await readJsonBody(request);
        if (!body) return json({ detail: '请求体不是有效的 JSON' }, 400);
        const title =
          typeof body['title'] === 'string' ? body['title'].trim() : '';
        if (!title) return json({ detail: '任务名称不能为空' }, 400);
        const prompt =
          typeof body['prompt'] === 'string' ? body['prompt'].trim() : '';
        if (!prompt) return json({ detail: '任务提示词不能为空' }, 400);
        const time = normalizeTaskTime(
          typeof body['time'] === 'string' ? body['time'] : '',
        );
        if (!time) return json({ detail: '运行时间格式应为 HH:MM' }, 400);
        const enabled =
          typeof body['enabled'] === 'boolean' ? body['enabled'] : true;
        const task = taskStore.create({
          title: title.slice(0, MAX_TASK_TITLE_LENGTH),
          prompt: prompt.slice(0, MAX_TASK_PROMPT_LENGTH),
          time,
          enabled,
          nextRunAt: enabled ? computeNextRun(time).toISOString() : null,
        });
        return json({ task: { ...task, running: false } }, 201);
      }
      return json({ detail: '不支持的请求方法' }, 405);
    }

    const taskRunMatch = /^\/agent\/scheduled-tasks\/(\d+)\/run$/.exec(
      url.pathname,
    );
    if (taskRunMatch) {
      if (method !== 'POST') return json({ detail: '不支持的请求方法' }, 405);
      const id = Number(taskRunMatch[1]);
      const task = taskStore.get(id);
      if (!task) return json({ detail: '定时任务不存在' }, 404);
      if (scheduler.isRunning(id)) {
        return json({ detail: '任务正在运行中' }, 409);
      }
      const run = scheduler.trigger(id, true);
      if (!run) return json({ detail: '任务无法启动' }, 409);
      const updated = taskStore.get(id);
      return json(
        {
          run,
          task: updated ? { ...updated, running: true } : null,
        },
        202,
      );
    }

    const taskRunsMatch = /^\/agent\/scheduled-tasks\/(\d+)\/runs$/.exec(
      url.pathname,
    );
    if (taskRunsMatch) {
      if (method !== 'GET') return json({ detail: '不支持的请求方法' }, 405);
      const id = Number(taskRunsMatch[1]);
      if (!taskStore.get(id)) return json({ detail: '定时任务不存在' }, 404);
      const limit = clamp(Number(url.searchParams.get('limit')) || 20, 1, 100);
      return json({ runs: taskStore.listRuns(id, limit) });
    }

    const taskMatch = /^\/agent\/scheduled-tasks\/(\d+)$/.exec(url.pathname);
    if (taskMatch) {
      const id = Number(taskMatch[1]);
      if (method === 'PATCH') {
        const body = await readJsonBody(request);
        if (!body) return json({ detail: '请求体不是有效的 JSON' }, 400);
        const current = taskStore.get(id);
        if (!current) return json({ detail: '定时任务不存在' }, 404);
        const changes: {
          title?: string;
          prompt?: string;
          time?: string;
          enabled?: boolean;
          next_run_at?: string | null;
        } = {};
        if (body['title'] !== undefined) {
          if (typeof body['title'] !== 'string' || !body['title'].trim()) {
            return json({ detail: '任务名称不能为空' }, 400);
          }
          changes.title = body['title'].trim().slice(0, MAX_TASK_TITLE_LENGTH);
        }
        if (body['prompt'] !== undefined) {
          if (typeof body['prompt'] !== 'string' || !body['prompt'].trim()) {
            return json({ detail: '任务提示词不能为空' }, 400);
          }
          changes.prompt = body['prompt'].trim().slice(0, MAX_TASK_PROMPT_LENGTH);
        }
        if (body['time'] !== undefined) {
          const time = normalizeTaskTime(
            typeof body['time'] === 'string' ? body['time'] : '',
          );
          if (!time) return json({ detail: '运行时间格式应为 HH:MM' }, 400);
          changes.time = time;
        }
        if (typeof body['enabled'] === 'boolean') {
          changes.enabled = body['enabled'];
        }
        const timeChanged =
          changes.time !== undefined && changes.time !== current.time;
        const enabledChanged =
          changes.enabled !== undefined && changes.enabled !== current.enabled;
        const nextEnabled = changes.enabled ?? current.enabled;
        if (timeChanged || enabledChanged) {
          changes.next_run_at = nextEnabled
            ? computeNextRun(changes.time ?? current.time).toISOString()
            : null;
        }
        const task = taskStore.update(id, changes);
        if (!task) return json({ detail: '定时任务不存在' }, 404);
        return json({
          task: { ...task, running: scheduler.isRunning(id) },
        });
      }
      if (method === 'DELETE') {
        if (!taskStore.get(id)) return json({ detail: '定时任务不存在' }, 404);
        taskStore.delete(id);
        return json({ ok: true });
      }
      return json({ detail: '不支持的请求方法' }, 405);
    }

    if (url.pathname === '/agent/notifications/config') {
      if (method === 'GET') {
        return json({ config: notificationStore.load() });
      }
      if (method === 'PATCH') {
        const body = await readJsonBody(request);
        if (!body) return json({ detail: '请求体不是有效的 JSON' }, 400);
        const next = parseNotificationConfigBody(body, notificationStore.load());
        if (typeof next === 'string') return json({ detail: next }, 400);
        return json({ config: notificationStore.save(next) });
      }
      return json({ detail: '不支持的请求方法' }, 405);
    }

    if (method === 'POST' && url.pathname === '/agent/notifications/test') {
      const body = (await readJsonBody(request)) ?? {};
      const next = parseNotificationConfigBody(body, notificationStore.load());
      if (typeof next === 'string') return json({ detail: next }, 400);
      if (!hasNotificationTargets(next)) {
        return json(
          { detail: '请先填写至少一个 Webhook 或 Telegram 配置' },
          400,
        );
      }
      const results = await sendNotification(
        next,
        {
          title: 'StockAssistant 通知测试',
          body: '如果你收到这条消息，说明定时任务通知配置已经生效。',
        },
        { force: true },
      );
      const sent = results.filter((result) => result.ok).length;
      return json({
        results,
        sent,
        failed: results.length - sent,
      });
    }

    if (method === 'GET' && url.pathname === '/sessions') {
      return json({ sessions: listSessions() });
    }

    if (method === 'POST' && url.pathname === '/sessions') {
      const cols = clamp(Number(url.searchParams.get('cols')) || 120, 20, 400);
      const rows = clamp(Number(url.searchParams.get('rows')) || 40, 5, 200);
      const session = createSession(cols, rows);
      return json({ session: summary(session) }, 201);
    }

    if (method === 'DELETE' && url.pathname === '/sessions') {
      for (const id of [...sessions.keys()]) deleteSession(id);
      store.deleteAll();
      return json({ ok: true });
    }

    if (method === 'GET' && url.pathname === '/sessions/export') {
      return new Response(exportAllSessions(), {
        headers: cors({
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': 'attachment; filename="terminal-sessions.md"',
        }),
      });
    }

    const streamMatch = /^\/sessions\/([^/]+)\/transcript\/stream$/.exec(
      url.pathname,
    );
    if (method === 'GET' && streamMatch) {
      const id = decodeURIComponent(streamMatch[1]);
      return transcriptEventStream(id);
    }

    const transcriptMatch = /^\/sessions\/([^/]+)\/transcript$/.exec(
      url.pathname,
    );
    if (method === 'GET' && transcriptMatch) {
      const id = decodeURIComponent(transcriptMatch[1]);
      const transcript = readTranscript(id);
      const session = sessions.get(id);
      if (session) syncSessionTitle(session, transcript);
      return json({
        ...transcript,
        pending_approval: session
          ? detectPendingApproval(session.buffer, transcript)
          : null,
      });
    }

    const outputMatch = /^\/sessions\/([^/]+)\/output$/.exec(url.pathname);
    if (method === 'GET' && outputMatch) {
      const id = decodeURIComponent(outputMatch[1]);
      const output = sessionOutput(id);
      if (output === null) return json({ detail: '会话不存在' }, 404);
      return new Response(output, {
        headers: cors({
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Disposition': `attachment; filename="${id}.txt"`,
        }),
      });
    }

    const sessionMatch = /^\/sessions\/([^/]+)$/.exec(url.pathname);
    if (method === 'PATCH' && sessionMatch) {
      const id = decodeURIComponent(sessionMatch[1]);
      const session = sessions.get(id);
      if (!session) return json({ detail: '会话不存在' }, 404);
      const body = await readJsonBody(request);
      if (!body) return json({ detail: '请求体不是有效的 JSON' }, 400);
      const rawTitle = body['title'];
      const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
      if (!title) return json({ detail: '会话名称不能为空' }, 400);
      renameSession(session, title.slice(0, MAX_TITLE_LENGTH));
      return json({ session: summary(session) });
    }

    if (method === 'DELETE' && sessionMatch) {
      const id = decodeURIComponent(sessionMatch[1]);
      return deleteSession(id)
        ? json({ ok: true })
        : json({ detail: '会话不存在' }, 404);
    }

    if (url.pathname === '/terminal/ws') {
      const cols = clamp(Number(url.searchParams.get('cols')) || 120, 20, 400);
      const rows = clamp(Number(url.searchParams.get('rows')) || 40, 5, 200);
      const sessionId = url.searchParams.get('session') ?? '';
      const echo = url.searchParams.get('echo') !== '0';
      const upgraded = srv.upgrade(request, {
        data: { sessionId, cols, rows, echo },
      });
      if (upgraded) return undefined;
      return new Response('WebSocket upgrade failed', { status: 400 });
    }

    // Serve the built Angular app (PWA) when `stock-ui/dist` exists.
    if (method === 'GET') {
      const staticFile = staticResponse(url.pathname);
      if (staticFile) return staticFile;
    }

    return new Response(
      'StockAssistant terminal server\nSessions: /sessions\nWebSocket: /terminal/ws\n',
      { headers: { 'Content-Type': 'text/plain; charset=utf-8' } },
    );
  },
  websocket: {
    open(ws) {
      const { cols, rows, sessionId, echo } = ws.data;
      const session = sessionId ? sessions.get(sessionId) : undefined;

      if (!sessionId) {
        try {
          ws.send('\r\n\x1b[31m[StockAssistant] 缺少会话 ID，请先创建终端会话。\x1b[0m\r\n');
          ws.close(4400, 'session id required');
        } catch {
          // Ignore.
        }
        return;
      }

      if (!session) {
        try {
          ws.send('\r\n\x1b[31m[StockAssistant] 会话不存在或已结束。\x1b[0m\r\n');
          ws.close(4404, 'session not found');
        } catch {
          // Ignore.
        }
        return;
      }

      // Archived sessions (after a restart) are recreated here; the CLI
      // resumes its own session file when available.
      ensureLiveSession(session);

      session.cols = cols;
      session.rows = rows;
      session.sockets.add(ws);
      try {
        session.term?.resize(cols, rows);
      } catch {
        // The CLI may have exited.
      }
      if (echo && session.buffer) {
        try {
          ws.send(session.buffer);
        } catch {
          // Ignore.
        }
      }
      console.log(
        `terminal attach: session=${session.id} size=${cols}x${rows} sockets=${session.sockets.size} alive=${session.alive}`,
      );
    },
    message(ws, message) {
      const session = sessions.get(ws.data.sessionId);
      if (!session || typeof message !== 'string') return;

      try {
        const payload = JSON.parse(message) as Record<string, unknown>;
        if (payload.type === 'input' && typeof payload.data === 'string') {
          session.updatedAt = nowIso();
          writeInput(session, payload.data);
          return;
        }
        if (payload.type === 'resize') {
          const cols = clamp(Number(payload.cols) || 80, 20, 400);
          const rows = clamp(Number(payload.rows) || 24, 5, 200);
          session.cols = cols;
          session.rows = rows;
          session.term?.resize(cols, rows);
          return;
        }
      } catch {
        // Not JSON: treat the frame as raw input.
      }
      session.updatedAt = nowIso();
      writeInput(session, message);
    },
    close(ws) {
      if (!ws.data.sessionId) return;
      const session = sessions.get(ws.data.sessionId);
      session?.sockets.delete(ws);
      console.log(
        `terminal detach: session=${ws.data.sessionId} sockets=${session?.sockets.size ?? 0}`,
      );
    },
  },
});

loadPersistedSessions();
scheduler.start();

console.log(
  `StockAssistant terminal server listening on ws://${server.hostname}:${server.port}/terminal/ws`,
);
console.log(`  repo root : ${repoRoot}`);
console.log(`  sessions  : http://${server.hostname}:${server.port}/sessions`);
console.log(`  database  : ${dbPath}`);
console.log(`  auth token: ${tokenFile} (or INVEST_TERMINAL_TOKEN)`);

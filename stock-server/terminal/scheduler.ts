/**
 * Daily scheduled tasks.
 *
 * A task is a prompt that the CLI runs once a day at a fixed local time in
 * headless (`--print`) mode. Each run gets its own session ID so the full
 * transcript stays available in the web UI like any interactive session.
 *
 * Tasks, schedules and run history live in the same SQLite database as the
 * terminal sessions. The scheduler is an in-process timer; missed runs while
 * the backend was down are caught up once on the next start.
 */

import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadStockExtensions } from '../lib/catalog';
import { buildTerminalLaunch } from './wiring';

export type ScheduledRunStatus = 'running' | 'success' | 'failed';

export interface ScheduledTask {
  id: number;
  title: string;
  prompt: string;
  /** Local wall-clock time in `HH:MM` format. */
  time: string;
  enabled: boolean;
  created_at: string;
  updated_at: string;
  last_run_at: string | null;
  last_status: ScheduledRunStatus | null;
  last_error: string | null;
  last_session_id: string | null;
  /** Next due instant, stored as an ISO UTC timestamp. */
  next_run_at: string | null;
}

export interface ScheduledTaskRun {
  id: number;
  task_id: number;
  session_id: string;
  status: ScheduledRunStatus;
  started_at: string;
  finished_at: string | null;
  error: string | null;
  result: string | null;
}

export interface ScheduledTaskChanges {
  title?: string;
  prompt?: string;
  time?: string;
  enabled?: boolean;
}

interface TaskRow {
  id: number;
  title: string;
  prompt: string;
  time: string;
  enabled: number;
  created_at: string;
  updated_at: string;
  last_run_at: string | null;
  last_status: ScheduledRunStatus | null;
  last_error: string | null;
  last_session_id: string | null;
  next_run_at: string | null;
}

interface RunRow {
  id: number;
  task_id: number;
  session_id: string;
  status: ScheduledRunStatus;
  started_at: string;
  finished_at: string | null;
  error: string | null;
  result: string | null;
}

function toTask(row: TaskRow): ScheduledTask {
  return { ...row, enabled: Boolean(row.enabled) };
}

function toRun(row: RunRow): ScheduledTaskRun {
  return { ...row };
}

/** Validates and normalizes a `HH:MM` time string. */
export function normalizeTaskTime(value: string): string | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return null;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}

/** Next local occurrence of `HH:MM` strictly after `from`. */
export function computeNextRun(time: string, from: Date = new Date()): Date {
  const [hours, minutes] = time.split(':').map(Number);
  const next = new Date(from);
  next.setHours(hours, minutes, 0, 0);
  if (next.getTime() <= from.getTime()) {
    next.setDate(next.getDate() + 1);
  }
  return next;
}

export class ScheduledTaskStore {
  private readonly db: Database;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.run('PRAGMA journal_mode = WAL;');
    this.db.run(`
      CREATE TABLE IF NOT EXISTS scheduled_tasks (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        title           TEXT NOT NULL,
        prompt          TEXT NOT NULL,
        time            TEXT NOT NULL,
        enabled         INTEGER NOT NULL DEFAULT 1,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        last_run_at     TEXT,
        last_status     TEXT,
        last_error      TEXT,
        last_session_id TEXT,
        next_run_at     TEXT
      );
      CREATE TABLE IF NOT EXISTS scheduled_task_runs (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id     INTEGER NOT NULL,
        session_id  TEXT NOT NULL,
        status      TEXT NOT NULL,
        started_at  TEXT NOT NULL,
        finished_at TEXT,
        error       TEXT,
        result      TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_task
        ON scheduled_task_runs (task_id, id DESC);
    `);
  }

  list(): ScheduledTask[] {
    const rows = this.db
      .query(
        `SELECT id, title, prompt, time, enabled, created_at, updated_at,
                last_run_at, last_status, last_error, last_session_id, next_run_at
           FROM scheduled_tasks
          ORDER BY id ASC`,
      )
      .all() as TaskRow[];
    return rows.map(toTask);
  }

  get(id: number): ScheduledTask | null {
    const row = this.db
      .query(
        `SELECT id, title, prompt, time, enabled, created_at, updated_at,
                last_run_at, last_status, last_error, last_session_id, next_run_at
           FROM scheduled_tasks
          WHERE id = ?`,
      )
      .get(id) as TaskRow | null;
    return row ? toTask(row) : null;
  }

  create(input: {
    title: string;
    prompt: string;
    time: string;
    enabled: boolean;
    nextRunAt: string | null;
  }): ScheduledTask {
    const timestamp = new Date().toISOString();
    const result = this.db
      .query(
        `INSERT INTO scheduled_tasks
           (title, prompt, time, enabled, created_at, updated_at, next_run_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.title,
        input.prompt,
        input.time,
        input.enabled ? 1 : 0,
        timestamp,
        timestamp,
        input.nextRunAt,
      );
    return this.get(Number(result.lastInsertRowid)) as ScheduledTask;
  }

  update(
    id: number,
    changes: ScheduledTaskChanges & { next_run_at?: string | null },
  ): ScheduledTask | null {
    const current = this.get(id);
    if (!current) return null;
    const nextRunAt =
      changes.next_run_at !== undefined ? changes.next_run_at : current.next_run_at;
    this.db
      .query(
        `UPDATE scheduled_tasks
            SET title = ?, prompt = ?, time = ?, enabled = ?,
                updated_at = ?, next_run_at = ?
          WHERE id = ?`,
      )
      .run(
        changes.title ?? current.title,
        changes.prompt ?? current.prompt,
        changes.time ?? current.time,
        (changes.enabled ?? current.enabled) ? 1 : 0,
        new Date().toISOString(),
        nextRunAt,
        id,
      );
    return this.get(id);
  }

  updateRunState(
    id: number,
    state: {
      last_run_at: string;
      last_status: ScheduledRunStatus;
      last_error: string | null;
      last_session_id: string;
      next_run_at?: string | null;
    },
  ): void {
    if (state.next_run_at !== undefined) {
      this.db
        .query(
          `UPDATE scheduled_tasks
              SET last_run_at = ?, last_status = ?, last_error = ?,
                  last_session_id = ?, updated_at = ?, next_run_at = ?
            WHERE id = ?`,
        )
        .run(
          state.last_run_at,
          state.last_status,
          state.last_error,
          state.last_session_id,
          new Date().toISOString(),
          state.next_run_at,
          id,
        );
      return;
    }
    this.db
      .query(
        `UPDATE scheduled_tasks
            SET last_run_at = ?, last_status = ?, last_error = ?,
                last_session_id = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(
        state.last_run_at,
        state.last_status,
        state.last_error,
        state.last_session_id,
        new Date().toISOString(),
        id,
      );
  }

  delete(id: number): boolean {
    const result = this.db
      .query('DELETE FROM scheduled_tasks WHERE id = ?')
      .run(id);
    this.db
      .query('DELETE FROM scheduled_task_runs WHERE task_id = ?')
      .run(id);
    return result.changes > 0;
  }

  createRun(taskId: number, sessionId: string, startedAt: string): ScheduledTaskRun {
    const result = this.db
      .query(
        `INSERT INTO scheduled_task_runs
           (task_id, session_id, status, started_at)
         VALUES (?, ?, 'running', ?)`,
      )
      .run(taskId, sessionId, startedAt);
    return this.getRun(Number(result.lastInsertRowid)) as ScheduledTaskRun;
  }

  getRun(id: number): ScheduledTaskRun | null {
    const row = this.db
      .query(
        `SELECT id, task_id, session_id, status, started_at, finished_at, error, result
           FROM scheduled_task_runs
          WHERE id = ?`,
      )
      .get(id) as RunRow | null;
    return row ? toRun(row) : null;
  }

  finishRun(
    id: number,
    input: {
      status: ScheduledRunStatus;
      finishedAt: string;
      error: string | null;
      result: string | null;
    },
  ): void {
    this.db
      .query(
        `UPDATE scheduled_task_runs
            SET status = ?, finished_at = ?, error = ?, result = ?
          WHERE id = ?`,
      )
      .run(input.status, input.finishedAt, input.error, input.result, id);
  }

  listRuns(taskId: number, limit = 20): ScheduledTaskRun[] {
    const rows = this.db
      .query(
        `SELECT id, task_id, session_id, status, started_at, finished_at, error, result
           FROM scheduled_task_runs
          WHERE task_id = ?
          ORDER BY id DESC
          LIMIT ?`,
      )
      .all(taskId, limit) as RunRow[];
    return rows.map(toRun);
  }

  /** Session IDs produced by scheduled task runs. */
  scheduledSessionIds(): Set<string> {
    const rows = this.db
      .query('SELECT DISTINCT session_id FROM scheduled_task_runs')
      .all() as Array<{ session_id: string }>;
    return new Set(rows.map(row => row.session_id));
  }

  isScheduledSession(sessionId: string): boolean {
    const row = this.db
      .query(
        'SELECT 1 AS found FROM scheduled_task_runs WHERE session_id = ? LIMIT 1',
      )
      .get(sessionId) as { found?: number } | null;
    return Boolean(row?.found);
  }

  /** Marks runs abandoned by a previous process as failed. */
  recoverInterrupted(): void {
    const finishedAt = new Date().toISOString();
    const message = '服务重启，运行被中断';
    this.db
      .query(
        `UPDATE scheduled_task_runs
            SET status = 'failed', finished_at = ?, error = ?
          WHERE status = 'running'`,
      )
      .run(finishedAt, message);
    this.db
      .query(
        `UPDATE scheduled_tasks
            SET last_status = 'failed', last_error = ?, updated_at = ?
          WHERE last_status = 'running'`,
      )
      .run(message, finishedAt);
  }

  close(): void {
    this.db.close();
  }
}

export interface ScheduledSessionResult {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  output: string;
}

export interface TaskSchedulerDeps {
  repoRoot: string;
  stockRoot: string;
  store: ScheduledTaskStore;
  getPreferences: () => string[];
  onRunFinished: (session: ScheduledSessionResult) => void;
  onRunCompleted?: (info: {
    taskId: number;
    taskTitle: string;
    status: 'success' | 'failed';
    result: string | null;
    error: string | null;
    sessionId: string;
    startedAt: string;
    finishedAt: string;
  }) => void;
  log?: (message: string) => void;
  tickMs?: number;
  timeoutMs?: number;
}

interface HeadlessResult {
  type?: unknown;
  subtype?: unknown;
  is_error?: unknown;
  result?: unknown;
  errors?: unknown;
}

const MAX_RESULT_LENGTH = 50_000;
const MAX_STREAM_LENGTH = 1_000_000;
const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_TICK_MS = 20_000;
const AUTOMATED_PREFIX =
  '（自动定时任务，用户不在线：请直接完成分析，不要调用 AskUserQuestion 等待交互；信息不足时说明假设并继续。）';

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

async function readStream(
  stream: ReadableStream<Uint8Array> | null | undefined,
  limit: number,
): Promise<string> {
  if (!stream) return '';
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (text.length < limit) {
      text += decoder.decode(value, { stream: true });
    }
  }
  if (text.length < limit) {
    text += decoder.decode();
  }
  return text.slice(0, limit);
}

/** Extracts the final `result` message emitted by `--output-format json`. */
function parseHeadlessResult(stdout: string): {
  ok: boolean;
  result: string | null;
  error: string | null;
} | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    let parsed: HeadlessResult;
    try {
      parsed = JSON.parse(lines[index]) as HeadlessResult;
    } catch {
      continue;
    }
    if (!parsed || parsed.type !== 'result') continue;
    const isError =
      parsed.is_error === true ||
      (typeof parsed.subtype === 'string' && parsed.subtype !== 'success');
    const resultText =
      typeof parsed.result === 'string' ? parsed.result.trim() : '';
    const errors = Array.isArray(parsed.errors)
      ? parsed.errors.map((item) => String(item)).filter(Boolean)
      : [];
    if (isError) {
      return {
        ok: false,
        result: resultText ? truncate(resultText, MAX_RESULT_LENGTH) : null,
        error: truncate(
          errors.join('\n') ||
            resultText ||
            `任务执行失败（${String(parsed.subtype ?? 'unknown')}）`,
          MAX_RESULT_LENGTH,
        ),
      };
    }
    return {
      ok: true,
      result: resultText ? truncate(resultText, MAX_RESULT_LENGTH) : '',
      error: null,
    };
  }
  return null;
}

function runSessionTitle(task: ScheduledTask, date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const base = task.title.length > 64 ? `${task.title.slice(0, 64)}…` : task.title;
  return `${base} · ${month}-${day}`;
}

export class TaskScheduler {
  private readonly store: ScheduledTaskStore;
  private readonly running = new Set<number>();
  private readonly procs = new Map<number, { kill(): void }>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly deps: TaskSchedulerDeps) {
    this.store = deps.store;
  }

  /** Tasks with a transient `running` flag for the HTTP API. */
  listTasks(): Array<ScheduledTask & { running: boolean }> {
    return this.store
      .list()
      .map((task) => ({ ...task, running: this.running.has(task.id) }));
  }

  isRunning(taskId: number): boolean {
    return this.running.has(taskId);
  }

  start(): void {
    if (this.timer) return;
    this.store.recoverInterrupted();
    this.tick();
    this.timer = setInterval(
      () => this.tick(),
      this.deps.tickMs ?? DEFAULT_TICK_MS,
    );
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    for (const proc of this.procs.values()) {
      try {
        proc.kill();
      } catch {
        // Already exited.
      }
    }
    this.procs.clear();
  }

  /** Creates a run record and starts execution in the background. */
  trigger(taskId: number, manual: boolean): ScheduledTaskRun | null {
    if (this.running.has(taskId)) return null;
    const task = this.store.get(taskId);
    if (!task) return null;
    const sessionId = crypto.randomUUID();
    const startedAt = new Date().toISOString();
    const run = this.store.createRun(task.id, sessionId, startedAt);
    // Scheduled runs advance the next due time immediately, so a long-running
    // run doesn't leave a stale (already past) next_run_at on the UI and the
    // same occurrence can never be picked up twice.
    const nextRunAt = manual
      ? undefined
      : computeNextRun(task.time, new Date(startedAt)).toISOString();
    this.store.updateRunState(task.id, {
      last_run_at: startedAt,
      last_status: 'running',
      last_error: null,
      last_session_id: sessionId,
      ...(nextRunAt !== undefined ? { next_run_at: nextRunAt } : {}),
    });
    this.running.add(task.id);
    void this.execute(task, run, sessionId, startedAt)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        this.finish(task, run, sessionId, startedAt, {
          ok: false,
          result: null,
          error: message,
        });
      })
      .finally(() => {
        this.running.delete(task.id);
      });
    return run;
  }

  private tick(): void {
    const now = new Date();
    for (const task of this.store.list()) {
      if (!task.enabled || this.running.has(task.id)) continue;
      const nextRun = task.next_run_at ? new Date(task.next_run_at) : null;
      if (!nextRun || Number.isNaN(nextRun.getTime())) {
        this.store.update(task.id, {
          next_run_at: computeNextRun(task.time, now).toISOString(),
        });
        continue;
      }
      if (nextRun.getTime() > now.getTime()) continue;
      this.deps.log?.(`scheduled task due: id=${task.id} title=${task.title}`);
      this.trigger(task.id, false);
    }
  }

  private async execute(
    task: ScheduledTask,
    run: ScheduledTaskRun,
    sessionId: string,
    startedAt: string,
  ): Promise<void> {
    const title = runSessionTitle(task, new Date(startedAt));
    let outcome: { ok: boolean; result: string | null; error: string | null };
    try {
      const extensions = loadStockExtensions(this.deps.repoRoot);
      const launch = buildTerminalLaunch(
        this.deps.repoRoot,
        this.deps.stockRoot,
        extensions.catalog,
        extensions.agentBodies,
        {
          sessionId,
          resume: false,
          preferences: this.deps.getPreferences(),
        },
      );
      const args = [
        ...launch.args,
        '--print',
        '--output-format',
        'json',
        `${AUTOMATED_PREFIX}\n\n${task.prompt}`,
      ];
      this.deps.log?.(`scheduled run start: task=${task.id} session=${sessionId}`);
      const proc = Bun.spawn({
        cmd: [process.execPath, ...args],
        cwd: this.deps.repoRoot,
        env: launch.env,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      });
      this.procs.set(task.id, proc);
      let timedOut = false;
      const timeoutMs = this.deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          proc.kill();
        } catch {
          // Process already exited.
        }
      }, timeoutMs);
      let code = 0;
      let stdout = '';
      let stderr = '';
      try {
        [code, stdout, stderr] = await Promise.all([
          proc.exited,
          readStream(proc.stdout, MAX_STREAM_LENGTH),
          readStream(proc.stderr, MAX_STREAM_LENGTH),
        ]);
      } finally {
        clearTimeout(timer);
        this.procs.delete(task.id);
      }
      const parsed = parseHeadlessResult(stdout);
      if (timedOut) {
        outcome = {
          ok: false,
          result: parsed?.result ?? null,
          error: `任务执行超时（${Math.round(timeoutMs / 60_000)} 分钟）`,
        };
      } else if (parsed) {
        const ok = parsed.ok && code === 0;
        outcome = {
          ok,
          result: parsed.result,
          error: ok
            ? null
            : parsed.error || stderr.trim() || `CLI 退出（code=${code}）`,
        };
      } else if (code === 0) {
        const text = stdout.trim();
        outcome = {
          ok: true,
          result: truncate(text, MAX_RESULT_LENGTH),
          error: null,
        };
      } else {
        outcome = {
          ok: false,
          result: null,
          error: truncate(
            stderr.trim() || stdout.trim() || `CLI 退出（code=${code}）`,
            MAX_RESULT_LENGTH,
          ),
        };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      outcome = { ok: false, result: null, error: message };
    }
    this.finish(task, run, sessionId, startedAt, outcome);
    this.deps.log?.(
      `scheduled run end: task=${task.id} session=${sessionId} status=${
        outcome.ok ? 'success' : 'failed'
      }`,
    );
  }

  private finish(
    task: ScheduledTask,
    run: ScheduledTaskRun,
    sessionId: string,
    startedAt: string,
    outcome: { ok: boolean; result: string | null; error: string | null },
  ): void {
    const finishedAt = new Date().toISOString();
    const status: 'success' | 'failed' = outcome.ok ? 'success' : 'failed';
    try {
      this.store.finishRun(run.id, {
        status,
        finishedAt,
        error: outcome.error,
        result: outcome.result,
      });
    } catch {
      // Task may have been deleted while running.
    }
    try {
      this.store.updateRunState(task.id, {
        last_run_at: startedAt,
        last_status: status,
        last_error: outcome.error,
        last_session_id: sessionId,
      });
    } catch {
      // Best effort; the run record still reflects the outcome.
    }
    const title = runSessionTitle(task, new Date(startedAt));
    const output = outcome.ok
      ? outcome.result ?? ''
      : `[定时任务失败]\n${outcome.error ?? '未知错误'}`;
    try {
      this.deps.onRunFinished({
        id: sessionId,
        title,
        createdAt: startedAt,
        updatedAt: finishedAt,
        output,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log?.(`scheduled session register failed: ${message}`);
    }
    try {
      this.deps.onRunCompleted?.({
        taskId: task.id,
        taskTitle: task.title,
        status: outcome.ok ? 'success' : 'failed',
        result: outcome.result,
        error: outcome.error,
        sessionId,
        startedAt,
        finishedAt,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log?.(`scheduled completion hook failed: ${message}`);
    }
  }
}

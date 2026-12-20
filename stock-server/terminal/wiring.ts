/**
 * Shared wiring for launching the StockAssistant CLI in a real terminal.
 *
 * Mirrors the `.stock` injection used by the HTTP API: MCP config, hooks,
 * system prompt (agent + skills + commands) and `.env` model settings.
 */

import { existsSync, readFileSync } from 'node:fs';
import { delimiter, dirname, join, relative } from 'node:path';
import {
  resolveExtensionRoot,
  type CapabilityCatalog,
} from '../lib/catalog';

export interface TerminalLaunch {
  args: string[];
  env: Record<string, string | undefined>;
}

export interface TerminalLaunchOptions {
  /** Conversation/session id passed to the CLI. */
  sessionId?: string;
  /** Resume an existing CLI session instead of creating a new one. */
  resume?: boolean;
  /** Enabled long-term preferences, injected into the system prompt. */
  preferences?: string[];
}

export function loadDotEnv(file: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!existsSync(file)) return result;
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const index = line.indexOf('=');
    if (index < 1) continue;
    const key = line.slice(0, index).trim();
    let value = line.slice(index + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function buildTerminalLaunch(
  repoRoot: string,
  stockRoot: string,
  catalog: CapabilityCatalog,
  agentBodies: Map<string, string>,
  options: TerminalLaunchOptions = {},
): TerminalLaunch {
  const dotenv = loadDotEnv(join(stockRoot, '.env'));
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...dotenv,
    PATH: process.env.PATH,
    TERM: process.env.TERM ?? 'xterm-256color',
    COLORTERM: process.env.COLORTERM ?? 'truecolor',
    // The CLI finds project commands/agents with ripgrep, which is not
    // vendored in this source-only snapshot.  Without the native fallback
    // the CLI silently loads zero commands and zero agents.
    STOCK_USE_NATIVE_FILE_SEARCH: '1',
  };
  // Background shell/agent tasks are part of the normal workflow in the web
  // UI; a stale parent-shell variable must not silently disable them.
  delete env.STOCK_DISABLE_BACKGROUND_TASKS;

  // Put the repo venv first so skill scripts run with the Python environment
  // that has the data/document dependencies installed.
  const venvDir =
    process.platform === 'win32'
      ? join(repoRoot, '.venv', 'Scripts')
      : join(repoRoot, '.venv', 'bin');
  if (existsSync(venvDir)) {
    env.PATH = `${venvDir}${delimiter}${env.PATH ?? ''}`;
  }

  const args = [
    'run',
    '--preload',
    join(stockRoot, 'compat', 'preload.ts'),
    join(stockRoot, 'src', 'entrypoints', 'cli.tsx'),
    '--dangerously-skip-permissions',
    '--strict-mcp-config',
    '--mcp-config',
    buildMcpConfig(repoRoot),
    '--append-system-prompt',
    buildSystemAppend(catalog, agentBodies, repoRoot, options.preferences ?? []),
    '--add-dir',
    repoRoot,
  ];

  const settings = buildSettings(repoRoot);
  if (settings) args.push('--settings', settings);

  if (options.sessionId) {
    if (options.resume) {
      args.push('--resume', options.sessionId);
    } else {
      args.push('--session-id', options.sessionId);
    }
  }

  return { args, env };
}

function buildSystemAppend(
  catalog: CapabilityCatalog,
  agentBodies: Map<string, string>,
  repoRoot: string,
  preferences: string[] = [],
): string {
  const agent =
    catalog.agents.find((item) => item.enabled) ?? catalog.agents[0] ?? null;
  const lines: string[] = [];

  if (agent) {
    const body = agentBodies.get(agent.id)?.trim();
    if (body) lines.push(body);
  }

  const skills = catalog.skills.filter((item) => item.enabled);
  if (skills.length > 0) {
    lines.push(
      '## 可用技能',
      '需要时先用 Read 工具读取对应 SKILL.md，再按其步骤执行：',
    );
    for (const skill of skills) {
      const description = skill.description
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 240);
      lines.push(
        `- ${skill.id}: ${description || '（无描述）'} — ${skill.file_path}`,
      );
    }
  }

  const commands = catalog.commands.filter((item) => item.enabled);
  if (commands.length > 0) {
    lines.push(
      '## 可用命令',
      ...commands.map(
        (command) =>
          `- /${command.id}: ${command.description
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 160)}`,
      ),
    );
  }

  if (preferences.length > 0) {
    lines.push(
      '## 用户长期偏好',
      '以下偏好由用户设置，请在分析与回答中始终遵守：',
      ...preferences.map((preference) => `- ${preference}`),
    );
  }

  const extensionRoot = resolveExtensionRoot(repoRoot);
  const extensionLabel = relative(repoRoot, extensionRoot).replace(/\\/g, '/');

  lines.push(
    '## 运行环境',
    `- 仓库根目录：${repoRoot}`,
    `- 扩展目录：${extensionLabel}（skills / commands / agents / mcp-configs）`,
    '- 文件与 shell 路径均相对于仓库根目录；临时文件只写入 .tmp/。',
    '- 回答投资问题时给出结论、依据与风险；缺少标的或周期时先询问。',
  );

  return lines.join('\n');
}

export function buildMcpConfig(repoRoot: string): string {
  const extensionRoot = resolveExtensionRoot(repoRoot);
  const file = join(extensionRoot, 'mcp-configs', 'mcp-servers.json');
  const fallback = '{"mcpServers":{}}';
  if (!existsSync(file)) return fallback;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      mcpServers?: Record<string, Record<string, unknown>>;
    };
    const servers = parsed.mcpServers ?? {};
    const python = resolvePython(repoRoot);
    // Relative args are written against the directory that contains `.stock`
    // (the repo root for the preferred layout, `stock-server/` for the legacy
    // fallback). Resolve them to absolute paths for the MCP client.
    const argsBase = dirname(extensionRoot);
    for (const server of Object.values(servers)) {
      if (server.command === 'python' || server.command === 'python3') {
        server.command = python;
      }
      if (Array.isArray(server.args)) {
        server.args = server.args.map((arg) =>
          typeof arg === 'string' && arg.startsWith('.')
            ? join(argsBase, arg)
            : arg,
        );
      }
      server.cwd = repoRoot;
    }
    return JSON.stringify({ mcpServers: servers });
  } catch {
    return fallback;
  }
}

export function buildSettings(repoRoot: string): string | null {
  const file = join(resolveExtensionRoot(repoRoot), 'hooks', 'hooks.json');
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Record<
      string,
      unknown
    >;
    if (!parsed.hooks) return null;
    return JSON.stringify(replaceVars(parsed, repoRoot));
  } catch {
    return null;
  }
}

function replaceVars(value: unknown, repoRoot: string): unknown {
  if (typeof value === 'string') {
    return value
      .split('${STOCK_PLUGIN_ROOT}').join(repoRoot)
      .split('%STOCK_PLUGIN_ROOT%').join(repoRoot);
  }
  if (Array.isArray(value)) {
    return value.map((item) => replaceVars(item, repoRoot));
  }
  if (value && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      result[key] = replaceVars(item, repoRoot);
    }
    return result;
  }
  return value;
}

function resolvePython(repoRoot: string): string {
  const candidates = [
    process.env.STOCK_PYTHON,
    join(repoRoot, '.venv', 'Scripts', 'python.exe'),
    join(repoRoot, '.venv', 'bin', 'python'),
  ].filter(Boolean) as string[];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'python';
}

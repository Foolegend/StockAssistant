/**
 * Simplified local workflow runtime.
 *
 * Workflows live under `.stock/workflows/`:
 * - Declarative Markdown/YAML (`.md` / `.yaml` / `.yml`): parsed by
 *   `tools/WorkflowTool/declarative.ts` (recommended for end users).
 * - JavaScript/TypeScript modules (`.js` / `.mjs` / `.cjs` / `.ts`):
 *   default-export an async function receiving
 *   `{ args, argv, workflowName, runId, signal, agent, parallel, log }`.
 *
 * `agent({ prompt, ... })` runs a subagent through the regular `runAgent`
 * pipeline and returns its final text (or a structured object when `schema`
 * is provided). Each run is registered as a `local_workflow` background task.
 */

import { readFile, stat } from 'node:fs/promises'
import { extname } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  OUTPUT_FILE_TAG,
  STATUS_TAG,
  SUMMARY_TAG,
  TASK_ID_TAG,
  TASK_NOTIFICATION_TAG,
  TASK_TYPE_TAG,
  TOOL_USE_ID_TAG,
} from '../../constants/xml.js'
import type { CanUseToolFn } from '../../hooks/useCanUseTool.js'
import type { AppState } from '../../state/AppState.js'
import type { SetAppState, Task, TaskStateBase } from '../../Task.js'
import { createTaskStateBase, generateTaskId } from '../../Task.js'
import type { Tool, ToolUseContext, Tools } from '../../Tool.js'
import { runAgent } from '../../tools/AgentTool/runAgent.js'
import { isBuiltInAgent } from '../../tools/AgentTool/loadAgentsDir.js'
import { createDeclarativeWorkflowRunner } from '../../tools/WorkflowTool/declarative.js'
import {
  createSyntheticOutputTool,
  SYNTHETIC_OUTPUT_TOOL_NAME,
} from '../../tools/SyntheticOutputTool/SyntheticOutputTool.js'
import { asAgentId } from '../../types/ids.js'
import type { Message } from '../../types/message.js'
import { registerCleanup } from '../../utils/cleanupRegistry.js'
import { AbortError, errorMessage } from '../../utils/errors.js'
import { enqueuePendingNotification } from '../../utils/messageQueueManager.js'
import {
  createUserMessage,
  extractTextContent,
  getLastAssistantMessage,
} from '../../utils/messages.js'
import type { ModelAlias } from '../../utils/model/aliases.js'
import { getQuerySourceForAgent } from '../../utils/promptCategory.js'
import {
  appendTaskOutput,
  evictTaskOutput,
  flushTaskOutput,
  getTaskOutputPath,
} from '../../utils/task/diskOutput.js'
import { registerTask, updateTaskState } from '../../utils/task/framework.js'
import { escapeXml } from '../../utils/xml.js'

export type WorkflowAgentStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'skipped'
  | 'killed'

export interface WorkflowAgentState {
  id: string
  index: number
  description: string
  prompt: string
  agentType?: string
  subagentType?: string
  status: WorkflowAgentStatus
  startedAt?: number
  endedAt?: number
  summary?: string
  result?: string
  error?: string
}

export type LocalWorkflowTaskState = TaskStateBase & {
  type: 'local_workflow'
  workflowName: string
  summary?: string
  agentCount: number
  agents: WorkflowAgentState[]
  scriptPath?: string
  args?: string
  result?: string
  error?: string
  abortController?: AbortController
  agentControllers?: Map<string, AbortController>
  unregisterCleanup?: () => void
  isBackgrounded?: boolean
}

export interface WorkflowAgentOptions {
  prompt: string
  description?: string
  agentType?: string
  subagent_type?: string
  /** Alias for subagent_type. */
  agent?: string
  model?: string
  maxTurns?: number
  schema?: Record<string, unknown>
  allowedTools?: string[]
}

export interface WorkflowContext {
  args: string
  argv: string[]
  workflowName: string
  runId: string
  signal: AbortSignal
  agent(options: WorkflowAgentOptions): Promise<unknown>
  parallel<T>(
    tasks: Array<() => Promise<T> | T>,
    concurrency?: number,
  ): Promise<T[]>
  log(message: string): void
}

export interface WorkflowTaskResult {
  status: 'completed' | 'failed' | 'killed'
  result?: string
  error?: string
}

export interface StartWorkflowTaskOptions {
  workflowName: string
  scriptPath: string
  args: string
  description: string
  toolUseContext: ToolUseContext
  canUseTool?: CanUseToolFn
}

interface AgentRunRecord {
  id: string
  index: number
  options: WorkflowAgentOptions
  abortController: AbortController
  skipRequested: boolean
  running: boolean
}

interface ActiveWorkflowRun {
  skipAgent(agentId: string): void
  retryAgent(agentId: string): Promise<void>
  killAll(): void
}

const activeRuns = new Map<string, ActiveWorkflowRun>()
type SetStateLike = (updater: (prev: AppState) => AppState) => void

function splitArgs(args: string): string[] {
  const tokens: string[] = []
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g
  let match: RegExpExecArray | null
  while ((match = pattern.exec(args)) !== null) {
    tokens.push(match[1] ?? match[2] ?? match[3] ?? '')
  }
  return tokens
}

function stringifyResult(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value.trim()
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

async function loadWorkflowModule(scriptPath: string): Promise<{
  run: (ctx: WorkflowContext) => Promise<unknown> | unknown
}> {
  let mtime = Date.now()
  try {
    const info = await stat(scriptPath)
    mtime = Math.round(info.mtimeMs)
  } catch {
    // Let import surface the missing-file error.
  }
  const mod = (await import(
    `${pathToFileURL(scriptPath).href}?t=${mtime}`
  )) as {
    default?: unknown
    run?: unknown
  }
  const candidate =
    typeof mod.default === 'function'
      ? mod.default
      : typeof mod.run === 'function'
        ? mod.run
        : typeof (mod.default as { run?: unknown } | undefined)?.run === 'function'
          ? (mod.default as { run: unknown }).run
          : undefined
  if (typeof candidate !== 'function') {
    throw new Error(
      'Workflow script must export default async function run(ctx) or named run(ctx)',
    )
  }
  return {
    run: candidate as (ctx: WorkflowContext) => Promise<unknown> | unknown,
  }
}

function pickAgentDefinition(
  toolUseContext: ToolUseContext,
  requested?: string,
) {
  const activeAgents = toolUseContext.options.agentDefinitions.activeAgents
  const appState = toolUseContext.getAppState()
  const preferred =
    requested ||
    (typeof (appState as { agent?: unknown }).agent === 'string'
      ? (appState as { agent?: string }).agent
      : undefined) ||
    (activeAgents.some(agent => agent.agentType === 'investment-analyst')
      ? 'investment-analyst'
      : 'general-purpose')
  return (
    activeAgents.find(agent => agent.agentType === preferred) ??
    activeAgents.find(agent => agent.agentType === 'general-purpose') ??
    activeAgents[0]
  )
}

function patchTaskAgent(
  taskId: string,
  agentId: string,
  patch: Partial<WorkflowAgentState>,
  setAppState: SetAppState,
): void {
  updateTaskState<LocalWorkflowTaskState>(taskId, setAppState, task => {
    let changed = false
    const agents = task.agents.map(agent => {
      if (agent.id !== agentId) return agent
      changed = true
      return { ...agent, ...patch }
    })
    if (!changed) return task
    const completed = agents.filter(agent => agent.status === 'completed').length
    return {
      ...task,
      agents,
      agentCount: agents.length,
      summary: `${completed}/${agents.length} agents done`,
    }
  })
}

async function runSingleAgent(params: {
  taskId: string
  toolUseContext: ToolUseContext
  canUseTool?: CanUseToolFn
  agentId: string
  index: number
  options: WorkflowAgentOptions
  description: string
  abortController: AbortController
}): Promise<unknown> {
  const { toolUseContext, options, abortController } = params
  const selected = pickAgentDefinition(
    toolUseContext,
    options.agentType ?? options.subagent_type ?? options.agent,
  )
  if (!selected) {
    throw new Error(
      'No agent definitions are available for workflow subagents',
    )
  }

  let prompt = options.prompt.trim()
  let availableTools: Tool[] = [...toolUseContext.options.tools]

  if (options.schema && typeof options.schema === 'object') {
    const created = createSyntheticOutputTool(
      options.schema as Record<string, unknown>,
    )
    if ('error' in created) {
      throw new Error(`Invalid workflow agent schema: ${created.error}`)
    }
    availableTools = availableTools.filter(
      tool => tool.name !== SYNTHETIC_OUTPUT_TOOL_NAME,
    )
    availableTools.push(created.tool as Tool)
    prompt += `\n\n最终结果必须通过 ${SYNTHETIC_OUTPUT_TOOL_NAME} 工具提交，字段需符合以下 JSON Schema：\n${JSON.stringify(
      options.schema,
      null,
      2,
    )}`
  }

  const canUse =
    params.canUseTool ??
    ((async (_tool: Tool, input: Record<string, unknown>) => ({
      behavior: 'allow' as const,
      updatedInput: input,
    })) as unknown as CanUseToolFn)

  const agentMessages: Message[] = []
  let structuredOutput: unknown = undefined
  const querySource = getQuerySourceForAgent(
    selected.agentType,
    isBuiltInAgent(selected),
  )

  const generator = runAgent({
    agentDefinition: selected,
    promptMessages: [createUserMessage({ content: prompt })],
    toolUseContext,
    canUseTool: canUse,
    isAsync: false,
    querySource,
    override: {
      agentId: asAgentId(params.agentId),
      abortController,
    },
    model: options.model ? (options.model as ModelAlias) : undefined,
    maxTurns: options.maxTurns,
    availableTools: availableTools as Tools,
    allowedTools: options.allowedTools,
    description: params.description,
    transcriptSubdir: `workflows/${params.taskId}`,
  })

  for await (const message of generator) {
    agentMessages.push(message)
    const attachment = (message as { attachment?: { type?: string; data?: unknown } }).attachment
    if (attachment?.type === 'structured_output') {
      structuredOutput = attachment.data
    }
  }

  if (options.schema) {
    if (structuredOutput === undefined) {
      throw new Error(
        `Agent did not return structured output via ${SYNTHETIC_OUTPUT_TOOL_NAME}`,
      )
    }
    return structuredOutput
  }

  const last = getLastAssistantMessage(agentMessages)
  if (last) {
    const text = extractTextContent(
      last.message.content as Array<{ type: string }>,
      '\n',
    ).trim()
    if (text) return text
  }
  for (let i = agentMessages.length - 1; i >= 0; i--) {
    const message = agentMessages[i]
    if (message?.type !== 'assistant') continue
    const text = extractTextContent(
      message.message.content as Array<{ type: string }>,
      '\n',
    ).trim()
    if (text) return text
  }
  return ''
}

function enqueueWorkflowNotification(params: {
  taskId: string
  workflowName: string
  status: 'completed' | 'failed' | 'killed'
  toolUseId?: string
  result?: string
  error?: string
}): void {
  const outputPath = getTaskOutputPath(params.taskId)
  const toolUseIdLine = params.toolUseId
    ? `\n<${TOOL_USE_ID_TAG}>${params.toolUseId}</${TOOL_USE_ID_TAG}>`
    : ''
  const summary =
    params.status === 'completed'
      ? `Workflow "${params.workflowName}" completed`
      : params.status === 'failed'
        ? `Workflow "${params.workflowName}" failed: ${params.error || 'Unknown error'}`
        : `Workflow "${params.workflowName}" was stopped`
  const resultSection = params.result
    ? `\n<result>${truncate(params.result, 12_000)}</result>`
    : ''
  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${params.taskId}</${TASK_ID_TAG}>${toolUseIdLine}
<${TASK_TYPE_TAG}>local_workflow</${TASK_TYPE_TAG}>
<${OUTPUT_FILE_TAG}>${outputPath}</${OUTPUT_FILE_TAG}>
<${STATUS_TAG}>${params.status}</${STATUS_TAG}>
<${SUMMARY_TAG}>${escapeXml(summary)}</${SUMMARY_TAG}>${resultSection}
</${TASK_NOTIFICATION_TAG}>`
  enqueuePendingNotification({
    value: message,
    mode: 'task-notification',
  })
  void flushTaskOutput(params.taskId).then(() => evictTaskOutput(params.taskId))
}

export function killWorkflowTask(
  taskId: string,
  setAppState: SetStateLike,
): void {
  let killed = false
  let unregisterCleanup: (() => void) | undefined
  updateTaskState<LocalWorkflowTaskState>(taskId, setAppState, task => {
    if (task.status !== 'running' && task.status !== 'pending') return task
    killed = true
    unregisterCleanup = task.unregisterCleanup
    task.abortController?.abort()
    const agents = task.agents.map(agent =>
      agent.status === 'running' || agent.status === 'pending'
        ? { ...agent, status: 'killed' as const, endedAt: Date.now() }
        : agent,
    )
    return {
      ...task,
      status: 'killed',
      notified: true,
      endTime: Date.now(),
      agents,
      abortController: undefined,
      unregisterCleanup: undefined,
    }
  })
  if (!killed) return
  activeRuns.get(taskId)?.killAll()
  try {
    unregisterCleanup?.()
  } catch {
    // Best effort.
  }
  void flushTaskOutput(taskId).then(() => evictTaskOutput(taskId))
}

export function skipWorkflowAgent(
  taskId: string,
  agentId: string,
  _setAppState: SetStateLike,
): void {
  activeRuns.get(taskId)?.skipAgent(agentId)
}

export function retryWorkflowAgent(
  taskId: string,
  agentId: string,
  _setAppState: SetStateLike,
): void {
  void activeRuns.get(taskId)?.retryAgent(agentId)
}

export function startWorkflowTask(
  params: StartWorkflowTaskOptions,
): { taskId: string; done: Promise<WorkflowTaskResult> } {
  const taskId = generateTaskId('local_workflow')
  const toolUseContext = params.toolUseContext
  const rootSetAppState =
    toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState
  const abortController = new AbortController()
  const base = createTaskStateBase(
    taskId,
    'local_workflow',
    params.description,
    toolUseContext.toolUseId,
  )
  const task: LocalWorkflowTaskState = {
    ...base,
    type: 'local_workflow',
    status: 'running',
    workflowName: params.workflowName,
    summary: params.description,
    agentCount: 0,
    agents: [],
    scriptPath: params.scriptPath,
    args: params.args,
    abortController,
    agentControllers: new Map(),
    isBackgrounded: true,
  }
  registerTask(task, rootSetAppState)
  const unregisterCleanup = registerCleanup(async () => {
    killWorkflowTask(taskId, rootSetAppState)
  })
  updateTaskState<LocalWorkflowTaskState>(taskId, rootSetAppState, current => ({
    ...current,
    unregisterCleanup,
  }))

  appendTaskOutput(
    taskId,
    `Workflow "${params.workflowName}" started${
      params.args ? ` with args: ${params.args}` : ''
    }\n`,
  )

  const done = executeWorkflowTask({
    taskId,
    ...params,
    rootSetAppState,
    abortController,
    unregisterCleanup,
  }).finally(() => {
    activeRuns.delete(taskId)
  })
  // The tool starts workflows in the background without awaiting `done`;
  // attach a no-op rejection handler so unexpected failures never surface as
  // unhandled rejections (callers that await `done` still see the rejection).
  void done.catch(() => {})
  return { taskId, done }
}

async function executeWorkflowTask(params: StartWorkflowTaskOptions & {
  taskId: string
  rootSetAppState: SetStateLike
  abortController: AbortController
  unregisterCleanup: () => void
}): Promise<WorkflowTaskResult> {
  const {
    taskId,
    workflowName,
    scriptPath,
    args,
    rootSetAppState,
    abortController,
    unregisterCleanup,
    toolUseContext,
    canUseTool,
  } = params

  const records = new Map<string, AgentRunRecord>()
  let agentSeq = 0

  const runAgentRecord = async (record: AgentRunRecord): Promise<unknown> => {
    record.running = true
    const description =
      record.options.description?.trim() || `Agent ${record.index + 1}`
    patchTaskAgent(
      taskId,
      record.id,
      {
        status: 'running',
        startedAt: Date.now(),
        error: undefined,
        endedAt: undefined,
      },
      rootSetAppState,
    )
    appendTaskOutput(
      taskId,
      `\n[workflow] agent ${record.index + 1} "${description}" started\n`,
    )
    try {
      const result = await runSingleAgent({
        taskId,
        toolUseContext,
        canUseTool,
        agentId: record.id,
        index: record.index,
        options: { ...record.options, description },
        description,
        abortController: record.abortController,
      })
      if (record.skipRequested) {
        patchTaskAgent(
          taskId,
          record.id,
          { status: 'skipped', endedAt: Date.now(), summary: '已跳过' },
          rootSetAppState,
        )
        appendTaskOutput(taskId, `[workflow] agent ${record.index + 1} skipped\n`)
        return ''
      }
      const resultText = stringifyResult(result)
      patchTaskAgent(
        taskId,
        record.id,
        {
          status: 'completed',
          endedAt: Date.now(),
          result: resultText,
          summary: resultText.slice(0, 160),
          error: undefined,
        },
        rootSetAppState,
      )
      appendTaskOutput(
        taskId,
        `[workflow] agent ${record.index + 1} completed\n`,
      )
      return result
    } catch (error) {
      if (record.skipRequested || abortController.signal.aborted) {
        const status: WorkflowAgentStatus = record.skipRequested
          ? 'skipped'
          : 'killed'
        patchTaskAgent(
          taskId,
          record.id,
          {
            status,
            endedAt: Date.now(),
            summary: status === 'skipped' ? '已跳过' : '已停止',
            error: status === 'skipped' ? undefined : errorMessage(error),
          },
          rootSetAppState,
        )
        return ''
      }
      const message = errorMessage(error)
      patchTaskAgent(
        taskId,
        record.id,
        { status: 'failed', endedAt: Date.now(), error: message, summary: message.slice(0, 160) },
        rootSetAppState,
      )
      appendTaskOutput(
        taskId,
        `[workflow] agent ${record.index + 1} failed: ${message}\n`,
      )
      throw error
    } finally {
      record.running = false
    }
  }

  const ctx: WorkflowContext = {
    args,
    argv: splitArgs(args),
    workflowName,
    runId: taskId,
    signal: abortController.signal,
    async agent(options: WorkflowAgentOptions): Promise<unknown> {
      if (
        !options ||
        typeof options.prompt !== 'string' ||
        !options.prompt.trim()
      ) {
        throw new Error('workflow agent({ prompt }) requires a non-empty prompt')
      }
      if (abortController.signal.aborted) {
        throw new AbortError()
      }
      const index = agentSeq++
      const agentId = `wf_${taskId}-${index}`
      const agentAbort = new AbortController()
      const onAbort = (): void => agentAbort.abort(abortController.signal.reason)
      if (abortController.signal.aborted) {
        agentAbort.abort(abortController.signal.reason)
      } else {
        abortController.signal.addEventListener('abort', onAbort, { once: true })
      }
      const record: AgentRunRecord = {
        id: agentId,
        index,
        options,
        abortController: agentAbort,
        skipRequested: false,
        running: false,
      }
      records.set(agentId, record)
      const description = options.description?.trim() || `Agent ${index + 1}`
      const subagentType =
        options.agentType ?? options.subagent_type ?? options.agent
      updateTaskState<LocalWorkflowTaskState>(
        taskId,
        rootSetAppState,
        task => {
          const agents: WorkflowAgentState[] = [
            ...task.agents,
            {
              id: agentId,
              index,
              description,
              prompt: options.prompt,
              agentType: subagentType,
              subagentType,
              status: 'pending',
            },
          ]
          return {
            ...task,
            agents,
            agentCount: agents.length,
            summary: `${agents.filter(item => item.status === 'completed').length}/${agents.length} agents done`,
          }
        },
      )
      return runAgentRecord(record)
    },
    async parallel<T>(
      tasks: Array<() => Promise<T> | T>,
      concurrency?: number,
    ): Promise<T[]> {
      if (!Array.isArray(tasks) || tasks.length === 0) return []
      const limit =
        typeof concurrency === 'number' && concurrency > 0
          ? Math.floor(concurrency)
          : tasks.length
      const results = new Array<T>(tasks.length)
      let nextIndex = 0
      const worker = async (): Promise<void> => {
        while (true) {
          const index = nextIndex++
          if (index >= tasks.length) return
          results[index] = await tasks[index]!()
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(limit, tasks.length) }, () => worker()),
      )
      return results
    },
    log(message: string) {
      appendTaskOutput(taskId, `${String(message)}\n`)
    },
  }

  activeRuns.set(taskId, {
    skipAgent(agentId: string) {
      const record = records.get(agentId)
      if (!record) return
      record.skipRequested = true
      record.abortController.abort('skipped')
    },
    async retryAgent(agentId: string) {
      const record = records.get(agentId)
      if (!record || record.running) return
      record.skipRequested = false
      record.abortController = new AbortController()
      if (abortController.signal.aborted) {
        record.abortController.abort(abortController.signal.reason)
      } else {
        abortController.signal.addEventListener(
          'abort',
          () => record.abortController!.abort(abortController.signal.reason),
          { once: true },
        )
      }
      await runAgentRecord(record).catch(() => {})
    },
    killAll() {
      for (const record of records.values()) {
        record.abortController.abort('workflow killed')
      }
    },
  })

  try {
    const ext = extname(scriptPath).toLowerCase()
    let run: (ctx: WorkflowContext) => Promise<unknown> | unknown
    if (ext === '.md' || ext === '.yaml' || ext === '.yml') {
      const raw = await readFile(scriptPath, 'utf8')
      run = createDeclarativeWorkflowRunner(raw, ext === '.md')
    } else {
      const loaded = await loadWorkflowModule(scriptPath)
      run = loaded.run
    }
    const abortPromise = new Promise<never>((_, reject) => {
      if (abortController.signal.aborted) {
        reject(new AbortError())
        return
      }
      abortController.signal.addEventListener(
        'abort',
        () => reject(new AbortError()),
        { once: true },
      )
    })
    const result = await Promise.race([
      Promise.resolve().then(() => run(ctx)),
      abortPromise,
    ])
    if (abortController.signal.aborted) {
      throw new AbortError()
    }
    const resultText = stringifyResult(result)
    if (resultText) {
      appendTaskOutput(taskId, `\n${resultText}\n`)
    }
    appendTaskOutput(taskId, '[workflow] completed\n')
    await finishWorkflowTask({
      taskId,
      workflowName,
      description: params.description,
      toolUseId: toolUseContext.toolUseId,
      status: 'completed',
      result: resultText,
      setAppState: rootSetAppState,
    })
    return { status: 'completed', result: resultText }
  } catch (error) {
    const killed = abortController.signal.aborted
    const status = killed ? 'killed' : 'failed'
    const message = killed ? undefined : errorMessage(error)
    if (message) {
      appendTaskOutput(taskId, `[workflow] failed: ${message}\n`)
    }
    await finishWorkflowTask({
      taskId,
      workflowName,
      description: params.description,
      toolUseId: toolUseContext.toolUseId,
      status,
      error: message,
      setAppState: rootSetAppState,
    })
    return { status, error: message }
  } finally {
    try {
      unregisterCleanup()
    } catch {
      // Best effort.
    }
  }
}

async function finishWorkflowTask(params: {
  taskId: string
  workflowName: string
  description: string
  toolUseId?: string
  status: 'completed' | 'failed' | 'killed'
  result?: string
  error?: string
  setAppState: SetStateLike
}): Promise<void> {
  let shouldNotify = false
  let unregisterCleanup: (() => void) | undefined
  updateTaskState<LocalWorkflowTaskState>(
    params.taskId,
    params.setAppState,
    task => {
      if (task.status === 'killed' || task.notified) {
        return task
      }
      shouldNotify = true
      unregisterCleanup = task.unregisterCleanup
      return {
        ...task,
        status: params.status,
        result: params.result ?? task.result,
        error: params.error ?? task.error,
        endTime: Date.now(),
        notified: true,
        abortController: undefined,
        unregisterCleanup: undefined,
      }
    },
  )
  try {
    unregisterCleanup?.()
  } catch {
    // Best effort.
  }
  if (!shouldNotify) return
  enqueueWorkflowNotification({
    taskId: params.taskId,
    workflowName: params.workflowName,
    status: params.status,
    toolUseId: params.toolUseId,
    result: params.result,
    error: params.error,
  })
}

export const LocalWorkflowTask: Task = {
  name: 'LocalWorkflowTask',
  type: 'local_workflow',
  async kill(taskId, setAppState) {
    killWorkflowTask(taskId, setAppState)
  },
}

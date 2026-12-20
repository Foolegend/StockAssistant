import { feature } from 'cc-feature'
import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { z } from 'zod/v4'
import {
  OUTPUT_FILE_TAG,
  SUMMARY_TAG,
  TASK_ID_TAG,
  TASK_NOTIFICATION_TAG,
  TOOL_USE_ID_TAG,
} from '../../constants/xml.js'
import { buildTool, type ToolDef } from '../../Tool.js'
import type { AppState } from '../../state/AppState.js'
import { spawnShellTask } from '../../tasks/LocalShellTask/LocalShellTask.js'
import type { AgentId } from '../../types/ids.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { logError } from '../../utils/log.js'
import { enqueuePendingNotification } from '../../utils/messageQueueManager.js'
import { exec } from '../../utils/Shell.js'
import { getTaskOutputDelta, getTaskOutputPath } from '../../utils/task/diskOutput.js'
import { escapeXml } from '../../utils/xml.js'
import { bashToolHasPermission } from '../BashTool/bashPermissions.js'
import { shouldUseSandbox } from '../BashTool/shouldUseSandbox.js'

export const MONITOR_TOOL_NAME = 'Monitor'

const MAX_LINE_LENGTH = 800
const PUMP_INTERVAL_MS = 400
const MAX_TIMER_MS = 2_147_483_647

const inputSchema = lazySchema(() =>
  z.strictObject({
    command: z
      .string()
      .describe('Shell command to run in the background; each stdout/stderr line is delivered as a notification.'),
    description: z
      .string()
      .optional()
      .describe('Short description of what is being monitored.'),
    timeout: z
      .number()
      .optional()
      .describe('Optional maximum runtime in milliseconds. Defaults to no timeout.'),
    dangerouslyDisableSandbox: z
      .boolean()
      .optional()
      .describe('Set this to true to run the command without sandboxing.'),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    task_id: z.string(),
    description: z.string(),
    status: z.literal('running'),
    output_file: z.string(),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>
export type Output = z.infer<OutputSchema>

function clippLine(line: string): string {
  const normalized = line.replace(/\r$/, '')
  return normalized.length > MAX_LINE_LENGTH
    ? `${normalized.slice(0, MAX_LINE_LENGTH)}…`
    : normalized
}

function notifyMonitorLine(params: {
  taskId: string
  description: string
  toolUseId?: string
  outputPath: string
  agentId?: AgentId
  line: string
}): void {
  const toolUseIdLine = params.toolUseId
    ? `\n<${TOOL_USE_ID_TAG}>${params.toolUseId}</${TOOL_USE_ID_TAG}>`
    : ''
  const message = `<${TASK_NOTIFICATION_TAG}>
<${TASK_ID_TAG}>${params.taskId}</${TASK_ID_TAG}>${toolUseIdLine}
<${OUTPUT_FILE_TAG}>${params.outputPath}</${OUTPUT_FILE_TAG}>
<${SUMMARY_TAG}>Monitor "${escapeXml(params.description)}": ${escapeXml(clippLine(params.line))}</${SUMMARY_TAG}>
</${TASK_NOTIFICATION_TAG}>`
  enqueuePendingNotification({
    value: message,
    mode: 'task-notification',
    priority: 'next',
    agentId: params.agentId,
  })
}

/**
 * Streams new output lines from the monitor's task output file into the
 * message queue, so each line wakes the model as a notification.
 */
function startMonitorPump(params: {
  taskId: string
  description: string
  toolUseId?: string
  outputPath: string
  agentId?: AgentId
  getAppState: () => AppState
}): () => void {
  let offset = 0
  let pending = ''
  let pumping = false
  let stopped = false

  const emitLines = (text: string): void => {
    pending += text
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const raw of lines) {
      const line = clippLine(raw)
      if (!line.trim()) continue
      notifyMonitorLine({ ...params, line })
    }
  }

  const drain = async (): Promise<void> => {
    if (pumping) return
    pumping = true
    try {
      const { content, newOffset } = await getTaskOutputDelta(
        params.taskId,
        offset,
      )
      offset = newOffset
      if (content) emitLines(content)
    } catch (error) {
      logError(error)
    } finally {
      pumping = false
    }
  }

  const timer = setInterval(() => {
    if (stopped) return
    void drain().then(() => {
      if (stopped) return
      const task = (
        params.getAppState().tasks as
          | Record<string, { status?: string }>
          | undefined
      )?.[params.taskId]
      if (!task || (task.status !== 'running' && task.status !== 'pending')) {
        stop()
      }
    })
  }, PUMP_INTERVAL_MS)
  timer.unref?.()

  const stop = (): void => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    void drain().finally(() => {
      if (pending.trim()) {
        notifyMonitorLine({ ...params, line: pending })
      }
      pending = ''
    })
  }

  return stop
}

export const MonitorTool = buildTool({
  name: MONITOR_TOOL_NAME,
  searchHint: 'stream events from a background process',
  maxResultSizeChars: 100_000,
  shouldDefer: true,
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  isEnabled() {
    return feature('MONITOR_TOOL')
  },
  isConcurrencySafe() {
    return true
  },
  isReadOnly() {
    return false
  },
  toAutoClassifierInput(input) {
    return input.command ?? ''
  },
  userFacingName() {
    return 'Monitor'
  },
  async description() {
    return 'Run a shell command in the background and deliver each output line as a notification.'
  },
  async prompt() {
    return `Run a long-lived shell command in the background and stream its output.

Use Monitor for streaming events from a background process (watching logs, polling APIs, tailing files). Each stdout/stderr line is delivered to you as a notification, so you can react without sleeping or polling. For one-shot commands that simply finish and return a result, use Bash with run_in_background instead.

The process keeps running until it exits or is stopped with TaskStop using the returned task_id.`
  },
  renderToolUseMessage(input) {
    return input.description ?? input.command ?? ''
  },
  async validateInput(input) {
    if (isEnvTruthy(process.env.STOCK_DISABLE_BACKGROUND_TASKS)) {
      return {
        result: false,
        message:
          'Background tasks are disabled (STOCK_DISABLE_BACKGROUND_TASKS is set).',
        errorCode: 1,
      }
    }
    if (!input.command || !input.command.trim()) {
      return {
        result: false,
        message: 'command is required',
        errorCode: 2,
      }
    }
    return { result: true }
  },
  async checkPermissions(input, context) {
    return bashToolHasPermission(input as never, context)
  },
  async call(input, toolUseContext) {
    const description = (input.description?.trim() || input.command).slice(0, 120)
    const shellCommand = await exec(
      input.command,
      toolUseContext.abortController.signal,
      'bash',
      {
        timeout: input.timeout ?? MAX_TIMER_MS,
        preventCwdChanges: false,
        shouldUseSandbox: shouldUseSandbox(input),
        shouldAutoBackground: false,
      },
    )
    const handle = await spawnShellTask(
      {
        command: input.command,
        description,
        shellCommand,
        toolUseId: toolUseContext.toolUseId,
        agentId: toolUseContext.agentId,
        kind: 'monitor',
      },
      {
        abortController: toolUseContext.abortController,
        getAppState: toolUseContext.getAppState,
        setAppState:
          toolUseContext.setAppStateForTasks ?? toolUseContext.setAppState,
      },
    )
    const outputPath = getTaskOutputPath(handle.taskId)
    const stopPump = startMonitorPump({
      taskId: handle.taskId,
      description,
      toolUseId: toolUseContext.toolUseId,
      outputPath,
      agentId: toolUseContext.agentId,
      getAppState: toolUseContext.getAppState,
    })
    // Flush any final lines once the process exits, before the shell task
    // evicts its output file.
    void shellCommand.result
      .then(() => stopPump())
      .catch(() => stopPump())
    return {
      data: {
        task_id: handle.taskId,
        description,
        status: 'running' as const,
        output_file: outputPath,
      },
    }
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    const content = `Monitor started in the background.
<${TASK_ID_TAG}>${output.task_id}</${TASK_ID_TAG}>
<${OUTPUT_FILE_TAG}>${output.output_file}</${OUTPUT_FILE_TAG}>
Each new output line will be delivered as a notification. Use TaskStop with task_id ${output.task_id} to stop it.`
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content,
    } as ToolResultBlockParam
  },
} satisfies ToolDef<InputSchema, Output>)

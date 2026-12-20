import type { AppState } from '../../state/AppState.js'
import type { SetAppState, Task, TaskStateBase } from '../../Task.js'
import type { AgentId } from '../../types/ids.js'
import { updateTaskState } from '../../utils/task/framework.js'

/**
 * State for a long-running monitor task. Core monitor processes run as
 * `LocalShellTask` with `kind: 'monitor'`; this type remains for monitor
 * implementations backed by MCP subscriptions and for the task panel/cleanup
 * paths shared across both.
 */
export type MonitorMcpTaskState = TaskStateBase & {
  type: 'monitor_mcp'
  description: string
  agentId?: AgentId
  serverName?: string
  toolName?: string
  lastEvent?: string
  eventsSeen?: number
  abortController?: AbortController
  unregisterCleanup?: () => void
}

export function isMonitorMcpTask(task: unknown): task is MonitorMcpTaskState {
  return (
    typeof task === 'object' &&
    task !== null &&
    'type' in task &&
    (task as { type?: unknown }).type === 'monitor_mcp'
  )
}

type SetAppStateFn = (updater: (prev: AppState) => AppState) => void

export function killMonitorMcp(
  taskId: string,
  setAppState: SetAppStateFn,
): void {
  let abortController: AbortController | undefined
  let unregisterCleanup: (() => void) | undefined
  updateTaskState<MonitorMcpTaskState>(taskId, setAppState, task => {
    if (task.status !== 'running') return task
    abortController = task.abortController
    unregisterCleanup = task.unregisterCleanup
    return {
      ...task,
      status: 'killed',
      notified: true,
      endTime: Date.now(),
      abortController: undefined,
      unregisterCleanup: undefined,
    }
  })
  try {
    abortController?.abort()
  } catch {
    // Already aborted.
  }
  try {
    unregisterCleanup?.()
  } catch {
    // Best effort cleanup.
  }
}

export function killMonitorMcpTasksForAgent(
  agentId: AgentId,
  getAppState: () => AppState,
  setAppState: SetAppStateFn,
): void {
  const tasks = getAppState().tasks ?? {}
  for (const [taskId, task] of Object.entries(tasks)) {
    if (
      isMonitorMcpTask(task) &&
      task.agentId === agentId &&
      task.status === 'running'
    ) {
      killMonitorMcp(taskId, setAppState)
    }
  }
}


export const MonitorMcpTask: Task = {
  name: 'MonitorMcpTask',
  type: 'monitor_mcp',
  async kill(taskId, setAppState) {
    killMonitorMcp(taskId, setAppState)
  },
}

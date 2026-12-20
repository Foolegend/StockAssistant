import React from 'react'
import type { DeepImmutable } from 'src/types/utils.js'
import { Box, Text } from '../../ink.js'
import type { MonitorMcpTaskState } from '../../tasks/MonitorMcpTask/MonitorMcpTask.js'
import { Byline } from '../design-system/Byline.js'
import { Dialog } from '../design-system/Dialog.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'

type Props = {
  task: DeepImmutable<MonitorMcpTaskState>
  onKill?: () => void
  onBack?: () => void
}

export function MonitorMcpDetailDialog({
  task,
  onKill,
  onBack,
}: Props): React.ReactNode {
  const onCancel = (): void => {
    onBack?.()
  }
  return (
    <Dialog
      title="Monitor details"
      onCancel={onCancel}
      color="background"
      inputGuide={exitState =>
        exitState.pending ? (
          <Text>Press {exitState.keyName} again to exit</Text>
        ) : (
          <Byline>
            {onBack && <KeyboardShortcutHint shortcut="←" action="go back" />}
            {task.status === 'running' && onKill && (
              <KeyboardShortcutHint shortcut="x" action="stop" />
            )}
          </Byline>
        )
      }
    >
      <Box flexDirection="column" gap={1}>
        <Text>
          <Text bold>Status:</Text> {task.status}
        </Text>
        <Text>
          <Text bold>Task:</Text> {task.description}
        </Text>
        {task.serverName && (
          <Text>
            <Text bold>Server:</Text> {task.serverName}
          </Text>
        )}
        {task.toolName && (
          <Text>
            <Text bold>Tool:</Text> {task.toolName}
          </Text>
        )}
        {task.lastEvent && <Text dimColor>Last event: {task.lastEvent}</Text>}
        {onKill && task.status === 'running' && (
          <Text dimColor>Press x to stop this monitor.</Text>
        )}
      </Box>
    </Dialog>
  )
}

import React from 'react'
import type { DeepImmutable } from 'src/types/utils.js'
import { Box, Text } from '../../ink.js'
import type { LocalWorkflowTaskState } from '../../tasks/LocalWorkflowTask/LocalWorkflowTask.js'
import { Byline } from '../design-system/Byline.js'
import { Dialog } from '../design-system/Dialog.js'
import { KeyboardShortcutHint } from '../design-system/KeyboardShortcutHint.js'

type Props = {
  workflow: DeepImmutable<LocalWorkflowTaskState>
  onDone?: (result?: string, options?: { display?: string }) => void
  onKill?: () => void
  onSkipAgent?: (agentId: string) => void
  onRetryAgent?: (agentId: string) => void
  onBack?: () => void
}

export function WorkflowDetailDialog({
  workflow,
  onDone,
  onKill,
  onSkipAgent,
  onRetryAgent,
  onBack,
}: Props): React.ReactNode {
  void onSkipAgent
  void onRetryAgent
  const onCancel = (): void => {
    if (onBack) {
      onBack()
      return
    }
    onDone?.('Workflow details dismissed', { display: 'system' })
  }
  const completed = workflow.agents.filter(agent => agent.status === 'completed').length
  const subtitle = `${workflow.workflowName} · ${completed}/${workflow.agentCount} agents done`

  return (
    <Dialog
      title="Workflow details"
      subtitle={subtitle}
      onCancel={onCancel}
      color="background"
      inputGuide={exitState =>
        exitState.pending ? (
          <Text>Press {exitState.keyName} again to exit</Text>
        ) : (
          <Byline>
            {onBack && <KeyboardShortcutHint shortcut="←" action="go back" />}
            <KeyboardShortcutHint shortcut="Esc" action="close" />
            {workflow.status === 'running' && onKill && (
              <KeyboardShortcutHint shortcut="x" action="stop" />
            )}
          </Byline>
        )
      }
    >
      <Box flexDirection="column" gap={1}>
        <Text>
          <Text bold>Status:</Text> {workflow.status}
        </Text>
        <Text>
          <Text bold>Task:</Text> {workflow.summary ?? workflow.description}
        </Text>
        {workflow.args && (
          <Text>
            <Text bold>Args:</Text> {workflow.args}
          </Text>
        )}
        {workflow.agents.length === 0 && (
          <Text dimColor>No agents started yet.</Text>
        )}
        {workflow.agents.map(agent => (
          <Box key={agent.id} flexDirection="column">
            <Text>
              {agent.index}. {agent.description}
              {agent.agentType ? ` (${agent.agentType})` : ''} — {agent.status}
            </Text>
            {agent.summary && <Text dimColor>{agent.summary.slice(0, 200)}</Text>}
            {agent.error && <Text color="error">{agent.error.slice(0, 300)}</Text>}
          </Box>
        ))}
        {workflow.error && (
          <Text color="error">Error: {workflow.error.slice(0, 500)}</Text>
        )}
        {workflow.result && (
          <Text dimColor>
            Result: {workflow.result.slice(0, 300)}
            {workflow.result.length > 300 ? '…' : ''}
          </Text>
        )}
        {workflow.status === 'running' && onKill && (
          <Text dimColor>Press x to stop this workflow.</Text>
        )}
      </Box>
    </Dialog>
  )
}

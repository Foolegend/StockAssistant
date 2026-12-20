import type { Command } from '../../commands.js'
import { listWorkflows } from './registry.js'

/**
 * Exposes each script in `.stock/workflows/` as a slash command. Invoking
 * `/<name> args` asks the model to run the workflow through the Workflow tool.
 */
export async function getWorkflowCommands(cwd: string): Promise<Command[]> {
  const workflows = await listWorkflows(cwd)
  return workflows.map(workflow => {
    const command: Command = {
      type: 'prompt',
      kind: 'workflow',
      name: workflow.name,
      description: workflow.description ?? `运行工作流 ${workflow.name}`,
      argumentHint: workflow.argumentHint,
      contentLength: 0,
      progressMessage: `running workflow ${workflow.name}`,
      source: 'projectSettings',
      userInvocable: true,
      async getPromptForCommand(args: string) {
        const text = `请调用 Workflow 工具运行工作流 "${workflow.name}"，把用户参数原样传入。

调用方式：
Workflow({ name: ${JSON.stringify(workflow.name)}, args: ${JSON.stringify(args ?? '')} })

工作流会在后台运行；完成后会收到任务通知。收到结果后向用户总结关键结论。`
        return [{ type: 'text' as const, text }]
      },
    }
    return command
  })
}

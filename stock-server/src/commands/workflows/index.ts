import type { Command, LocalCommandCall } from '../../types/command.js'
import { listWorkflows } from '../../tools/WorkflowTool/registry.js'
import { getCwd } from '../../utils/cwd.js'

const call: LocalCommandCall = async () => {
  const workflows = await listWorkflows(getCwd())
  if (workflows.length === 0) {
    return {
      type: 'text',
      value:
        '当前项目还没有工作流。在 .stock/workflows/ 下创建 <name>.js（默认导出 async function(ctx)），即可通过 Workflow 工具或 /<name> 运行。',
    }
  }
  const lines = ['可用工作流：']
  for (const workflow of workflows) {
    lines.push(
      `- /${workflow.name}${workflow.description ? `：${workflow.description}` : ''}`,
    )
  }
  lines.push(
    '',
    '工作流脚本位于 .stock/workflows/<name>.js，支持 ctx.agent() / ctx.parallel() / ctx.log() / ctx.args / ctx.argv。',
  )
  return { type: 'text', value: lines.join('\n') }
}

const workflowsCommand: Command = {
  type: 'local',
  name: 'workflows',
  description: '列出项目中的 workflow 脚本',
  supportsNonInteractive: true,
  load: () => Promise.resolve({ call }),
}

export default workflowsCommand

import { feature } from 'cc-feature'
import type { ToolResultBlockParam } from '@anthropic-ai/sdk/resources/index.mjs'
import { z } from 'zod/v4'
import { startWorkflowTask } from '../../tasks/LocalWorkflowTask/LocalWorkflowTask.js'
import { buildTool, type ToolDef } from '../../Tool.js'
import { getCwd } from '../../utils/cwd.js'
import { lazySchema } from '../../utils/lazySchema.js'
import { getTaskOutputPath } from '../../utils/task/diskOutput.js'
import { WORKFLOW_TOOL_NAME } from './constants.js'
import { listWorkflows, resolveWorkflowScript } from './registry.js'

const inputSchema = lazySchema(() =>
  z.strictObject({
    name: z
      .string()
      .describe(
        'Workflow 名称：.stock/workflows/<name>.js（或 .mjs/.cjs/.ts）的文件名或 meta.name，不含扩展名。',
      ),
    args: z
      .string()
      .optional()
      .describe('传给工作流脚本的参数字符串（ctx.args / ctx.argv）。'),
  }),
)
type InputSchema = ReturnType<typeof inputSchema>

const outputSchema = lazySchema(() =>
  z.object({
    task_id: z.string(),
    workflow_name: z.string(),
    status: z.literal('running'),
    output_file: z.string(),
  }),
)
type OutputSchema = ReturnType<typeof outputSchema>
export type Output = z.infer<typeof OutputSchema>

const WORKFLOW_PROMPT = `Run a multi-agent workflow script in the background.

Workflows live in \`.stock/workflows/<name>.js\` (or \`.mjs\`, \`.cjs\`, \`.ts\`). Each script is an ES module whose default export is an async function receiving a context object:

- \`ctx.args\`: the raw \`args\` string passed to the Workflow tool
- \`ctx.argv\`: \`ctx.args\` split into shell-like tokens
- \`ctx.workflowName\` / \`ctx.runId\`: workflow name and task id
- \`ctx.log(message)\`: append a line to the workflow log
- \`ctx.agent(options)\`: run a sub-agent and resolve with its final text (or structured object when \`schema\` is provided).
  \`options\`: \`{ prompt, description?, subagent_type?, model?, maxTurns?, schema?, allowedTools? }\`.
  \`subagent_type\` may be any configured agent (for example \`investment-analyst\`); it defaults to \`investment-analyst\` when available, otherwise \`general-purpose\`.
- \`ctx.parallel(tasks, concurrency?)\`: run an array of thunk functions concurrently (optional concurrency limit) and resolve with results in order.
- \`ctx.signal\`: AbortSignal aborted when the workflow is stopped.

Example script:

\`\`\`js
export const meta = { description: '并行分析某只股票的技术面和基本面' };

export default async function workflow(ctx) {
  const [technical, fundamental] = await ctx.parallel([
    () => ctx.agent({ prompt: \`分析 \${ctx.args} 的技术面\` }),
    () => ctx.agent({
      prompt: \`分析 \${ctx.args} 的基本面\`,
      subagent_type: 'investment-analyst',
    }),
  ]);
  return \`## 技术面\\n\${technical}\\n\\n## 基本面\\n\${fundamental}\`;
}
\`\`\`

The tool returns a task id immediately. The workflow keeps running in the background and sends a task notification with the final result when it finishes. Use TaskStop with the task id to stop it.`

export const WorkflowTool = buildTool({
  name: WORKFLOW_TOOL_NAME,
  searchHint: 'run a multi-agent workflow script',
  maxResultSizeChars: 100_000,
  shouldDefer: true,
  get inputSchema(): InputSchema {
    return inputSchema()
  },
  get outputSchema(): OutputSchema {
    return outputSchema()
  },
  isEnabled() {
    return feature('WORKFLOW_SCRIPTS')
  },
  isConcurrencySafe() {
    return true
  },
  isReadOnly() {
    return false
  },
  toAutoClassifierInput(input) {
    return [input.name, input.args].filter(Boolean).join(' ')
  },
  userFacingName() {
    return 'Workflow'
  },
  async description() {
    return 'Run a workflow script from .stock/workflows in the background.'
  },
  async prompt() {
    return WORKFLOW_PROMPT
  },
  renderToolUseMessage(input) {
    const name = input.name ?? ''
    return input.args ? `${name} ${input.args}` : name
  },
  async validateInput(input) {
    const name = typeof input.name === 'string' ? input.name.trim() : ''
    if (!name) {
      return { result: false, message: 'name 不能为空', errorCode: 1 }
    }
    try {
      await resolveWorkflowScript(getCwd(), name)
      return { result: true }
    } catch (error) {
      const available = await listWorkflows(getCwd())
      const suffix =
        available.length > 0
          ? ` 可用工作流：${available.map(item => item.name).join(', ')}`
          : ' 请在 .stock/workflows/ 下创建 <name>.js（默认导出 async function(ctx)）。'
      return {
        result: false,
        message: `${error instanceof Error ? error.message : String(error)}${suffix}`,
        errorCode: 2,
      }
    }
  },
  async call(input, toolUseContext, canUseTool) {
    const descriptor = await resolveWorkflowScript(getCwd(), input.name)
    const { taskId } = startWorkflowTask({
      workflowName: descriptor.name,
      scriptPath: descriptor.filePath,
      args: input.args ?? '',
      description: descriptor.description ?? `Workflow ${descriptor.name}`,
      toolUseContext,
      canUseTool,
    })
    return {
      data: {
        task_id: taskId,
        workflow_name: descriptor.name,
        status: 'running' as const,
        output_file: getTaskOutputPath(taskId),
      },
    }
  },
  mapToolResultToToolResultBlockParam(output, toolUseID) {
    const content = `Workflow "${output.workflow_name}" started in the background.
<task-id>${output.task_id}</task-id>
<output-file>${output.output_file}</output-file>
Each workflow run is shown in the background task panel. You will receive a task notification with the result when it finishes. Use TaskStop with task_id ${output.task_id} to stop it.`
    return {
      tool_use_id: toolUseID,
      type: 'tool_result',
      content,
    } as ToolResultBlockParam
  },
} satisfies ToolDef<InputSchema, Output>)

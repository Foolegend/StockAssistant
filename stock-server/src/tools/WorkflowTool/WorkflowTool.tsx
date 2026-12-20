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
        'Workflow 名称：.stock/workflows/<name>.md（推荐）、.yaml/.yml 或 .js/.ts 的文件名或 meta.name，不含扩展名。',
      ),
    args: z
      .string()
      .optional()
      .describe('传给工作流的参数字符串（模板变量 {{args}} 或 ctx.args）。'),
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

const WORKFLOW_PROMPT = `Run a multi-agent workflow in the background.

Workflows live in \`.stock/workflows/\`. The preferred, user-friendly format is Markdown with YAML frontmatter (\`.md\`) or pure YAML (\`.yaml\` / \`.yml\`). Advanced users can also write JS/TS modules (\`.js\` / \`.mjs\` / \`.cjs\` / \`.ts\`).

Declarative format (\`.md\` / YAML):
- Frontmatter metadata: \`name\`, \`description\`, \`argument-hint\`, \`agent\`, \`model\`, \`max-turns\`, \`allowed-tools\`.
- Single-agent workflow: the Markdown body is the prompt.
- Multi-step workflow: declare \`steps\`. Each step has an optional \`id\` (auto \`step1\`, \`step2\`...), a required \`prompt\`, and optional \`description\`, \`agent\`, \`model\`, \`max_turns\`, \`allowed_tools\`, \`schema\`. Use \`parallel: [ ... ]\` to run a group of steps concurrently.
- With \`steps\`, the Markdown body is the final output template (or set \`output\`).
- Template variables: \`{{args}}\`, \`{{argv}}\`, \`{{workflowName}}\`, \`{{runId}}\`, and \`{{<step-id>}}\` (also \`{{steps.<step-id>}}\`).

Example Markdown workflow:

\`\`\`md
---
name: stock-quick-report
description: 并行分析技术面和基本面
argument-hint: "<股票代码或名称>"
agent: investment-analyst
steps:
  - parallel:
      - id: technical
        description: 技术面分析
        prompt: "分析 {{args}} 的技术面与趋势"
      - id: fundamental
        description: 基本面分析
        prompt: "分析 {{args}} 的基本面与估值"
---
# {{args}} 快速简报

## 技术面
{{technical}}

## 基本面
{{fundamental}}
\`\`\`

JS/TS scripts are also supported: default-export an async function receiving a context with \`ctx.args\`, \`ctx.argv\`, \`ctx.agent()\`, \`ctx.parallel()\`, \`ctx.log()\`, and \`ctx.signal\`.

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
    return 'Run a declarative (.md/.yaml) or script (.js) workflow from .stock/workflows in the background.'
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
          : ' 请在 .stock/workflows/ 下创建 <name>.md（YAML frontmatter + Markdown，推荐）或 <name>.js。'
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

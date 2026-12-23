# 🧭 工作流（Workflows）

推荐用 Markdown + YAML frontmatter（`.stock/workflows/<name>.md`）定义工作流，不需要写代码；也支持纯 YAML（`.yaml` / `.yml`）和高级 JS/TS 脚本（`.js` / `.mjs` / `.cjs` / `.ts`）。

## Markdown 写法（推荐）

最简单的单 Agent 工作流：frontmatter 写元信息，正文就是提示词。

```md
---
name: daily-market-check
description: 每日市场异动检查
argument-hint: "<指数或板块>"
agent: investment-analyst
---
针对 {{args}} 检查今日异动，给出关注要点与主要风险。
```

多步骤/并行工作流用 `steps`，Markdown 正文作为最终输出模板：

```md
---
name: stock-quick-report
description: 并行生成单只股票的技术面与基本面快速简报
argument-hint: "<股票代码或名称>"
agent: investment-analyst
steps:
  - parallel:
      - id: technical
        description: 技术面分析
        prompt: "针对 {{args}} 做技术面与趋势分析"
      - id: fundamental
        description: 基本面分析
        prompt: "针对 {{args}} 做基本面与估值分析"
---
# {{args}} 快速简报

## 技术面
{{technical}}

## 基本面
{{fundamental}}
```

字段说明：

- frontmatter：`name`、`description`、`argument-hint`、`agent`、`model`、`max-turns`、`allowed-tools`
- step：`id`（可省略，自动 `step1`/`step2`…）、`prompt`（必填）、`description`、`agent`、`model`、`max_turns`、`allowed_tools`、`schema`
- `parallel: [ ... ]` 并发执行一组步骤；按顺序写多个 step 则依次执行
- 模板变量：`{{args}}`、`{{argv}}`、`{{workflowName}}`、`{{runId}}`，以及任意 step 的 `id`（也可写 `{{steps.id}}`）
- 纯 YAML 文件直接写上述字段（没有 Markdown 正文）；`schema` 可用于让某个 step 返回结构化结果

## JS/TS 脚本（高级）

脚本默认导出 async 函数，接收上下文对象：

```js
export const meta = { description: '并行分析一只股票' };

export default async function workflow(ctx) {
  ctx.log(`分析 ${ctx.args}`);
  const [technical, fundamental] = await ctx.parallel([
    () => ctx.agent({ prompt: `分析 ${ctx.args} 的技术面` }),
    () => ctx.agent({
      prompt: `分析 ${ctx.args} 的基本面`,
      subagent_type: 'investment-analyst',
    }),
  ]);
  return `## 技术面\n${technical}\n\n## 基本面\n${fundamental}`;
}
```

上下文 API：`ctx.args` / `ctx.argv`、`ctx.agent(options)`（支持 `prompt`、`description`、`agentType`/`subagent_type`、`model`、`maxTurns`、`schema`、`allowedTools`）、`ctx.parallel(tasks, concurrency?)`、`ctx.log(message)`、`ctx.signal`。

每个工作流会自动注册为 `local_workflow` 后台任务，可在「后台任务」面板查看各 Agent 状态、跳过/重试/停止；也可以直接在对话中调用 `Workflow({ name, args })`，或用 `/workflows` 查看列表、`/<name> 参数` 通过斜杠命令触发。仓库内置示例：`.stock/workflows/stock-quick-report.md`。

/**
 * Declarative workflow definitions.
 *
 * Markdown workflows (`.stock/workflows/<name>.md`) use YAML frontmatter for
 * metadata and steps; the Markdown body is the single-step prompt (when no
 * `steps` are declared) or the final output template (when `steps` exist).
 * Pure YAML files (`.yaml` / `.yml`) carry the same schema directly.
 *
 * Template variables use `{{name}}`: `args`, `argv`, `workflowName`, `runId`,
 * or any step id (also available under `steps.<id>`).
 */

import { parse as parseYaml } from 'yaml'
import type { WorkflowContext } from '../../tasks/LocalWorkflowTask/LocalWorkflowTask.js'

export interface DeclarativeStepSpec {
  id?: string
  prompt?: string
  description?: string
  agent?: string
  model?: string
  maxTurns?: number
  allowedTools?: string[]
  schema?: Record<string, unknown>
  parallel?: DeclarativeStepSpec[]
}

export interface DeclarativeWorkflowSpec {
  name?: string
  description?: string
  argumentHint?: string
  agent?: string
  model?: string
  maxTurns?: number
  allowedTools?: string[]
  prompt?: string
  steps?: DeclarativeStepSpec[]
  output?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function splitFrontmatter(raw: string): { header: string; body: string } | null {
  const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return null
  let end = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trim() === '---') {
      end = index
      break
    }
  }
  if (end < 0) return null
  return {
    header: lines.slice(1, end).join('\n'),
    body: lines.slice(end + 1).join('\n'),
  }
}

function parseRawConfig(
  raw: string,
  isMarkdown: boolean,
): { config: Record<string, unknown>; body: string } {
  if (isMarkdown) {
    const split = splitFrontmatter(raw)
    if (!split) return { config: {}, body: raw }
    if (!split.header.trim()) return { config: {}, body: split.body }
    let parsed: unknown
    try {
      parsed = parseYaml(split.header)
    } catch (error) {
      throw new Error(
        `工作流 YAML frontmatter 解析失败：${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    return {
      config: isRecord(parsed) ? parsed : {},
      body: split.body,
    }
  }
  let parsed: unknown
  try {
    parsed = parseYaml(raw)
  } catch (error) {
    throw new Error(
      `工作流 YAML 解析失败：${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }
  return { config: isRecord(parsed) ? parsed : {}, body: '' }
}

function pick(config: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (config[key] !== undefined && config[key] !== null) return config[key]
  }
  return undefined
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string' && value.trim()) return value.trim()
  if (typeof value === 'number') return String(value)
  return undefined
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function asStringArray(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    const list = value
      .map(item => (typeof item === 'string' ? item.trim() : ''))
      .filter(Boolean)
    return list.length ? list : undefined
  }
  if (typeof value === 'string' && value.trim()) {
    const list = value
      .split(',')
      .map(item => item.trim())
      .filter(Boolean)
    return list.length ? list : undefined
  }
  return undefined
}

function asSchema(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined
}

export interface DeclarativeMeta {
  name?: string
  description?: string
  argumentHint?: string
  agent?: string
}

/** Lightweight metadata reader used when listing workflows. */
export function readDeclarativeMeta(
  raw: string,
  isMarkdown: boolean,
): DeclarativeMeta {
  try {
    const { config } = parseRawConfig(raw, isMarkdown)
    const nested = isRecord(config.meta) ? config.meta : {}
    const merged = { ...config, ...nested }
    return {
      name: asString(merged.name),
      description: asString(merged.description),
      argumentHint: asString(
        pick(merged, 'argumentHint', 'argument-hint', 'argument_hint'),
      ),
      agent: asString(pick(merged, 'agent', 'agentType', 'subagent_type')),
    }
  } catch {
    return {}
  }
}

interface NormalizedStep {
  id?: string
  prompt?: string
  description?: string
  agent?: string
  model?: string
  maxTurns?: number
  allowedTools?: string[]
  schema?: Record<string, unknown>
  parallel?: NormalizedStep[]
}

interface CompiledWorkflow {
  meta: DeclarativeMeta
  agent?: string
  model?: string
  maxTurns?: number
  allowedTools?: string[]
  singlePrompt?: string
  steps: NormalizedStep[]
  outputTemplate?: string
}

function parseStep(
  raw: unknown,
  defaults: {
    agent?: string
    model?: string
    maxTurns?: number
    allowedTools?: string[]
  },
  allocateId: () => string,
  usedIds: Set<string>,
): NormalizedStep {
  if (typeof raw === 'string') {
    return {
      id: allocateId(),
      prompt: raw,
      ...defaults,
    }
  }
  if (!isRecord(raw)) {
    throw new Error('工作流步骤必须是字符串或对象')
  }

  const rawParallel = raw.parallel
  if (rawParallel !== undefined) {
    if (!Array.isArray(rawParallel) || rawParallel.length === 0) {
      throw new Error('parallel 必须是非空数组')
    }
    return {
      description: asString(raw.description),
      parallel: rawParallel.map(child =>
        parseStep(child, defaults, allocateId, usedIds),
      ),
    }
  }

  let id = asString(raw.id)
  if (id) {
    if (usedIds.has(id)) {
      throw new Error(`工作流步骤 id 重复："${id}"`)
    }
    usedIds.add(id)
  } else {
    id = allocateId()
  }

  const prompt = asString(pick(raw, 'prompt', 'input', 'task'))
  if (!prompt) {
    throw new Error(`工作流步骤 "${id}" 缺少 prompt`)
  }

  const schema = asSchema(pick(raw, 'schema', 'outputSchema', 'output_schema'))

  return {
    id,
    prompt,
    description: asString(raw.description),
    agent: asString(pick(raw, 'agent', 'agentType', 'agent_type', 'subagent_type', 'subagentType')) ?? defaults.agent,
    model: asString(raw.model) ?? defaults.model,
    maxTurns: asNumber(pick(raw, 'maxTurns', 'max_turns')) ?? defaults.maxTurns,
    allowedTools:
      asStringArray(pick(raw, 'allowedTools', 'allowed_tools')) ??
      defaults.allowedTools,
    schema,
  }
}

/** Parses and validates a declarative workflow definition. */
export function parseDeclarativeWorkflow(
  raw: string,
  isMarkdown: boolean,
): CompiledWorkflow {
  const { config, body } = parseRawConfig(raw, isMarkdown)
  const nested = isRecord(config.meta) ? config.meta : {}
  const merged = { ...config, ...nested }

  const meta: DeclarativeMeta = {
    name: asString(merged.name),
    description: asString(merged.description),
    argumentHint: asString(
      pick(merged, 'argumentHint', 'argument-hint', 'argument_hint'),
    ),
    agent: asString(pick(merged, 'agent', 'agentType', 'subagent_type')),
  }

  const defaultAgent =
    asString(pick(merged, 'agent', 'agentType', 'agent_type', 'subagent_type')) ??
    meta.agent
  const defaultModel = asString(merged.model)
  const defaultMaxTurns = asNumber(pick(merged, 'maxTurns', 'max_turns'))
  const defaultAllowedTools = asStringArray(
    pick(merged, 'allowedTools', 'allowed_tools'),
  )
  const defaults = {
    agent: defaultAgent,
    model: defaultModel,
    maxTurns: defaultMaxTurns,
    allowedTools: defaultAllowedTools,
  }

  const rawSteps = pick(merged, 'steps', 'tasks')
  const trimmedBody = body.trim()

  if (rawSteps !== undefined) {
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
      throw new Error('steps 必须是非空数组')
    }
    let sequence = 1
    const usedIds = new Set<string>()
    const allocateId = (): string => {
      let candidate = `step${sequence++}`
      while (usedIds.has(candidate)) candidate = `step${sequence++}`
      usedIds.add(candidate)
      return candidate
    }
    const steps = rawSteps.map(step =>
      parseStep(step, defaults, allocateId, usedIds),
    )
    const output = asString(merged.output)
    const outputTemplate =
      output ??
      (isMarkdown && trimmedBody ? body : undefined)
    return {
      meta,
      agent: defaultAgent,
      model: defaultModel,
      maxTurns: defaultMaxTurns,
      allowedTools: defaultAllowedTools,
      steps,
      outputTemplate,
    }
  }

  const singlePrompt =
    asString(pick(merged, 'prompt', 'input', 'task')) ??
    (trimmedBody ? body : undefined)
  if (!singlePrompt) {
    throw new Error(
      '工作流没有定义内容：请提供 Markdown 正文/prompt，或定义 steps 数组',
    )
  }
  return {
    meta,
    agent: defaultAgent,
    model: defaultModel,
    maxTurns: defaultMaxTurns,
    allowedTools: defaultAllowedTools,
    singlePrompt,
    steps: [],
    outputTemplate: asString(merged.output),
  }
}

function stringifyValue(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function lookupVariable(
  path: string,
  vars: Record<string, unknown>,
): { found: boolean; value: unknown } {
  const clean = path.startsWith('steps.') ? path.slice('steps.'.length) : path
  const parts = clean.split('.').filter(Boolean)
  let current: unknown = vars
  for (const part of parts) {
    if (isRecord(current) && part in current) {
      current = current[part]
    } else {
      return { found: false, value: undefined }
    }
  }
  return { found: true, value: current }
}

function interpolate(
  template: string,
  vars: Record<string, unknown>,
): string {
  return template.replace(
    /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g,
    (_match, rawPath: string) => {
      const lookup = lookupVariable(rawPath, vars)
      if (!lookup.found) {
        throw new Error(`工作流模板引用了未知变量 {{${rawPath}}}`)
      }
      return stringifyValue(lookup.value)
    },
  )
}

/**
 * Compiles a declarative workflow into a function compatible with the
 * workflow runtime context.
 */
export function createDeclarativeWorkflowRunner(
  raw: string,
  isMarkdown: boolean,
): (ctx: WorkflowContext) => Promise<string> {
  const compiled = parseDeclarativeWorkflow(raw, isMarkdown)

  return async (ctx: WorkflowContext): Promise<string> => {
    const baseVars = (): Record<string, unknown> => ({
      args: ctx.args,
      argv: ctx.argv.join(' '),
      workflowName: ctx.workflowName,
      runId: ctx.runId,
    })
    const results: Record<string, unknown> = {}
    const vars = (): Record<string, unknown> => ({
      ...baseVars(),
      ...results,
      steps: results,
    })

    const runStep = async (step: NormalizedStep): Promise<unknown> => {
      const id = step.id
      if (!id) {
        throw new Error('内部错误：工作流步骤缺少 id')
      }
      const prompt = interpolate(step.prompt ?? '', vars())
      ctx.log(
        `${step.description ? `${step.description} (${id})` : id} 开始`,
      )
      const result = await ctx.agent({
        prompt,
        description: step.description ?? id,
        agentType: step.agent ?? compiled.agent,
        model: step.model ?? compiled.model,
        maxTurns: step.maxTurns ?? compiled.maxTurns,
        allowedTools: step.allowedTools ?? compiled.allowedTools,
        schema: step.schema,
      })
      results[id] = result
      return result
    }

    const execute = async (step: NormalizedStep): Promise<unknown> => {
      if (step.parallel) {
        const values = await ctx.parallel(
          step.parallel.map(child => () => execute(child)),
        )
        return values[values.length - 1]
      }
      return runStep(step)
    }

    if (compiled.singlePrompt) {
      const prompt = interpolate(compiled.singlePrompt, vars())
      ctx.log(`${compiled.meta.name ?? ctx.workflowName} 开始`)
      const result = await ctx.agent({
        prompt,
        description: compiled.meta.description ?? ctx.workflowName,
        agentType: compiled.agent,
        model: compiled.model,
        maxTurns: compiled.maxTurns,
        allowedTools: compiled.allowedTools,
      })
      results.result = result
      if (compiled.outputTemplate) {
        return interpolate(compiled.outputTemplate, {
          ...vars(),
          result,
        })
      }
      return stringifyValue(result)
    }

    let lastResult: unknown = ''
    for (const step of compiled.steps) {
      const value = await execute(step)
      if (value !== undefined) lastResult = value
    }
    if (compiled.outputTemplate) {
      return interpolate(compiled.outputTemplate, vars())
    }
    return stringifyValue(lastResult)
  }
}

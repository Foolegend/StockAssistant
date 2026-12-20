import { readdir, readFile } from 'node:fs/promises'
import { basename, extname, join, resolve } from 'node:path'
import { getOriginalCwd } from '../../bootstrap/state.js'
import { getCwd } from '../../utils/cwd.js'

const WORKFLOW_EXTENSIONS = new Set(['.js', '.mjs', '.cjs', '.ts'])

export interface WorkflowMeta {
  name?: string
  description?: string
  argumentHint?: string
}

export interface WorkflowDescriptor {
  name: string
  fileName: string
  filePath: string
  description?: string
  argumentHint?: string
  meta: WorkflowMeta
}

function parseMetaBlock(text: string): WorkflowMeta {
  const namedMeta = /export\s+const\s+meta\s*=\s*\{([\s\S]*?)\n\}/.exec(text)
  const defaultMeta = /export\s+default\s*\{([\s\S]*?)\n\}/.exec(text)
  const block = namedMeta?.[1] ?? defaultMeta?.[1]
  if (!block) return {}

  const readString = (...fields: string[]): string | undefined => {
    for (const field of fields) {
      const match = new RegExp(
        `(?:^|[,{\\s])['"]?${field}['"]?\\s*:\\s*(['"\`])([^'"\`\\n]*)\\1`,
      ).exec(block)
      if (match?.[2]?.trim()) return match[2].trim()
    }
    return undefined
  }

  return {
    name: readString('name'),
    description: readString('description'),
    argumentHint: readString('argumentHint', 'argument-hint'),
  }
}

async function readWorkflowMeta(filePath: string): Promise<WorkflowMeta> {
  try {
    return parseMetaBlock(await readFile(filePath, 'utf8'))
  } catch {
    return {}
  }
}

/** Directories that may contain `.stock/workflows`. */
export function workflowSearchDirs(cwd?: string): string[] {
  const roots = new Set<string>()
  if (cwd) roots.add(resolve(cwd))
  try {
    roots.add(resolve(getCwd()))
  } catch {
    // cwd unavailable outside a session.
  }
  try {
    roots.add(resolve(getOriginalCwd()))
  } catch {
    // original cwd unavailable in bare mode.
  }

  const dirs: string[] = []
  for (const root of roots) {
    dirs.push(join(root, '.stock', 'workflows'))
    dirs.push(join(root, 'stock-server', '.stock', 'workflows'))
    if (basename(root) === 'stock-server') {
      dirs.push(join(root, '..', '.stock', 'workflows'))
    }
  }
  return [...new Set(dirs)]
}

export async function listWorkflows(
  cwd?: string,
): Promise<WorkflowDescriptor[]> {
  const found = new Map<string, WorkflowDescriptor>()
  for (const dir of workflowSearchDirs(cwd)) {
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const ext = extname(entry.name).toLowerCase()
      if (!WORKFLOW_EXTENSIONS.has(ext)) continue
      const filePath = join(dir, entry.name)
      const stem = basename(entry.name, ext)
      const meta = await readWorkflowMeta(filePath)
      const name = (meta.name || stem).replace(/\s+/g, '-')
      if (!name || found.has(name)) continue
      found.set(name, {
        name,
        fileName: entry.name,
        filePath,
        description: meta.description,
        argumentHint: meta.argumentHint,
        meta,
      })
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name))
}

export async function resolveWorkflowScript(
  cwd: string | undefined,
  rawName: string,
): Promise<WorkflowDescriptor> {
  const name = rawName.trim()
  if (!name) throw new Error('Workflow name is required')
  if (!/^[a-zA-Z0-9_.:-]+$/.test(name)) {
    throw new Error(
      `Invalid workflow name "${rawName}". Use letters, digits, "-", "_", ":", or "."`,
    )
  }
  const workflows = await listWorkflows(cwd)
  const wanted = name.toLowerCase()
  const found = workflows.find(
    workflow =>
      workflow.name.toLowerCase() === wanted ||
      workflow.fileName.toLowerCase() === wanted ||
      basename(workflow.fileName, extname(workflow.fileName)).toLowerCase() ===
        wanted,
  )
  if (!found) {
    const available = workflows.map(workflow => workflow.name)
    throw new Error(
      `Workflow "${rawName}" not found in .stock/workflows.` +
        (available.length
          ? ` Available workflows: ${available.join(', ')}`
          : ' No workflow scripts found; create .stock/workflows/<name>.js.'),
    )
  }
  return found
}

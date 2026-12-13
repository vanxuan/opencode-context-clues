import type { ProtectionRules, RequestMessage, ToolCallInfo, ToolCallPart } from "./types.js"

const GLOB_CHARS = /[*?]/

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function contentParts(content: unknown): unknown[] {
  return Array.isArray(content) ? content : []
}

function isToolCallPart(value: unknown): value is ToolCallPart {
  if (!isRecord(value) || value.type !== "tool-call") return false
  return typeof value.id === "string" && typeof value.name === "string"
}

function normalizePath(value: string): string {
  let result = value.replaceAll("\\", "/")
  while (result.startsWith("./")) result = result.slice(2)
  return result
}

function escapeRegexChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch
}

/**
 * Match a path against a glob with `*` (one segment), `**` (any depth), and `?`.
 * Matching is case-sensitive and ignores Windows separators.
 */
export function matchesGlob(candidate: string, pattern: string): boolean {
  if (!candidate || !pattern) return false

  const input = normalizePath(candidate)
  const glob = normalizePath(pattern)
  let regex = "^"

  for (let index = 0; index < glob.length; index += 1) {
    const ch = glob[index]!

    if (ch === "*") {
      if (glob[index + 1] === "*") {
        if (glob[index + 2] === "/") {
          regex += "(?:.*/)?"
          index += 2
        } else {
          regex += ".*"
          index += 1
        }
      } else {
        regex += "[^/]*"
      }
      continue
    }

    if (ch === "?") {
      regex += "[^/]"
      continue
    }

    regex += escapeRegexChar(ch)
  }

  regex += "$"

  try {
    return new RegExp(regex).test(input)
  } catch {
    return false
  }
}

function isRelativePattern(pattern: string): boolean {
  return !pattern.startsWith("/") && !pattern.startsWith("~") && !/^[A-Za-z]:/.test(pattern)
}

/**
 * Match a path, also trying every segment suffix so a relative pattern such as
 * `src/**` protects absolute call paths like `C:/repo/src/file.ts`.
 */
export function matchesPath(candidate: string, pattern: string): boolean {
  const input = normalizePath(candidate)
  const glob = normalizePath(pattern)
  if (matchesGlob(input, glob)) return true
  if (!isRelativePattern(glob)) return false

  const segments = input.split("/")
  for (let index = 1; index < segments.length; index += 1) {
    if (matchesGlob(segments.slice(index).join("/"), glob)) return true
  }

  return false
}

/** Match an exact tool name, an optional `namespace.name`, or a glob pattern. */
export function matchesToolName(
  tool: string,
  patterns: readonly string[],
  namespace?: string,
): boolean {
  if (!tool || patterns.length === 0) return false
  const names = namespace ? [tool, `${namespace}.${tool}`] : [tool]

  return names.some((name) =>
    patterns.some((pattern) => {
      if (!pattern) return false
      if (pattern === name) return true
      return GLOB_CHARS.test(pattern) && matchesGlob(name, pattern)
    }),
  )
}

/** File paths a tool call references, as far as the request shape exposes them. */
export function getFilePaths(tool: string, input: unknown): string[] {
  if (!isRecord(input)) return []

  const paths = new Set<string>()
  const add = (value: unknown): void => {
    if (typeof value === "string" && value.trim().length > 0) paths.add(value.trim())
  }

  add(input.path)
  add(input.filePath)

  if (Array.isArray(input.edits)) {
    for (const edit of input.edits) {
      if (isRecord(edit)) add(edit.filePath)
    }
  }

  // `patch`/`apply_patch` carries the touched paths inside the patch body.
  if (typeof input.patchText === "string") {
    const patchPath = /\*\*\* (?:Add|Delete|Update) File:\s*([^\r\n]+)/g
    let match: RegExpExecArray | null
    while ((match = patchPath.exec(input.patchText)) !== null) add(match[1])
  }

  return [...paths]
}

/** True when a call is excluded from deduplication and truncation. */
export function isToolCallProtected(
  tool: string,
  input: unknown,
  rules: ProtectionRules | undefined,
  namespace?: string,
): boolean {
  if (!rules) return false
  if (matchesToolName(tool, rules.tools, namespace)) return true
  if (rules.files.length === 0) return false

  return getFilePaths(tool, input).some((path) =>
    rules.files.some((pattern) => matchesPath(path, pattern)),
  )
}

/** Map every `tool-call` part in the request by its call id. */
export function indexToolCalls(messages: readonly RequestMessage[]): Map<string, ToolCallInfo> {
  const calls = new Map<string, ToolCallInfo>()

  for (const message of messages) {
    for (const part of contentParts(message.content)) {
      if (!isToolCallPart(part) || calls.has(part.id)) continue
      calls.set(part.id, {
        id: part.id,
        name: part.name,
        input: part.input,
        ...(part.namespace ? { namespace: part.namespace } : {}),
      })
    }
  }

  return calls
}

/**
 * Deterministic JSON for tool arguments: object keys are sorted and
 * `undefined` members are dropped, so argument order cannot defeat dedup.
 */
export function stableSignature(value: unknown): string {
  const seen = new WeakSet<object>()

  const walk = (current: unknown, depth: number): unknown => {
    if (depth > 20) return "[depth]"
    if (current === null || typeof current !== "object") return current
    if (seen.has(current)) return "[circular]"

    seen.add(current)
    if (Array.isArray(current)) return current.map((item) => walk(item, depth + 1))

    const result: Record<string, unknown> = {}
    for (const key of Object.keys(current as Record<string, unknown>).sort()) {
      const item = (current as Record<string, unknown>)[key]
      if (item === undefined) continue
      result[key] = walk(item, depth + 1)
    }
    return result
  }

  return JSON.stringify(walk(value, 0)) ?? "null"
}

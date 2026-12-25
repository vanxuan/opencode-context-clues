import { getFilePaths, indexToolCalls } from "./protect.js"
import type { RequestMessage, ToolCallInfo } from "./types.js"

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function partsOf(content: unknown): unknown[] {
  return Array.isArray(content) ? content : []
}

function normalizePath(value: string): string {
  let result = value.trim().replaceAll("\\", "/")
  while (result.startsWith("./")) result = result.slice(2)
  return result
}

function toolLeaf(name: string): string {
  return name.toLowerCase().split(/[./:]/).pop() ?? name.toLowerCase()
}

function isReadTool(name: string): boolean {
  const leaf = toolLeaf(name)
  return leaf === "read" || leaf === "read_many"
}

function isMutatingTool(name: string): boolean {
  const leaf = toolLeaf(name)
  return (
    leaf === "edit" ||
    leaf === "write" ||
    leaf === "create" ||
    leaf === "delete" ||
    leaf === "patch" ||
    leaf === "apply_patch" ||
    leaf === "multi_edit" ||
    leaf === "replace" ||
    leaf === "str_replace"
  )
}

/** Metadata budget passes for each old tool-result eviction candidate. */
export interface UtilityCandidate {
  readonly id: string
  readonly index: number
  readonly partIndex: number
  readonly name: string
  readonly paths: readonly string[]
  readonly tokens: number
  readonly text: string
}

export interface UtilityAnalysis {
  /** Higher means more useful; lower-scored candidates are evicted first. */
  readonly scores: ReadonlyMap<string, number>
  /** Older near-duplicate id -> newer representative id. */
  readonly nearDuplicateOf: ReadonlyMap<string, string>
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "from", "that", "this", "into", "your", "you", "are", "was",
  "were", "have", "has", "not", "but", "can", "will", "all", "any", "then", "than", "when",
  "what", "where", "which", "how", "please", "continue", "still", "just", "now", "use",
])

const RECENT_EDIT_WINDOW = 12

function collectActivePaths(
  messages: readonly RequestMessage[],
  protectedFrom: number,
): Set<string> {
  const paths = new Set<string>()
  const start = Math.min(protectedFrom, Math.max(0, messages.length - RECENT_EDIT_WINDOW))
  for (let index = start; index < messages.length; index += 1) {
    const message = messages[index]
    if (!message) continue
    const protectedTail = index >= protectedFrom
    for (const part of partsOf(message.content)) {
      if (!isRecord(part) || part.type !== "tool-call") continue
      const name = typeof part.name === "string" ? part.name : ""
      if (!protectedTail && !isMutatingTool(name)) continue
      for (const path of getFilePaths(name, part.input)) paths.add(normalizePath(path))
    }
  }
  return paths
}

function collectPathFrequency(messages: readonly RequestMessage[]): Map<string, number> {
  const frequency = new Map<string, number>()
  for (const message of messages) {
    for (const part of partsOf(message.content)) {
      if (!isRecord(part) || part.type !== "tool-call") continue
      const name = typeof part.name === "string" ? part.name : ""
      for (const path of getFilePaths(name, part.input)) {
        const normalized = normalizePath(path)
        frequency.set(normalized, (frequency.get(normalized) ?? 0) + 1)
      }
    }
  }
  return frequency
}

function collectLatestReadIndex(messages: readonly RequestMessage[]): Map<string, number> {
  const latest = new Map<string, number>()
  messages.forEach((message, index) => {
    for (const part of partsOf(message.content)) {
      if (!isRecord(part) || part.type !== "tool-call") continue
      const name = typeof part.name === "string" ? part.name : ""
      if (!isReadTool(name)) continue
      for (const path of getFilePaths(name, part.input)) latest.set(normalizePath(path), index)
    }
  })
  return latest
}

function collectTaskTerms(messages: readonly RequestMessage[]): Set<string> {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || message.role !== "user") continue
    const chunks: string[] = []
    for (const part of partsOf(message.content)) {
      if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
        chunks.push(part.text)
      }
    }
    const text = chunks.join(" ").trim()
    if (!text || text.startsWith("<background-result") || text.startsWith("Instructions from:")) continue
    const terms = new Set<string>()
    for (const word of text.toLowerCase().match(/[a-z0-9_]{3,}/g) ?? []) {
      if (STOPWORDS.has(word)) continue
      terms.add(word)
      if (terms.size >= 48) break
    }
    if (terms.size > 0) return terms
  }
  return new Set()
}

function hash32(text: string): number {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

const SKETCH_SIZE = 32
const SHINGLE_WORDS = 4
const SAMPLE_CHARS = 200_000
const MAX_SHINGLES = 20_000

/**
 * Bottom-k MinHash sketch over word shingles. Small, deterministic, and good
 * enough to collapse near-duplicate tool output (same body with a changed
 * timestamp/header/footer) without comparing full strings pairwise.
 */
export function shingleSketch(text: string): number[] {
  const words = text.slice(0, SAMPLE_CHARS).toLowerCase().match(/[a-z0-9_]+/g) ?? []
  if (words.length === 0) return []
  const hashes = new Set<number>()
  if (words.length < SHINGLE_WORDS) {
    hashes.add(hash32(words.join(" ")))
  } else {
    const limit = Math.min(words.length - SHINGLE_WORDS + 1, MAX_SHINGLES)
    for (let index = 0; index < limit; index += 1) {
      hashes.add(hash32(words.slice(index, index + SHINGLE_WORDS).join(" ")))
    }
  }
  return [...hashes].sort((a, b) => a - b).slice(0, SKETCH_SIZE)
}

/** Estimated Jaccard similarity from two bottom-k sketches. */
export function sketchSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || b.length === 0) return 0
  let left = 0
  let right = 0
  let intersection = 0
  while (left < a.length && right < b.length) {
    const av = a[left]!
    const bv = b[right]!
    if (av === bv) {
      intersection += 1
      left += 1
      right += 1
    } else if (av < bv) {
      left += 1
    } else {
      right += 1
    }
  }
  return intersection / Math.max(1, Math.min(a.length, b.length))
}

const NEAR_DUPLICATE_SIMILARITY = 0.75
const NEAR_DUPLICATE_MIN_TOKENS = 32

export function analyzeUtility(input: {
  readonly messages: readonly RequestMessage[]
  readonly protectedFrom: number
  readonly candidates: readonly UtilityCandidate[]
}): UtilityAnalysis {
  const activePaths = collectActivePaths(input.messages, input.protectedFrom)
  const pathFrequency = collectPathFrequency(input.messages)
  const latestRead = collectLatestReadIndex(input.messages)
  const taskTerms = collectTaskTerms(input.messages)

  let maxFrequency = 0
  for (const candidate of input.candidates) {
    for (const path of candidate.paths) {
      const count = pathFrequency.get(normalizePath(path)) ?? 0
      if (count > maxFrequency) maxFrequency = count
    }
  }

  const sketches = new Map<string, number[]>()
  const sketchFor = (candidate: UtilityCandidate): number[] => {
    const cached = sketches.get(candidate.id)
    if (cached) return cached
    const sketch = shingleSketch(candidate.text)
    sketches.set(candidate.id, sketch)
    return sketch
  }

  const nearDuplicateOf = new Map<string, string>()
  const newestFirst = [...input.candidates].sort((a, b) =>
    b.index - a.index || b.partIndex - a.partIndex
  )
  const representatives: UtilityCandidate[] = []
  for (const candidate of newestFirst) {
    if (candidate.tokens < NEAR_DUPLICATE_MIN_TOKENS) continue
    const sketch = sketchFor(candidate)
    if (sketch.length === 0) continue
    const match = representatives.find((rep) => {
      if (candidate.tokens > rep.tokens * 1.67 || rep.tokens > candidate.tokens * 1.67) return false
      return sketchSimilarity(sketch, sketchFor(rep)) >= NEAR_DUPLICATE_SIMILARITY
    })
    if (match) {
      nearDuplicateOf.set(candidate.id, match.id)
    } else {
      representatives.push(candidate)
    }
  }

  const scores = new Map<string, number>()
  const maxIndex = Math.max(1, input.protectedFrom - 1)
  for (const candidate of input.candidates) {
    const recency = Math.min(1, candidate.index / maxIndex)
    let frequency = 0
    for (const path of candidate.paths) {
      const count = pathFrequency.get(normalizePath(path)) ?? 0
      if (maxFrequency > 0 && count > 0) {
        frequency = Math.max(frequency, Math.log1p(count) / Math.log1p(maxFrequency))
      }
    }
    const pinned = candidate.paths.some((path) => activePaths.has(normalizePath(path))) ? 1 : 0
    const superseded = candidate.paths.some((path) =>
      isReadTool(candidate.name) &&
      (latestRead.get(normalizePath(path)) ?? -1) > candidate.index
    )
      ? 1
      : 0
    const duplicate = nearDuplicateOf.has(candidate.id) ? 1 : 0
    const searchText = `${candidate.paths.join(" ")} ${candidate.text.slice(0, 512)}`.toLowerCase()
    let matchedTerms = 0
    for (const term of taskTerms) {
      if (searchText.includes(term)) matchedTerms += 1
    }
    const relevance = taskTerms.size > 0 ? Math.min(1, matchedTerms / 3) : 0

    const score =
      0.25 * recency +
      0.25 * frequency +
      0.45 * pinned +
      0.15 * relevance -
      0.6 * superseded -
      0.6 * duplicate
    scores.set(candidate.id, score)
  }

  return { scores, nearDuplicateOf }
}

/** Evict lowest-utility candidates first; ties keep the oldest-first order. */
export function rankByUtility<T extends UtilityCandidate>(
  candidates: readonly T[],
  analysis: UtilityAnalysis,
): T[] {
  return [...candidates].sort((a, b) => {
    const scoreA = analysis.scores.get(a.id) ?? 0
    const scoreB = analysis.scores.get(b.id) ?? 0
    if (scoreA !== scoreB) return scoreA - scoreB
    return a.index - b.index || a.partIndex - b.partIndex
  })
}

export function collectUtilityMetadata(
  messages: readonly RequestMessage[],
  toolCalls: ReadonlyMap<string, ToolCallInfo> | undefined,
): Map<string, { readonly index: number; readonly partIndex: number; readonly paths: readonly string[] }> {
  const calls = toolCalls ?? indexToolCalls(messages)
  const metadata = new Map<string, { index: number; partIndex: number; paths: readonly string[] }>()
  messages.forEach((message, index) => {
    let partIndex = 0
    for (const part of partsOf(message.content)) {
      if (!isRecord(part)) continue
      if (part.type === "tool-result" && typeof part.id === "string") {
        const call = calls.get(part.id)
        const name = call?.name ?? (typeof part.name === "string" ? part.name : "")
        metadata.set(part.id, {
          index,
          partIndex,
          paths: getFilePaths(name, call?.input).map(normalizePath),
        })
      }
      partIndex += 1
    }
  })
  return metadata
}

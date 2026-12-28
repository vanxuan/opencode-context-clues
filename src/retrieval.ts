import { Buffer } from "node:buffer"
import { homedir } from "node:os"
import { getFilePaths } from "./protect.js"
import type { RequestMessage, ToolCallInfo } from "./types.js"

export const RETRIEVAL_VERSION = 1
export const RETRIEVAL_KEY_PREFIX = `retrieval.v${RETRIEVAL_VERSION}`
export const MAX_SEEN_CHUNK_IDS = 500
export const MAX_SEEN_HASHES = 1_000

const CHUNK_CHARS = 2_000
const CHUNK_OVERLAP = 200
const QUERY_WINDOW = 4
const QUERY_TERM_LIMIT = 64
const QUERY_PATH_LIMIT = 8
const QUERY_TEXT_LIMIT = 4_000
const BM25_K1 = 1.2
const BM25_B = 0.75
const PATH_BOOST = 4
const MAX_PER_CALL = 2

const STOPWORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "into", "about", "what",
  "when", "where", "which", "while", "your", "you", "are", "was", "were", "have",
  "has", "had", "not", "but", "can", "could", "should", "would", "will", "just",
  "then", "than", "them", "they", "their", "there", "here", "also", "only", "some",
  "such", "more", "most", "much", "very", "been", "being", "does", "did", "doing",
  "how", "why", "all", "any", "each", "other", "our", "out", "own", "same", "too",
  "now", "new", "use", "used", "using",
  "am", "an", "as", "at", "be", "by", "do", "if", "in", "is", "it", "me", "my",
  "no", "of", "on", "or", "so", "to", "up", "us", "we", "please",
  // Common Vietnamese function words after diacritic folding. They appear in
  // almost every Vietnamese prompt or report and would otherwise dilute the
  // bounded BM25 query (Magento 2026-12-21 window: `cho` 27 requests).
  "cho", "cua", "va", "la", "co", "mot", "nhung", "voi", "khi", "nay", "tu",
  "trong", "tren", "duoi", "duoc", "khong", "cung", "nhu", "thi", "ma", "da",
  "dang", "se", "can", "phai", "lam", "roi", "nha", "nhe", "bi", "de", "den",
  "di", "ra", "vao", "len", "xuong", "sang",
])

/**
 * Purely conversational words. A user message made only of these is a
 * continuation ("continue", "please carry out the nex phase") and must not
 * become the task anchor for retrieval.
 */
const CONTINUATION = new Set([
  "continue", "carry", "nex", "proceed", "ok", "okay", "yes", "yeah", "sure",
  "thanks", "thank", "sounds", "great", "keep", "going", "ahead", "resume", "next",
])

/** Workflow vocabulary that appears in prompts but rarely discriminates code. */
const META_QUERY_STOPWORDS = new Set([
  "jira", "dryrun", "ticket", "implement", "plan", "plans", "release", "branch",
  "commit", "push", "confirmed", "based", "ensure", "save", "local", "opencode",
])

/** Dependency and build output directories whose paths are not project anchors. */
const DEPENDENCY_SEGMENTS = new Set([
  "node_modules", "vendor", "dist", "coverage", "__pycache__", ".next", ".nuxt",
  ".venv", "venv", ".cache", ".turbo",
])

function isDependencyPath(path: string): boolean {
  return path.toLowerCase().split(/[\\/]+/).some((segment) => DEPENDENCY_SEGMENTS.has(segment))
}

function metaStopwordSet(extraStopwords: readonly string[] = []): Set<string> {
  const result = new Set(META_QUERY_STOPWORDS)
  for (const word of extraStopwords) {
    for (const token of tokenize(word)) result.add(token)
  }
  return result
}

const MIN_SUBSTANTIVE_TERMS = 2
const MAX_TERM_WEIGHT = 6

/**
 * Host-injected messages that share the user role. They carry shell/subagent
 * wrappers and job ids, not the person's request, and must never become the
 * task anchor or contribute bag-of-words terms.
 */
const INJECTED_TEXT = /^\s*(?:<(?:background|task|subagent|shell|command|system|environment|instructions|retrieval|conversation-checkpoint)[a-z-]*(?:\s|>)|Instructions from:\s+\S|User requested that active blocking work be moved to the background\.)/i

const FILE_EXTENSIONS = [
  "ts", "tsx", "js", "jsx", "mjs", "cjs",
  "php", "phtml", "py", "go", "rs", "java", "kt",
  "json", "jsonc", "md", "mdx", "css", "scss", "less",
  "html", "htm", "vue", "svelte", "yml", "yaml", "xml",
  "sh", "bash", "zsh", "sql", "toml", "ini", "conf",
  "env", "txt", "log", "lock", "graphql", "gql", "proto",
  "png", "jpg", "jpeg", "gif", "svg", "webp",
] as const

/**
 * Screenshot, recording, and other binary media paths are never retrieval
 * anchors: they crowd the 8-path query budget with ephemeral `/tmp/opencode`
 * artifacts and never match textual chunks. The 2026-12-23 Magento window had
 * screenshot/video paths in 114 requests, including
 * `/tmp/opencode/screen-capture.webm` as the first path for all 43
 * post-compaction requests.
 */
const MEDIA_EXTENSIONS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "tiff", "tif",
  "webm", "mp4", "mov", "m4v", "avi", "mkv",
  "mp3", "wav", "ogg", "flac", "m4a",
])

function isMediaPath(value: string): boolean {
  const extension = /\.([a-z0-9]+)$/i.exec(normalizePath(value))?.[1]?.toLowerCase()
  return extension !== undefined && MEDIA_EXTENSIONS.has(extension)
}

/**
 * Generic area/technology words that show up as slash-separated prose lists in
 * compaction summaries ("CLI/cron/queue", "Adminhtml/API/queue",
 * "REST/GraphQL/mobile", "template/JS/CSS/layout"). On the 2026-12-24 Magento
 * window these occupied all eight query path slots. A list made entirely of
 * these words is prose, not a directory.
 */
const PROSE_PATH_WORDS = new Set([
  "backend", "frontend", "admin", "adminhtml", "cli", "cron", "queue",
  "api", "rest", "graphql", "mobile", "web", "desktop", "tablet", "proxy",
  "non-browser", "browser", "template", "templates", "js", "css", "layout",
  "layouts", "html", "php", "integration", "unit", "e2e", "test", "tests",
  "north", "south", "central", "northern", "southern", "eastern", "western",
  "db", "database", "native", "business", "rule", "rules", "region", "regions",
  "select", "cart", "carts",
])

function isProsePathSegment(segment: string): boolean {
  const lower = segment.toLowerCase()
  if (PROSE_PATH_WORDS.has(lower)) return true
  const words = segment
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
  return words.length >= 2 && words.every((word) => PROSE_PATH_WORDS.has(word))
}

function isGenericProseList(segments: readonly string[]): boolean {
  return segments.length >= 2 && segments.every(isProsePathSegment)
}

/**
 * Broad candidate matcher: any multi-segment slash path, or a bare filename
 * with a known extension. Candidates are validated before they become boost
 * paths; text is sanitized whether or not the candidate is plausible.
 *
 * A segment may contain parentheses after its first character because the
 * Windows host user directory is `C:/Users/DoVanXuan(SeniorDeve`; splitting at
 * `(` produced two bogus anchors (`C:/Users/DoVanXuan` and
 * `SeniorDeve/AppData/Local/Temp/...`) on 29-72 requests in the 0.4.0 window.
 */
const PATH_SEGMENT = String.raw`[\w.@:+\-][\w.@:+()\-]*`
const PATH_CANDIDATE = new RegExp(
  String.raw`(?:~[\\/]|[\\/]?)(?:${PATH_SEGMENT}[\\/])+${PATH_SEGMENT}|[\w-]+\.(?:${FILE_EXTENSIONS.join("|")})\b(?::\d+(?:[-+:]\d+)*\+?)?`,
  "g",
)

const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"')]+/gi

/** Line, column, and range suffixes attached to a path in prose (`file.ts:10-20`). */
const PATH_SUFFIX = /(?::\d+(?:[-+:]\d+)*\+?)$/

/**
 * Trailing sentence punctuation is matched as part of a path because `.` and
 * `:` are legal path characters. Strip it (and line suffixes) before matching
 * so `.../session-abc.` and `AccountOrders.styles.ts:143-148` resolve to the
 * actual file path instead of a path no chunk can match.
 */
function stripPathDecoration(value: string): string {
  const trim = (text: string): string =>
    text.replace(/[.:]+$/, "").replace(PATH_SUFFIX, "").replace(/[.:]+$/, "")
  let result = trim(value)
  // Very old Windows user directories contain an unmatched `(`; a path
  // wrapped in prose parentheses gains a balanced trailing `)`. Keep balanced
  // parentheses inside the path and strip only unmatched trailing closers.
  while (result.endsWith(")")) {
    const opens = (result.match(/\(/g) ?? []).length
    const closes = (result.match(/\)/g) ?? []).length
    if (closes <= opens) break
    result = trim(result.slice(0, -1))
  }
  return result
}

/**
 * Bare DNS hostnames are prose, not query terms. A dotted identifier whose
 * final label is a known TLD (and never a file extension such as `.js`, `.ts`,
 * or `.md`) is dropped before tokenizing. On the 2026-12-17 Magento window the
 * RDS endpoint contributed `amazonaws`, `cgeqvseveyas`, `cluster`, `ap`, and
 * `com` to the query for 29 requests.
 */
const HOSTNAME_TLDS = new Set([
  "com", "net", "org", "edu", "gov", "mil", "int", "io", "dev", "app", "ai",
  "co", "cloud", "info", "biz", "me", "tv", "xyz", "shop", "store", "online",
  "site", "tech", "space", "website", "host", "press", "club", "team", "works",
  "zone", "link", "click", "page", "blog", "wiki", "art", "fun", "icu", "top",
  "vip", "gg", "ly", "internal", "local", "localhost", "localdomain", "lan",
  "corp", "home", "test", "example", "invalid",
  "us", "uk", "vn", "de", "fr", "jp", "cn", "au", "ca", "nl", "se", "no", "fi",
  "it", "es", "ch", "at", "be", "dk", "cz", "gr", "pt", "ro", "hu", "tr", "kr",
  "in", "id", "sg", "my", "th", "ph", "hk", "tw", "nz", "za", "mx", "ar", "cl",
  "pe", "br", "ru", "il", "ae", "sa", "eu", "asia",
])

const HOSTNAME_CANDIDATE = /\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,24})\b(?::\d+)?/gi

function stripHostnames(text: string): string {
  if (!text.includes(".")) return text
  return text.replace(HOSTNAME_CANDIDATE, (match, tld: string) =>
    HOSTNAME_TLDS.has(tld.toLowerCase()) ? " " : match,
  )
}

/**
 * Credential values in task prompts (passwords, tokens, admin/customer
 * credentials) must never become query terms or appear in the debug log.
 * Redact the value following a credential label on the same line:
 * `db password: \`...\``, `admin credentials (if needed): \`...\``.
 */
const CREDENTIAL_LABEL = /\b(?:pass(?:word|wd)?|secret|token|credentials?|api[ _-]?key|access[ _-]?key|private[ _-]?key)\b/i
const CREDENTIAL_ASSIGNMENT = /(\b(?:pass(?:word|wd)?|secret|token|credentials?|api[ _-]?key|access[ _-]?key|private[ _-]?key)\b(?:\s*\([^)\n]{0,30}\))?\s*[:=]\s*)(?:`[^`\n]*`|"[^"\n]*"|'[^'\n]*'|[^\s,;]+)/gi
/** Vietnamese customer-login phone numbers echoed in prose (`customer `086...``). */
const PHONE_CREDENTIAL = /(?<![\w+])(?:0\d{9}|\+84\d{9})\b/g

function redactCredentials(text: string): string {
  let result = text
  if (CREDENTIAL_LABEL.test(result)) result = result.replace(CREDENTIAL_ASSIGNMENT, "$1")
  return result.replace(PHONE_CREDENTIAL, " ")
}

/** First segments that are roots, so a path written without `/` still matches. */
const KNOWN_ROOTS = new Set([
  "var", "tmp", "home", "usr", "etc", "opt", "mnt", "srv", "root",
  "proc", "dev", "sys", "run", "media", "workspace", "softs",
  "users", "private", "volumes", "applications", "library",
  "bin", "sbin", "lib", "boot", "snap",
])

/**
 * Roots that are safe to promote when prose omits a leading slash (`var/www`,
 * `home/user`). Common repository directory names such as `lib`, `bin`, `dev`,
 * `media`, `run`, and `sys` are intentionally excluded: promoting
 * `media/base64/tool-call` turned a documentation phrase into an absolute
 * `/media/...` anchor on 43 requests in the 0.4.0 window.
 */
const PROMOTE_ROOTS = new Set([
  "var", "home", "usr", "etc", "tmp", "users", "softs", "workspace",
  "private", "volumes", "applications", "library",
])

/** Backup/editor artifacts are never project anchors (`ecom-headless-wiki-log.md.bak`). */
const BACKUP_EXTENSIONS = new Set(["bak", "orig", "tmp", "swp", "old"])

/** Legacy wiki bookkeeping files are not content records or useful anchors. */
function isBookkeepingPath(value: string): boolean {
  const normalized = normalizePath(value).toLowerCase()
  if (normalized === "index.md" || normalized === "log.md") return true
  return /(?:^|\/)\.opencode\/wiki\/(?:index|log)\.md$/.test(normalized)
}

function isBackupPath(value: string): boolean {
  const extension = /\.([a-z0-9]+)$/i.exec(normalizePath(value))?.[1]?.toLowerCase()
  return extension !== undefined && BACKUP_EXTENSIONS.has(extension)
}

/** A user's home directory (or one of its ancestors) is too broad to anchor. */
function isHomeRootPath(value: string): boolean {
  const home = homeDirectory()
  if (!home) return false
  const fold = (text: string): string => (process.platform === "win32" ? text.toLowerCase() : text)
  const normalized = fold(normalizePath(value).replace(/\/+$/, ""))
  const homeValue = fold(home)
  return homeValue === normalized || homeValue.startsWith(`${normalized}/`)
}

/** Relative refs that are git remote/branch names, not working-tree paths. */
const GIT_REMOTE_PREFIXES = new Set(["origin", "upstream", "refs", "remotes"])

/** Framework/product names that look like dotted filenames but are prose. */
const NON_FILE_DOTTED = new Set([
  "next.js", "nuxt.js", "vue.js", "node.js", "react.js", "express.js",
  "three.js", "d3.js", "alpine.js", "ember.js", "backbone.js", "angular.js",
])

export interface RetrievalChunk {
  readonly id: string
  readonly callId: string
  readonly tool: string
  readonly paths: readonly string[]
  readonly text: string
  readonly tokens: number
  readonly seq: number
}

export interface RetrievalState {
  chunks: RetrievalChunk[]
  nextSequence: number
  firstCallId?: string
  messageCount: number
  /** Chunk ids already injected in this store epoch. */
  seenChunkIds: string[]
  /** Content hashes of injected chunks, so identical text under a new id is not repeated. */
  seenHashes: string[]
  /**
   * Shadow-mode repeats: chunks the shadow simulation would have injected
   * under pressure. Kept separate from `seen*` so switching from shadow to
   * inject never suppresses evidence the model has not actually seen.
   */
  shadowSeenChunkIds: string[]
  shadowSeenHashes: string[]
}

export interface RetrievalQuery {
  readonly terms: ReadonlyMap<string, number>
  readonly paths: readonly string[]
  readonly window: RetrievalQueryWindow
  /** Too few substantive terms and no path: retrieval must stay silent. */
  readonly gated: boolean
}

/** What the query builder looked at; small enough to keep in the shadow line. */
export interface RetrievalQueryWindow {
  readonly scanned: number
  readonly considered: number
  readonly used: number
  readonly toolOnly: number
  /** Host-injected user-role messages skipped as anchors and term sources. */
  readonly injected: number
  /** Messages between the anchor and the newest contributing message, 0 if recent, -1 if none. */
  readonly anchorAge: number
  /** Dependency/build paths removed from the anchor candidates. */
  readonly dependencyPathsExcluded: number
}

export interface RetrievalQueryOptions {
  readonly includeDependencyPaths?: boolean
  readonly metaFilter?: boolean
  readonly extraStopwords?: readonly string[]
}

export interface RetrievalHit {
  readonly chunk: RetrievalChunk
  readonly score: number
}

export interface IndexedChunk {
  readonly chunk: RetrievalChunk
  readonly length: number
  readonly termFreq: ReadonlyMap<string, number>
}

export interface RetrievalIndex {
  readonly chunks: readonly IndexedChunk[]
  readonly documentFreq: ReadonlyMap<string, number>
  readonly averageLength: number
}

export interface RetrievalCapture {
  readonly callId: string
  readonly tool: string
  readonly paths: readonly string[]
  readonly text: string
}

export interface RetrievalLimits {
  readonly maxChunks: number
  readonly maxBytes: number
  readonly charsPerToken: number
}

export interface RetrievalShadow {
  readonly mode: "shadow"
  /** Whether inject mode would have been under pressure on this request. */
  readonly pressure: boolean
  readonly gated: boolean
  readonly terms: readonly string[]
  readonly paths: readonly string[]
  readonly excludedPaths: readonly string[]
  readonly window: RetrievalQueryWindow
  readonly candidates: number
  readonly selected: readonly {
    readonly id: string
    readonly tool: string
    readonly paths: readonly string[]
    readonly score: number
    readonly tokens: number
  }[]
  readonly wouldInjectTokens: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function partsOf(content: unknown): unknown[] {
  return Array.isArray(content) ? content : []
}

function homeDirectory(): string {
  return homedir().replace(/\\/g, "/").replace(/\/+$/, "")
}

export function normalizePath(value: string): string {
  let result = value.replace(/\\/g, "/")
  if (result === "~" || result.startsWith("~/")) {
    const home = homeDirectory()
    if (home) result = `${home}${result.slice(1)}`
  }
  return result.replace(/^\.\//, "")
}

function basename(value: string): string {
  const parts = normalizePath(value).split("/")
  return parts[parts.length - 1] ?? value
}

/** A bare `host:port/...` URL fragment, not a filesystem path. */
function isHostPortFragment(value: string): boolean {
  const normalized = normalizePath(value)
  const first = (normalized.replace(/^\/+/, "").split("/")[0] ?? "")
  return /^[^/:]+:\d+$/.test(first)
}

function isPlausiblePath(value: string): boolean {
  const normalized = normalizePath(value)
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(normalized)) return false
  if (isHostPortFragment(normalized)) return false
  if (normalized.includes("..")) return false
  // PHP/C++/Rust scope references such as
  // `Magento/Sales/Model/Order::_canReorder` are prose, not files.
  if (normalized.includes("::")) return false
  if (NON_FILE_DOTTED.has(normalized.toLowerCase())) return false

  const extension = /\.([a-z0-9]+)$/i.exec(normalized)?.[1]?.toLowerCase()
  if (extension && MEDIA_EXTENSIONS.has(extension)) return false
  if (extension && BACKUP_EXTENSIONS.has(extension)) return false
  if (extension && (FILE_EXTENSIONS as readonly string[]).includes(extension)) return true

  const segments = normalized.split("/").filter(Boolean)
  if (segments.length < 3) return false
  if (!segments.some((segment) => /[a-z]/i.test(segment))) return false

  const first = segments[0] ?? ""
  // Reject port/ratio fragments like `11434/api/v1`; keep `/opt/a/b`.
  if (!normalized.startsWith("/") && /^\d+$/.test(first)) return false
  // Git remote/branch refs like `origin/bug/SWA-634-...` or
  // `origin/release/dryrun` are not working-tree paths.
  if (!normalized.startsWith("/") && GIT_REMOTE_PREFIXES.has(first.toLowerCase())) return false

  // An extensionless absolute path is only plausible when it starts at a
  // conventional filesystem root. Route-like prose such as
  // `/account/return/12899` (Magento window, 2026-12-15) is not a file path.
  if (normalized.startsWith("/") && !KNOWN_ROOTS.has(first.toLowerCase())) return false

  // Extensionless relative paths are usually slash-separated prose lists
  // (`helper/provider/page/config`, `show/hide/re-init`, `W/L/D`). Require a
  // code-like segment (uppercase/underscore) and no all-single-letter chains;
  // real Magento-style paths such as `ACFC/Magento/BFF` still pass.
  if (!normalized.startsWith("/")) {
    if (segments.every((segment) => segment.length <= 1)) return false
    if (/\/etc$/i.test(normalized)) return false
    if (isGenericProseList(segments)) return false
    // Title-case slash lists (`Gas/Food/Coffee/Restrooms`,
    // `Status/Verified/Bugs/Blockers`) are prose labels, not directories.
    // Acronym paths such as `ACFC/Magento/BFF` still pass via all-caps parts.
    if (segments.every((segment) => /^[A-Z][a-z]+$/.test(segment))) return false
    if (!segments.some((segment) => /[A-Z_]/.test(segment) || /^\.[^/]+/.test(segment))) return false
  }

  return true
}

/** Keep the leading slash (or drive) so text paths can match tool-call paths. */
function normalizeExtractedPath(value: string): string {
  let normalized = normalizePath(value)
  // Docker/SCP-style `container:/abs/path` references name a path on another
  // host; keep the path so it can match `/abs/path`. A one-letter drive like
  // `C:/repo` is not a host prefix.
  const hostPath = /^[A-Za-z][A-Za-z0-9._-]+:(\/.*)$/.exec(normalized)
  if (hostPath) normalized = hostPath[1]!
  if (/^[a-z]:\//i.test(normalized)) return normalized
  if (normalized.startsWith("/")) return normalized

  const first = normalized.split("/")[0] ?? ""
  return PROMOTE_ROOTS.has(first) ? `/${normalized}` : normalized
}

function extractPaths(text: string): string[] {
  // Remove URLs first: matching PATH_CANDIDATE against the raw text starts at
  // the second slash of `http://host/path` and extracts `/host/path` as if it
  // were an absolute filesystem path.
  const matches = text.replace(URL_PATTERN, " ").match(PATH_CANDIDATE)
  if (!matches) return []

  const paths = new Set<string>()
  for (const raw of matches) {
    const match = normalizeExtractedPath(stripPathDecoration(raw))
    if (!isPlausiblePath(match)) continue
    paths.add(match)
  }
  return [...paths]
}

/**
 * Replace directory paths with their basename before tokenizing, so absolute
 * worktree paths and session ids cannot dominate the query. Ratios, ports and
 * URLs are dropped entirely; ordinary prose pairs like `read/write` survive.
 */
function stripTextPaths(text: string): string {
  const withoutPaths = text.replace(URL_PATTERN, " ").replace(PATH_CANDIDATE, (raw) => {
    const match = normalizeExtractedPath(stripPathDecoration(raw))
    if (isMediaPath(match)) return " "
    if (isPlausiblePath(match)) return ` ${basename(match)} `

    const segments = match.split("/").filter(Boolean)
    const numeric = segments.length === 2
      && segments.some((segment) => /^[0-9.]+$/.test(segment))
    return numeric || isHostPortFragment(match) ? " " : raw
  })
  return stripHostnames(withoutPaths)
}

/**
 * Fold Latin diacritics (including Vietnamese) so accented words stay whole
 * instead of splitting into short fragments (`trạng` -> `tr` + `ng`,
 * `giống` -> `gi` + `ng`). `đ`/`Đ` does not decompose under NFD.
 */
function foldText(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
}

/** Split identifiers and paths into lowercase terms, dropping stopwords. */
export function tokenize(text: string): string[] {
  if (!text) return []
  return foldContractions(foldText(text))
    // Split camelCase only when the uppercase letter starts a word
    // (`fooBar` -> `foo Bar`, `v2Beta` -> `v2 Beta`). A digit alone is not a
    // boundary: uppercase hex/ID runs such as a 64-char SHA256 have digits
    // before uppercase letters everywhere, and splitting them there shatters
    // one identifier into short hex fragments (`a23`, `ac69`) that slip past
    // the opaque-term filter and pollute the BM25 query. The lookahead keeps
    // the match one character wide so adjacent words (`ById`) still split.
    .replace(/([a-z0-9])(?=[A-Z][a-z])/g, "$1 ")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2 && !STOPWORDS.has(token))
}

/** Split large text at line boundaries with a small overlap. */
export function chunkText(text: string, maxChars = CHUNK_CHARS, overlap = CHUNK_OVERLAP): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trim()
  if (!normalized) return []
  if (normalized.length <= maxChars) return [normalized]

  const chunks: string[] = []
  let start = 0

  while (start < normalized.length) {
    let end = Math.min(normalized.length, start + maxChars)
    if (end < normalized.length) {
      const newline = normalized.lastIndexOf("\n", end)
      if (newline > start + Math.floor(maxChars / 2)) end = newline
    }

    const piece = normalized.slice(start, end).trim()
    if (piece) chunks.push(piece)
    if (end >= normalized.length) break

    const next = end - overlap
    start = next > start ? next : start + 1
  }

  return chunks
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8")
}

export function createRetrievalState(
  firstCallId: string | undefined,
  messageCount: number,
): RetrievalState {
  return {
    chunks: [],
    nextSequence: 0,
    messageCount,
    seenChunkIds: [],
    seenHashes: [],
    shadowSeenChunkIds: [],
    shadowSeenHashes: [],
    ...(firstCallId !== undefined ? { firstCallId } : {}),
  }
}

/**
 * Keep the newest chunks within both caps. Returns how many were evicted so
 * the caller can mark the durable copy dirty.
 */
export function trimState(state: RetrievalState, maxChunks: number, maxBytes: number): number {
  const chunkLimit = Math.max(0, Math.floor(maxChunks))
  const byteLimit = Math.max(0, Math.floor(maxBytes))
  let evicted = 0
  let total = state.chunks.reduce((sum, chunk) => sum + byteLength(chunk.text), 0)

  while (state.chunks.length > chunkLimit || total > byteLimit) {
    const oldest = state.chunks.shift()
    if (!oldest) break
    total -= byteLength(oldest.text)
    evicted += 1
  }

  return evicted
}

/** Store the original text of a result that is about to be replaced. */
export function captureChunks(
  state: RetrievalState,
  capture: RetrievalCapture,
  limits: RetrievalLimits,
): { added: number; evicted: number } {
  if (limits.maxChunks <= 0 || limits.maxBytes <= 0) return { added: 0, evicted: 0 }
  if (state.chunks.some((chunk) => chunk.callId === capture.callId)) {
    return { added: 0, evicted: 0 }
  }

  const pieces = chunkText(capture.text)
  let added = 0

  for (let index = 0; index < pieces.length; index += 1) {
    const text = pieces[index]
    if (!text) continue
    state.chunks.push({
      id: `${capture.callId}:${index}`,
      callId: capture.callId,
      tool: capture.tool,
      paths: capture.paths.map(normalizePath),
      text,
      tokens: Math.ceil(text.length / Math.max(1, limits.charsPerToken)),
      seq: state.nextSequence,
    })
    state.nextSequence += 1
    added += 1
  }

  return { added, evicted: trimState(state, limits.maxChunks, limits.maxBytes) }
}

function messageText(message: RequestMessage): string {
  if (typeof message.content === "string") return message.content
  return partsOf(message.content)
    .filter(isRecord)
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join(" ")
}

/**
 * Host compaction messages are replayed as a user-role message carrying the
 * stored compaction metadata (`keepID`) or a checkpoint wrapper. They are a
 * durable summary, not a typed prompt: extracting their paths or terms made
 * documentation examples from a saved summary the permanent task anchor (host
 * 0.4.1: `/media/base64/tool-call`, `C:/Users/DoVanXuan`, and
 * `tests/docs/CHANGELOG/version` appeared in 76 requests after a checkpoint;
 * Magento 0.4.1 carried summary prose lists like `P0/P1/P2` and
 * `routes/components/APIs` for whole sessions). The heading fallback covers
 * older hosts that drop metadata.
 */
function isCompactionCheckpoint(message: RequestMessage): boolean {
  if (message.role !== "user") return false
  const metadata = message.metadata
  if (isRecord(metadata) && typeof metadata.keepID === "string" && metadata.keepID.length > 0) {
    return true
  }
  const text = messageText(message).trimStart()
  if (text.length < 300 || !text.startsWith("## Objective")) return false
  const headings = text.match(/^##\s+\S+/gm)?.length ?? 0
  if (headings < 3) return false
  return /^##\s+(?:Requirements|Work State|Decisions|Completed|Active|Next Move|Constraints)\b/m.test(text)
}

function isInjectedMessage(message: RequestMessage): boolean {
  if (isCompactionCheckpoint(message)) return true
  if (typeof message.content === "string") return INJECTED_TEXT.test(message.content)
  return partsOf(message.content).some(
    (part) => isRecord(part)
      && part.type === "text"
      && typeof part.text === "string"
      && INJECTED_TEXT.test(part.text),
  )
}

/**
 * Identifiers, hashes, and credential fragments make poor BM25 terms: they are
 * rare, so IDF ranks them highly, but they match incidental text instead of the
 * task. Pure numbers stay because a ticket number such as `597` is meaningful.
 */
function isOpaqueTerm(term: string): boolean {
  if (term.length < 8) return false
  if (!/[a-z]/i.test(term)) return false
  if (/^[0-9a-f]+$/i.test(term)) return true
  return /\d/.test(term)
}

function isWeakNumber(token: string): boolean {
  return /^\d+$/.test(token) && (token.length < 3 || token.startsWith("0"))
}

/**
 * Query-side tokenization. Opaque alphanumeric runs are not camelCase-split:
 * a random value such as `y6fvktMhb5EADYU1oy0B` split at `t|Mhb` into
 * `y6fvkt` plus an opaque rest, and the 6-char fragment slipped past
 * `isOpaqueTerm` into the query and its debug log (2026-12-17 Magento window,
 * 60 requests). Inside an opaque run only purely alphabetic word fragments
 * survive, so `orderItem2` still contributes `order` while no mixed fragment
 * leaks. The document index keeps using plain `tokenize`.
 */
/**
 * Fold English contractions before punctuation splitting so `I'll` does not
 * produce `ll`, `we've` does not produce `ve`, and `don't` does not produce
 * `don` (seen in the 2026-12-24 Magento SWA-654 window). Negative auxiliaries
 * collapse to their base auxiliary and are then dropped as stopwords.
 */
function foldContractions(text: string): string {
  return text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\bwon't\b/gi, "will")
    .replace(/\b((?:can|could|did|does|do|had|has|have|is|must|need|should|was|were|would))n't\b/gi, "$1")
    .replace(/([A-Za-z])'(?:s|t|re|ve|ll|d|m)\b/gi, "$1")
}

function queryTokens(text: string): string[] {
  const tokens: string[] = []
  const redacted = foldContractions(foldText(redactCredentials(text)))
  for (const run of redacted.split(/[^A-Za-z0-9]+/)) {
    if (!run) continue
    if (!isOpaqueTerm(run)) {
      for (const token of tokenize(run)) {
        if (!isWeakNumber(token)) tokens.push(token)
      }
      continue
    }
    for (const token of tokenize(run)) {
      if (isOpaqueTerm(token) || /\d/.test(token) || isWeakNumber(token)) continue
      tokens.push(token)
    }
  }
  return tokens
}

function substantiveTerms(text: string): string[] {
  return queryTokens(text).filter((term) => !CONTINUATION.has(term) && !isOpaqueTerm(term))
}

const INSTRUCTION_TITLE = /^#\s+\S/
const INSTRUCTION_SECTION = /^##\s+\S/gm
const INSTRUCTION_BULLET = /^(?:[-*+]|\d+[.)])\s+\S/gm
const MIN_INSTRUCTION_TEMPLATE_CHARS = 600

/**
 * Slash commands and skill documents are injected as user-role markdown
 * instruction templates, not typed task prompts. On the 2026-12-23 Magento
 * window `/web-feature-e2e-verification` became the stale anchor for 284
 * requests and contributed only template vocabulary (`during`, `assertions`,
 * `buttons`, ...) to the BM25 query. Treat a template as a fallback anchor
 * only, so it stays usable when it carries the session's only prompt/arguments
 * but a real earlier task prompt wins over its stale boilerplate.
 *
 * Command templates may expand without a leading `# Title` (the QA template
 * starts "Act as a skeptical QA tester..." and contains markdown placeholders
 * such as `<ticket>`); accept those shapes too. Only the preamble before the
 * first `##` heading is task-specific text (the substituted arguments); the
 * rest is boilerplate whose prose paths must not become query anchors.
 */
function instructionTemplateHead(text: string): string {
  const match = /^##\s+\S/m.exec(text)
  return match && match.index > 0 ? text.slice(0, match.index) : text
}

function isInstructionTemplate(message: RequestMessage): boolean {
  if (message.role !== "user") return false
  const text = messageText(message).trim()
  if (text.length < MIN_INSTRUCTION_TEMPLATE_CHARS) return false
  const sections = text.match(INSTRUCTION_SECTION)?.length ?? 0
  if (sections < 2) return false
  const bullets = text.match(INSTRUCTION_BULLET)?.length ?? 0
  if (bullets < 3) return false
  if (INSTRUCTION_TITLE.test(text)) return true
  const placeholders = text.match(/<[^<>\n]{1,120}>/g)?.length ?? 0
  if (placeholders >= 2) return true
  return /^(?:Act as|You are|Your (?:task|role|job) is)\b/i.test(text)
}

function isSubstantiveUserMessage(
  message: RequestMessage,
  metaStopwords: ReadonlySet<string>,
): boolean {
  if (message.role !== "user" || isInjectedMessage(message)) return false
  // A user message made only of workflow/meta words ("commit and push it",
  // "please push the branch") is a continuation, not the task anchor. On the
  // 2026-12-24 Magento window it became the anchor and gated retrieval for two
  // requests because the query filtered out every term it had.
  const terms = substantiveTerms(messageText(message))
    .filter((term) => !metaStopwords.has(term))
  return terms.length >= MIN_SUBSTANTIVE_TERMS
}

/**
 * Host-injected system messages (`Today's date is now: ...`, project reference
 * blocks with `<path>/var/www/html/magento/</path>`) are not conversation.
 * They were counted as contributing messages, so on the 2026-12-24 Magento
 * window the date supplied `2026`/`date`/`dec`/`thu`/`today` to the BM25 query
 * and the reference path `/var/www/html/magento` occupied a query path slot.
 */
function isSystemMessage(message: RequestMessage): boolean {
  return message.role === "system"
}

/**
 * Build a deterministic query from the recent conversation. Tool-result-only
 * messages are skipped, so a burst of parallel results cannot crowd out the
 * assistant text or tool call that produced them. Host-injected user-role
 * messages (`<background-result ...>`, `<system-reminder ...>`) are skipped and
 * counted, so shell job ids never become the task anchor. The most recent
 * *substantive* user message is always included as the task anchor, even when
 * it predates the window; continuation messages ("continue", "please carry out
 * the nex phase") are skipped. Each term counts once per message, capped, so
 * repetition cannot inflate the score; opaque identifiers are dropped. Paths
 * are used for an exact match boost, not as bag-of-words terms.
 */
export function buildQuery(
  messages: readonly RequestMessage[],
  toolCalls: ReadonlyMap<string, ToolCallInfo>,
  window = QUERY_WINDOW,
  queryOptions: RetrievalQueryOptions = {},
): RetrievalQuery {
  const terms = new Map<string, number>()
  const lastSeen = new Map<string, number>()
  const paths = new Set<string>()
  const metaFilter = queryOptions.metaFilter !== false
  const metaStopwords = metaFilter ? metaStopwordSet(queryOptions.extraStopwords) : new Set<string>()
  const includeDependencyPaths = queryOptions.includeDependencyPaths === true
  let toolOnly = 0
  let injected = 0
  let dependencyPathsExcluded = 0
  let sequence = 0

  const addText = (text: string, weight: number): void => {
    const seen = new Set<string>()
    sequence += 1
    for (const term of queryTokens(redactCredentials(text).slice(0, QUERY_TEXT_LIMIT))) {
      if (CONTINUATION.has(term) || seen.has(term) || isOpaqueTerm(term)) continue
      if (metaStopwords.has(term)) continue
      seen.add(term)
      terms.set(term, Math.min(MAX_TERM_WEIGHT, (terms.get(term) ?? 0) + weight))
      lastSeen.set(term, sequence)
    }
  }

  const addPath = (path: string): void => {
    if (!path || /^\.+$/.test(path) || path === "/") return
    if (isMediaPath(path) || isBackupPath(path) || isBookkeepingPath(path) || isHomeRootPath(path)) return
    if (!includeDependencyPaths && isDependencyPath(path)) {
      dependencyPathsExcluded += 1
      return
    }
    paths.add(path)
  }

  const contributing: RequestMessage[] = []

  for (const message of messages) {
    const parts = partsOf(message.content)
    const isTool = message.role === "tool"
      || parts.some((part) => isRecord(part) && part.type === "tool-result")
    const isInjected = !isTool && (isSystemMessage(message) || isInjectedMessage(message))

    if (isInjected) {
      injected += 1
      continue
    }

    const hasText = !isTool && parts.some(
      (part) => isRecord(part) && part.type === "text"
        && typeof part.text === "string" && part.text.trim().length > 0,
    )
    const hasCall = !isTool && parts.some((part) => {
      if (!isRecord(part) || part.type !== "tool-call") return false
      return typeof part.id === "string" && toolCalls.has(part.id)
    })

    if (hasText || hasCall) contributing.push(message)
    else if (isTool) toolOnly += 1
  }

  const used = contributing.slice(-Math.max(1, window))
  let anchorIndex: number | undefined
  let templateAnchorIndex: number | undefined
  for (let index = contributing.length - 1; index >= 0; index -= 1) {
    const message = contributing[index]
    if (!message || !isSubstantiveUserMessage(message, metaStopwords)) continue
    if (isInstructionTemplate(message)) {
      if (templateAnchorIndex === undefined) templateAnchorIndex = index
      continue
    }
    anchorIndex = index
    break
  }
  if (anchorIndex === undefined) anchorIndex = templateAnchorIndex
  const anchor = anchorIndex !== undefined ? contributing[anchorIndex] : undefined
  const anchorStale = anchor !== undefined && !used.includes(anchor)
  const anchorAge = anchor === undefined
    ? -1
    : anchorStale
      ? contributing.length - 1 - (anchorIndex as number)
      : 0

  if (anchor && anchorStale) used.unshift(anchor)

  // Paths are capped at QUERY_PATH_LIMIT; keep the task anchor's paths and
  // the newest contributing messages first so old window paths cannot crowd
  // out the file the user just named (2026-12-18: the new prompt's
  // `/tmp/context-clues.log` fell off after eight stale paths from earlier
  // messages).
  const pathMessages = anchor
    ? [anchor, ...used.filter((message) => message !== anchor).reverse()]
    : [...used].reverse()
  for (const message of pathMessages) {
    const assistant = message.role === "assistant"
    const template = isInstructionTemplate(message)
    for (const part of partsOf(message.content)) {
      if (!isRecord(part)) continue
      if (part.type === "text" && typeof part.text === "string") {
        // Assistant prose mentions paths while explaining or summarizing
        // work; actual touched paths are already present as tool-call parts.
        // Extracting prose paths made documentation/class-name phrases such as
        // `web/BFF/Magento` or `-impact-test-cases.md` query anchors.
        if (assistant) continue
        const text = redactCredentials(part.text)
        for (const path of extractPaths(template ? instructionTemplateHead(text) : text)) addPath(path)
        continue
      }
      if (part.type === "tool-call") {
        const id = typeof part.id === "string" ? part.id : undefined
        const call = id ? toolCalls.get(id) : undefined
        if (!call) continue
        for (const raw of getFilePaths(call.name, call.input)) addPath(normalizePath(raw))
      }
    }
  }

  for (const message of used) {
    const user = message.role === "user"
    const weight = user ? (anchorStale && message === anchor ? 1 : 3) : 1
    const template = isInstructionTemplate(message)
    for (const part of partsOf(message.content)) {
      if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") continue
      const text = redactCredentials(part.text)
      addText(stripTextPaths(template ? instructionTemplateHead(text) : text), weight)
    }
  }

  const boundedTerms = [...terms.entries()]
    .sort((a, b) =>
      b[1] - a[1]
      || (lastSeen.get(b[0]) ?? 0) - (lastSeen.get(a[0]) ?? 0)
      || a[0].localeCompare(b[0]))
    .slice(0, QUERY_TERM_LIMIT)

  const selectedPaths = [...paths].slice(0, QUERY_PATH_LIMIT)

  return {
    terms: new Map(boundedTerms),
    paths: selectedPaths,
    window: {
      scanned: messages.length,
      considered: contributing.length,
      used: used.length,
      toolOnly,
      injected,
      anchorAge,
      dependencyPathsExcluded,
    },
    gated: terms.size < MIN_SUBSTANTIVE_TERMS && selectedPaths.length === 0,
  }
}

/**
 * Paths touched by the newest tool-call message. These are already represented
 * by the current result, so the retrieval exact-path bypass should not select
 * older chunks from the same files.
 */
export function currentToolPaths(
  messages: readonly RequestMessage[],
  toolCalls: ReadonlyMap<string, ToolCallInfo>,
): string[] {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message) continue

    const paths = new Set<string>()
    let sawCall = false

    for (const part of partsOf(message.content)) {
      if (!isRecord(part) || part.type !== "tool-call") continue
      sawCall = true
      const id = typeof part.id === "string" ? part.id : undefined
      const call = id ? toolCalls.get(id) : undefined
      if (!call) continue
      for (const path of getFilePaths(call.name, call.input)) {
        const normalized = normalizePath(path)
        if (!normalized || /^\.+$/.test(normalized) || isMediaPath(normalized)) continue
        paths.add(normalized)
      }
    }

    if (sawCall) return [...paths]
  }

  return []
}

export function createIndex(chunks: readonly RetrievalChunk[]): RetrievalIndex {
  const documentFreq = new Map<string, number>()
  let totalLength = 0

  const indexed = chunks.map((chunk) => {
    const tokens = tokenize(`${chunk.text} ${chunk.paths.join(" ")}`)
    const termFreq = new Map<string, number>()
    for (const token of tokens) termFreq.set(token, (termFreq.get(token) ?? 0) + 1)
    for (const term of termFreq.keys()) {
      documentFreq.set(term, (documentFreq.get(term) ?? 0) + 1)
    }
    totalLength += tokens.length
    return { chunk, length: tokens.length, termFreq }
  })

  return {
    chunks: indexed,
    documentFreq,
    averageLength: indexed.length > 0 ? totalLength / indexed.length : 0,
  }
}

export function search(
  index: RetrievalIndex,
  query: RetrievalQuery,
  topK = 4,
  minScore = 1.5,
  maxPerCall = MAX_PER_CALL,
  excludePaths: readonly string[] = [],
): RetrievalHit[] {
  if (index.chunks.length === 0 || query.gated) return []
  if (query.terms.size === 0 && query.paths.length === 0) return []

  const total = index.chunks.length
  const average = index.averageLength > 0 ? index.averageLength : 1
  const excluded = new Set(excludePaths.map(normalizePath))
  const hits: RetrievalHit[] = []

  for (const entry of index.chunks) {
    let score = 0

    for (const [term, weight] of query.terms) {
      const frequency = entry.termFreq.get(term)
      if (!frequency) continue
      const documentFrequency = index.documentFreq.get(term) ?? 0
      const idf = Math.log(1 + (total - documentFrequency + 0.5) / (documentFrequency + 0.5))
      const norm = 1 - BM25_B + BM25_B * (entry.length / average)
      score += (weight * idf * (frequency * (BM25_K1 + 1))) / (frequency + BM25_K1 * norm)
    }

    let exactPath = false
    for (const path of query.paths) {
      if (excluded.has(normalizePath(path))) continue
      if (entry.chunk.paths.includes(path)) {
        score += PATH_BOOST
        exactPath = true
      } else if (entry.chunk.paths.some((candidate) => basename(candidate) === basename(path))) {
        score += PATH_BOOST / 2
      }
    }

    if (score <= 0) continue
    if (score < minScore && !exactPath) continue
    hits.push({ chunk: entry.chunk, score: Number(score.toFixed(6)) })
  }

  hits.sort(
    (a, b) =>
      b.score - a.score ||
      b.chunk.seq - a.chunk.seq ||
      a.chunk.id.localeCompare(b.chunk.id),
  )

  const limit = Math.max(1, Math.floor(topK))
  const perCall = Math.max(1, Math.floor(maxPerCall))
  const selected: RetrievalHit[] = []
  const perCallCount = new Map<string, number>()

  for (const hit of hits) {
    if (selected.length >= limit) break
    const count = perCallCount.get(hit.chunk.callId) ?? 0
    if (count >= perCall) continue
    perCallCount.set(hit.chunk.callId, count + 1)
    selected.push(hit)
  }

  return selected
}

/**
 * Rank query terms by their actual BM25 contribution for this corpus, so the
 * shadow line shows what matched instead of the first twelve by raw weight.
 * A term absent from every chunk contributes nothing and is omitted; when
 * nothing matches at all, fall back to the raw query terms for diagnosis.
 */
export function reportTerms(query: RetrievalQuery, index: RetrievalIndex, limit = 12): string[] {
  const total = index.chunks.length
  if (total === 0) return [...query.terms.keys()].slice(0, limit)

  const ranked = [...query.terms.entries()]
    .map(([term, weight]) => {
      const documentFrequency = index.documentFreq.get(term) ?? 0
      if (documentFrequency === 0) return { term, contribution: 0 }
      const idf = Math.log(1 + (total - documentFrequency + 0.5) / (documentFrequency + 0.5))
      return { term, contribution: weight * idf }
    })
    .filter((entry) => entry.contribution > 0)
    .sort((a, b) => b.contribution - a.contribution || a.term.localeCompare(b.term))

  const terms = ranked.slice(0, limit).map((entry) => entry.term)
  return terms.length > 0 ? terms : [...query.terms.keys()].slice(0, limit)
}

export function shadowResult(
  query: RetrievalQuery,
  index: RetrievalIndex,
  hits: readonly RetrievalHit[],
  excludePaths: readonly string[] = [],
  injectedTokens?: number,
  pressure = true,
): RetrievalShadow {
  return {
    mode: "shadow",
    pressure,
    gated: query.gated,
    terms: reportTerms(query, index),
    paths: query.paths,
    excludedPaths: excludePaths.map(normalizePath),
    window: query.window,
    candidates: index.chunks.length,
    selected: hits.map((hit) => ({
      id: hit.chunk.id,
      tool: hit.chunk.tool,
      paths: hit.chunk.paths.slice(0, 2),
      score: hit.score,
      tokens: hit.chunk.tokens,
    })),
    wouldInjectTokens: injectedTokens ?? hits.reduce((sum, hit) => sum + hit.chunk.tokens, 0),
  }
}

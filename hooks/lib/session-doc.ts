// session-doc.ts — Session document creation and upsert logic

import { readdirSync } from "node:fs"
import { join } from "node:path"
import { updateContextHint } from "./config.ts"
import type { HarnessName } from "./harness.ts"
import {
  createVaultNote,
  createVaultNoteAsync,
  getVaultPath,
  getVaultPathAsync,
  readVaultNote,
  readVaultNoteAsync,
  removeVaultProperty,
  runObsidian,
  setVaultProperty,
} from "./obsidian.ts"
import { formatEventLine, type SessionEvent } from "./session-events.ts"
import {
  ensureMdExt,
  normalizeModelId,
  padCounter,
  parseModelContextCap,
  shortSessionId,
  toSlug,
} from "./text.ts"
import type { SessionConfig } from "./types.ts"

const COUNTER_PREFIX_RE = /^(\d{3,})-/

/** Display name for sessions with no known project. */
const FALLBACK_PROJECT = "_no project_"

/** Slug used in vault paths for sessions with no known project. */
export const FALLBACK_PROJECT_SLUG = "no-project"

/** A wikilink entry parsed from or destined for session document frontmatter. */
interface SessionLink {
  path: string
  title: string
}

/** Find an existing session doc in the project directory, or build a new counter-prefixed path. Single directory scan handles both lookup and counter computation. */
function resolveSessionDocPath(
  sessionPath: string,
  sessionId: string,
  projectSlug: string,
  vault?: string,
): string {
  const firstSegment = sessionId.split("-")[0]
  const vaultPath = getVaultPath(vault)
  if (vaultPath) {
    const projectDir = join(vaultPath, sessionPath, projectSlug)
    let entries: string[]
    try {
      entries = readdirSync(projectDir)
    } catch {
      entries = []
    }
    let max = 0
    for (const entry of entries) {
      const name = entry.replace(/\.md$/, "")
      if (COUNTER_PREFIX_RE.test(name) && name.endsWith(firstSegment)) {
        return `${sessionPath}/${projectSlug}/${name}`
      }
      const m = name.match(COUNTER_PREFIX_RE)
      if (m) {
        const num = parseInt(m[1], 10)
        if (num > max) max = num
      }
    }
    return `${sessionPath}/${projectSlug}/${padCounter(max + 1)}-${firstSegment}`
  }
  return `${sessionPath}/${projectSlug}/001-${firstSegment}`
}

/** Resolve a session-doc path asynchronously without a blocking CLI call. */
async function resolveSessionDocPathAsync(
  sessionPath: string,
  sessionId: string,
  projectSlug: string,
  vault?: string,
): Promise<string> {
  const firstSegment = sessionId.split("-")[0]
  const vaultPath = await getVaultPathAsync(vault)
  if (!vaultPath) return `${sessionPath}/${projectSlug}/001-${firstSegment}`
  const projectDir = join(vaultPath, sessionPath, projectSlug)
  let entries: string[]
  try {
    entries = readdirSync(projectDir)
  } catch {
    entries = []
  }
  let max = 0
  for (const entry of entries) {
    const name = entry.replace(/\.md$/, "")
    if (COUNTER_PREFIX_RE.test(name) && name.endsWith(firstSegment)) {
      return `${sessionPath}/${projectSlug}/${name}`
    }
    const m = name.match(COUNTER_PREFIX_RE)
    if (m) max = Math.max(max, parseInt(m[1], 10))
  }
  return `${sessionPath}/${projectSlug}/${padCounter(max + 1)}-${firstSegment}`
}

/** Options for initially creating a session document in the vault. */
export interface CreateSessionDocOpts {
  sessionId: string
  session: SessionConfig
  vault?: string
  project?: string
  started: string
  model?: string
  ccVersion?: string
  /** Capturing harness; "opencode" swaps `cc_version` for `harness: opencode` + `oc_version`. Omitted ⇒ Claude (no `harness:` line). */
  harness?: HarnessName
  /** OpenCode version, written as `oc_version` when `harness === "opencode"`. */
  ocVersion?: string
}

/** Journal-entry record stored in a session doc's frontmatter. */
export interface SessionJournalFields {
  /** Journal vault path, no .md */
  journal_entry: string
  journal_title: string
  journal_summary: string
  /** Comma-separated, may be "" */
  journal_tags: string
  host: string
  /** ISO 8601 */
  first_prompt_at: string
}

/** Options for creating or updating a session document in the vault. */
export interface UpsertSessionDocOpts {
  sessionId: string
  session: SessionConfig
  vault?: string
  project?: string
  /** Cached session doc path from the context hint file. Falls back to project-based lookup if absent. */
  sessionDocPath?: string
  plans?: SessionLink[]
  summaries?: SessionLink[]
  toolsStats?: SessionLink[]
  toolsLogs?: SessionLink[]
  activities?: SessionLink[]
  mode?: "normal" | "plan"
  events?: SessionEvent[]
  /** Journal-entry record to persist; omitted ⇒ existing fields are preserved. */
  journal?: SessionJournalFields
}

/** Metadata fields shared by all session-doc frontmatter builders. */
interface SessionFmFields {
  sessionId: string
  project?: string
  started?: string
  model?: string
  contextWindow?: number
  ccVersion?: string
  harness?: HarnessName
  ocVersion?: string
  mode: string
  journal?: SessionJournalFields
}

/** Quote a scalar for double-quoted YAML, neutralising embedded quotes and line breaks. */
function quoteYaml(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "'").replace(/\r?\n/g, " ")}"`
}

/** Format journal-entry frontmatter lines. */
function formatJournalLines(j: SessionJournalFields): string[] {
  const alias = j.journal_entry.split("/").pop() ?? j.journal_entry
  return [
    `journal_entry: "[[${j.journal_entry}|${alias.replace(/"/g, "'")}]]"`,
    `journal_title: ${quoteYaml(j.journal_title)}`,
    `journal_summary: ${quoteYaml(j.journal_summary)}`,
    `journal_tags: ${quoteYaml(j.journal_tags)}`,
    `host: ${quoteYaml(j.host)}`,
    `first_prompt_at: ${quoteYaml(j.first_prompt_at)}`,
  ]
}

/** Parse journal fields from raw frontmatter text; null unless journal_entry is present. Accepts the
 *  double-quoted form this module writes and the single-quoted / plain scalars Obsidian writes back
 *  after `property:set`, a UI edit or a Bases inline edit (cf. parseStateFromFrontmatter). */
function parseJournalFromFm(fm: string): SessionJournalFields | null {
  const get = (key: string): string | undefined => {
    // Double-quoted (quoteYaml): only `\\` is escaped
    const quoted = fm.match(new RegExp(`^${key}:[ \t]*"(.*)"[ \t]*$`, "m"))
    if (quoted) return quoted[1].replace(/\\\\/g, "\\")
    // Single-quoted (YAML): `''` is an escaped quote
    const single = fm.match(new RegExp(`^${key}:[ \t]*'(.*)'[ \t]*$`, "m"))
    if (single) return single[1].replace(/''/g, "'")
    // Plain scalar: no escapes
    const plain = fm.match(new RegExp(`^${key}:[ \t]*(.*?)[ \t]*$`, "m"))
    return plain ? plain[1] : undefined
  }
  const entry = get("journal_entry")?.match(/^\[\[([^|\]]+)(?:\|[^\]]*)?\]\]$/)
  if (!entry) return null
  return {
    journal_entry: entry[1],
    journal_title: get("journal_title") ?? "",
    journal_summary: get("journal_summary") ?? "",
    journal_tags: get("journal_tags") ?? "",
    host: get("host") ?? "",
    first_prompt_at: get("first_prompt_at") ?? "",
  }
}

/** Normalise CRLF line endings to LF so the LF-based frontmatter/body parsers also read CRLF docs. */
function toLf(content: string): string {
  return content.replace(/\r\n/g, "\n")
}

/** Read the journal-entry record from a session document's frontmatter (CRLF-tolerant); null when journal_entry is absent. */
export function parseSessionJournalFields(content: string): SessionJournalFields | null {
  const fmMatch = toLf(content).match(/^---\n([\s\S]*?)\n---/)
  return fmMatch ? parseJournalFromFm(fmMatch[1]) : null
}

/** Format the session-doc frontmatter header lines (type, id, project, started/date, normalized model + context_window, cc_version or harness/oc_version, mode). */
function formatSessionFmLines(f: SessionFmFields): string[] {
  const lines: string[] = []
  lines.push("type: session")
  lines.push(`session_id: "${f.sessionId}"`)
  if (f.project) lines.push(`project: "${f.project}"`)
  if (f.started) {
    lines.push(`started: "${f.started}"`)
    lines.push(`date: ${f.started.slice(0, 10)}`)
  }
  if (f.model) {
    lines.push(`model: "${normalizeModelId(f.model)}"`)
    const cap = f.contextWindow ?? parseModelContextCap(f.model)
    if (cap) lines.push(`context_window: ${cap}`)
  }
  if (f.harness === "opencode") {
    lines.push("harness: opencode")
    if (f.ocVersion) lines.push(`oc_version: "${f.ocVersion}"`)
  } else if (f.ccVersion) {
    lines.push(`cc_version: "${f.ccVersion}"`)
  }
  lines.push(`mode: ${f.mode}`)
  if (f.journal) lines.push(...formatJournalLines(f.journal))
  return lines
}

/** Parse a YAML list of wikilinks from session document frontmatter. */
function parseWikilinks(fm: string, key: string): SessionLink[] {
  const section = fm.match(new RegExp(`^${key}:\\n((?:\\s+-\\s+.+\\n?)*)`, "m"))
  if (!section) return []
  const links: SessionLink[] = []
  for (const line of section[1].split("\n")) {
    const match = line.match(/\[\[([^|]+)\|([^\]]+)\]\]/)
    if (match) links.push({ path: match[1], title: match[2] })
  }
  return links
}

/** Merge new links into existing ones, deduplicating by path. */
function mergeLinks(existing: SessionLink[], incoming: SessionLink[]): SessionLink[] {
  const seen = new Set(existing.map((l) => l.path))
  const result = [...existing]
  for (const link of incoming) {
    if (!seen.has(link.path)) {
      result.push(link)
      seen.add(link.path)
    }
  }
  return result
}

/** Format a list of wikilinks as YAML frontmatter lines. */
function formatLinksYaml(key: string, links: SessionLink[]): string {
  if (links.length === 0) return ""
  const items = links.map((l) => `  - "[[${l.path}|${l.title.replace(/"/g, "'")}]]"`)
  return `${key}:\n${items.join("\n")}`
}

/** Extract the body content after the frontmatter closing `---`. */
function parseBody(content: string): string {
  const match = content.match(/^---\n[\s\S]*?\n---\n([\s\S]*)$/)
  return match ? match[1] : ""
}

/** Extract existing event entries from the `## Events` section of the body. Each entry may span multiple lines (e.g. prompt code fences, stop message markdown). A new entry starts with `### ` (or legacy `- ` for backwards compatibility); all lines between entries are grouped with the preceding entry. */
function parseEventLines(body: string): string[] {
  const eventsMatch = body.match(/## Events\n\n([\s\S]*)$/)
  if (!eventsMatch) return []

  const entries: string[] = []
  for (const line of eventsMatch[1].split("\n")) {
    if (line.startsWith("### ") || line.startsWith("- ")) {
      entries.push(line)
    } else if (entries.length > 0) {
      // Continuation line (including blank lines) — append to current entry
      entries[entries.length - 1] += `\n${line}`
    }
  }
  return entries.map((e) => e.trimEnd())
}

/** Create a new session document in the vault. Returns the doc path on success, null on failure or if already exists. Caller must check session.enabled before calling. */
export function createSessionDoc(opts: CreateSessionDocOpts): string | null {
  const projectSlug = toSlug(opts.project || FALLBACK_PROJECT)
  const docPath = resolveSessionDocPath(opts.session.path, opts.sessionId, projectSlug, opts.vault)

  // Don't overwrite an existing doc (e.g. on session restart)
  const existing = readVaultNote(docPath, opts.vault)
  if (existing) return null

  const content = buildNewSessionDocContent(opts)
  const result = createVaultNote(docPath, content, opts.vault)
  return result.success ? docPath : null
}

/** Async mirror of createSessionDoc for the OpenCode plugin: awaited, timeout-bounded CLI calls and no sync spawn. Returns the doc path on success, the existing doc's path (unchanged, nothing written) if it already exists, and null on failure. Unlike the sync Claude variant, an existing doc yields its path so the caller can store and link it. */
export async function createSessionDocAsync(opts: CreateSessionDocOpts): Promise<string | null> {
  const projectSlug = toSlug(opts.project || FALLBACK_PROJECT)
  const docPath = await resolveSessionDocPathAsync(
    opts.session.path,
    opts.sessionId,
    projectSlug,
    opts.vault,
  )
  const existing = await readVaultNoteAsync(docPath, opts.vault)
  if (existing) return docPath

  const result = await createVaultNoteAsync(docPath, buildNewSessionDocContent(opts), opts.vault)
  return result.success ? docPath : null
}

/** Build the initial session-doc content: frontmatter plus the `start` event. */
function buildNewSessionDocContent(opts: CreateSessionDocOpts): string {
  const fmLines = formatSessionFmLines({
    sessionId: opts.sessionId,
    project: opts.project,
    started: opts.started,
    model: opts.model,
    ccVersion: opts.ccVersion,
    harness: opts.harness,
    ocVersion: opts.ocVersion,
    mode: "normal",
  })
  const startEvent: SessionEvent = { ts: opts.started, type: "start" }
  return `---\n${fmLines.join("\n")}\n---\n# Session Log\n\n## Events\n\n${formatEventLine(startEvent)}\n`
}

/** Create or update a session document in the vault, accumulating back-links to plans, summaries, and tool notes. Caller must check session.enabled before calling. */
export function upsertSessionDoc(opts: UpsertSessionDocOpts): boolean {
  const projectSlug = toSlug(opts.project || FALLBACK_PROJECT)
  const docPath =
    opts.sessionDocPath ??
    resolveSessionDocPath(opts.session.path, opts.sessionId, projectSlug, opts.vault)

  // Read existing document to merge links and events
  const existingContent = readVaultNote(docPath, opts.vault)
  const ex = existingContent ? parseSessionDoc(existingContent) : null

  // Merge incoming links with existing
  const plans = mergeLinks(ex?.plans ?? [], opts.plans ?? [])
  const summaries = mergeLinks(ex?.summaries ?? [], opts.summaries ?? [])
  const toolsStats = mergeLinks(ex?.toolsStats ?? [], opts.toolsStats ?? [])
  const toolsLogs = mergeLinks(ex?.toolsLogs ?? [], opts.toolsLogs ?? [])
  const activities = mergeLinks(ex?.activities ?? [], opts.activities ?? [])

  const project = opts.project ?? ex?.project
  const mode = opts.mode ?? ex?.mode ?? "normal"

  // Build frontmatter
  const fmLines = formatSessionFmLines({
    sessionId: opts.sessionId,
    project,
    started: ex?.started,
    model: ex?.model,
    contextWindow: ex?.contextWindow,
    ccVersion: ex?.ccVersion,
    harness: ex?.harness,
    ocVersion: ex?.ocVersion,
    mode,
    journal: opts.journal ?? ex?.journal ?? undefined,
  })

  const linkSections = [
    formatLinksYaml("plans", plans),
    formatLinksYaml("summaries", summaries),
    formatLinksYaml("tools_stats", toolsStats),
    formatLinksYaml("tools_logs", toolsLogs),
    formatLinksYaml("activities", activities),
  ].filter(Boolean)

  if (linkSections.length > 0) {
    fmLines.push(linkSections.join("\n"))
  }

  // Merge events: existing lines + new events formatted as lines
  const newEventLines = (opts.events ?? []).map(formatEventLine)
  const allEventLines = [...(ex?.eventLines ?? []), ...newEventLines]

  const eventsSection = allEventLines.length > 0 ? `${allEventLines.join("\n\n")}\n` : ""
  const content = `---\n${fmLines.join("\n")}\n---\n# Session Log\n\n## Events\n\n${eventsSection}`

  return createVaultNote(docPath, content, opts.vault).success
}

/** Create or update a session document with awaited, timeout-bounded CLI calls. */
export async function upsertSessionDocAsync(opts: UpsertSessionDocOpts): Promise<boolean> {
  const projectSlug = toSlug(opts.project || FALLBACK_PROJECT)
  const docPath =
    opts.sessionDocPath !== undefined
      ? opts.sessionDocPath.replace(/\.md$/, "")
      : await resolveSessionDocPathAsync(opts.session.path, opts.sessionId, projectSlug, opts.vault)
  const existingContent = await readVaultNoteAsync(docPath, opts.vault)
  const ex = existingContent ? parseSessionDoc(existingContent) : null
  const plans = mergeLinks(ex?.plans ?? [], opts.plans ?? [])
  const summaries = mergeLinks(ex?.summaries ?? [], opts.summaries ?? [])
  const toolsStats = mergeLinks(ex?.toolsStats ?? [], opts.toolsStats ?? [])
  const toolsLogs = mergeLinks(ex?.toolsLogs ?? [], opts.toolsLogs ?? [])
  const activities = mergeLinks(ex?.activities ?? [], opts.activities ?? [])
  const fmLines = formatSessionFmLines({
    sessionId: opts.sessionId,
    project: opts.project ?? ex?.project,
    started: ex?.started,
    model: ex?.model,
    contextWindow: ex?.contextWindow,
    ccVersion: ex?.ccVersion,
    harness: ex?.harness,
    ocVersion: ex?.ocVersion,
    mode: opts.mode ?? ex?.mode ?? "normal",
    journal: opts.journal ?? ex?.journal ?? undefined,
  })
  const linkSections = [
    formatLinksYaml("plans", plans),
    formatLinksYaml("summaries", summaries),
    formatLinksYaml("tools_stats", toolsStats),
    formatLinksYaml("tools_logs", toolsLogs),
    formatLinksYaml("activities", activities),
  ].filter(Boolean)
  if (linkSections.length > 0) fmLines.push(linkSections.join("\n"))
  const newEventLines = (opts.events ?? []).map(formatEventLine)
  const allEventLines = [...(ex?.eventLines ?? []), ...newEventLines]
  const eventsSection = allEventLines.length > 0 ? `${allEventLines.join("\n\n")}\n` : ""
  const content = `---\n${fmLines.join("\n")}\n---\n# Session Log\n\n## Events\n\n${eventsSection}`
  return (await createVaultNoteAsync(docPath, content, opts.vault)).success
}

/** Options for relocating a session document to a different project folder. */
export interface RelocateSessionDocOpts {
  oldDocPath: string
  newProject: string
  session: SessionConfig
  vault?: string
}

/** Parse frontmatter metadata fields from raw frontmatter text. */
function parseFrontmatterMeta(fm: string): {
  project?: string
  started?: string
  model?: string
  contextWindow?: number
  ccVersion?: string
  harness?: HarnessName
  ocVersion?: string
  mode?: string
} {
  const get = (key: string) => {
    const m = fm.match(new RegExp(`^${key}:\\s*"?([^"\\n]+)"?`, "m"))
    return m ? m[1].trim() : undefined
  }
  const rawContextWindow = get("context_window")
  const contextWindow = rawContextWindow ? parseInt(rawContextWindow, 10) : Number.NaN
  return {
    project: get("project"),
    started: get("started"),
    model: get("model"),
    contextWindow: Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : undefined,
    ccVersion: get("cc_version"),
    harness: get("harness") === "opencode" ? "opencode" : undefined,
    ocVersion: get("oc_version"),
    mode: get("mode"),
  }
}

/** Parse all structured data from a session document (CRLF docs are read as LF). */
function parseSessionDoc(raw: string) {
  const content = toLf(raw)
  const fmMatch = content.match(/^---\n([\s\S]*?)\n---/)
  const fm = fmMatch ? fmMatch[1] : ""
  const meta = parseFrontmatterMeta(fm)
  const body = parseBody(content)
  return {
    ...meta,
    journal: parseJournalFromFm(fm),
    plans: parseWikilinks(fm, "plans"),
    summaries: parseWikilinks(fm, "summaries"),
    toolsStats: parseWikilinks(fm, "tools_stats"),
    toolsLogs: parseWikilinks(fm, "tools_logs"),
    activities: parseWikilinks(fm, "activities"),
    eventLines: parseEventLines(body),
  }
}

/** Deduplicate event lines, preserving order. */
function dedupeEventLines(lines: string[]): string[] {
  const seen = new Set<string>()
  return lines.filter((line) => {
    if (seen.has(line)) return false
    seen.add(line)
    return true
  })
}

/** Move a session document from one project folder to another, merging with any existing doc at the target. Returns the new doc path on success, null on failure. */
export function relocateSessionDoc(opts: RelocateSessionDocOpts): string | null {
  const oldContent = readVaultNote(opts.oldDocPath, opts.vault)
  if (!oldContent) return null

  const idMatch = oldContent.match(/^session_id:\s*"?([^"\n]+)"?/m)
  if (!idMatch) return null
  const sessionId = idMatch[1].trim()

  const newProjectSlug = toSlug(opts.newProject)
  const newDocPath = resolveSessionDocPath(opts.session.path, sessionId, newProjectSlug, opts.vault)

  // Parse old doc
  const old = parseSessionDoc(oldContent)

  // Check if a doc already exists at the target (created by another hook that knew the project)
  const targetContent = readVaultNote(newDocPath, opts.vault)
  const target = targetContent ? parseSessionDoc(targetContent) : null

  // Merge: prefer target metadata when present (it was created with correct project context)
  const started = target?.started ?? old.started
  const model = target?.model ?? old.model
  const ccVersion = target?.ccVersion ?? old.ccVersion
  const harness = target?.harness ?? old.harness
  const ocVersion = target?.ocVersion ?? old.ocVersion
  const mode = target?.mode ?? old.mode ?? "normal"
  const plans = mergeLinks(target?.plans ?? [], old.plans)
  const summaries = mergeLinks(target?.summaries ?? [], old.summaries)
  const toolsStats = mergeLinks(target?.toolsStats ?? [], old.toolsStats)
  const toolsLogs = mergeLinks(target?.toolsLogs ?? [], old.toolsLogs)
  const activities = mergeLinks(target?.activities ?? [], old.activities)
  const eventLines = dedupeEventLines([...(target?.eventLines ?? []), ...old.eventLines])

  // Build merged content
  const fmLines = formatSessionFmLines({
    sessionId,
    project: opts.newProject,
    started,
    model,
    contextWindow: target?.contextWindow ?? old.contextWindow,
    ccVersion,
    harness,
    ocVersion,
    mode,
    journal: target?.journal ?? old.journal ?? undefined,
  })

  const linkSections = [
    formatLinksYaml("plans", plans),
    formatLinksYaml("summaries", summaries),
    formatLinksYaml("tools_stats", toolsStats),
    formatLinksYaml("tools_logs", toolsLogs),
    formatLinksYaml("activities", activities),
  ].filter(Boolean)

  if (linkSections.length > 0) {
    fmLines.push(linkSections.join("\n"))
  }

  const eventsSection = eventLines.length > 0 ? `${eventLines.join("\n\n")}\n` : ""
  const content = `---\n${fmLines.join("\n")}\n---\n# Session Log\n\n## Events\n\n${eventsSection}`

  const result = createVaultNote(newDocPath, content, opts.vault)
  if (!result.success) return null

  // Update session: property in all documents that reference this session
  const allLinks = [...plans, ...summaries, ...toolsStats, ...toolsLogs, ...activities]
  if (allLinks.length > 0) {
    updateSessionBacklinks(newDocPath, sessionId, allLinks, opts.vault)
  }

  // Delete the old doc
  runObsidian(["delete", `path=${ensureMdExt(opts.oldDocPath)}`, "permanent"], opts.vault)

  return newDocPath
}

/** Update the `session:` frontmatter property on all documents that a session doc links to. */
function updateSessionBacklinks(
  newDocPath: string,
  sessionId: string,
  allLinks: SessionLink[],
  vault?: string,
): void {
  const sessionWikilink = `[[${newDocPath}|${shortSessionId(sessionId)}]]`
  for (const link of allLinks) {
    setVaultProperty(link.path, "session", sessionWikilink, "text", vault)
  }
}

/** Remove the `session:` frontmatter property from all documents that a session doc links to. */
export function removeSessionBacklinks(allLinks: SessionLink[], vault?: string): void {
  for (const link of allLinks) {
    removeVaultProperty(link.path, "session", vault)
  }
}

/** Options for ensuring a session document is relocated to the correct project folder. */
export interface EnsureSessionRelocatedOpts {
  sessionId: string
  cachedDocPath: string | undefined
  project: string | undefined
  session: SessionConfig
  sessionEnabled: boolean
  vault?: string
}

/** Check if a cached session doc is under no-project and relocate if project is now known. When cachedDocPath is missing, discovers the session doc in the vault. Returns the (possibly updated) doc path. Updates the hint file on success. */
export function ensureSessionRelocated(opts: EnsureSessionRelocatedOpts): string | undefined {
  const { cachedDocPath, project, sessionId } = opts

  // When no cached path, discover the session doc in the vault
  if (!cachedDocPath) {
    if (!project) {
      // No project and no cached path — pre-compute a path if sessions are enabled
      if (!opts.sessionEnabled) return undefined
      const path = resolveSessionDocPath(
        opts.session.path,
        sessionId,
        FALLBACK_PROJECT_SLUG,
        opts.vault,
      )
      updateHintPath(sessionId, path)
      return path
    }
    const projectSlug = toSlug(project)
    const discovered = findSessionDoc(opts.session.path, sessionId, projectSlug, opts.vault)
    if (discovered) {
      updateHintPath(sessionId, discovered)
      return discovered
    }
    // Also check no-project in case it was created there
    const noProjectDoc = findSessionDoc(
      opts.session.path,
      sessionId,
      FALLBACK_PROJECT_SLUG,
      opts.vault,
    )
    if (noProjectDoc) {
      // Found under no-project — relocate it
      const newPath = relocateSessionDoc({
        oldDocPath: noProjectDoc,
        newProject: project,
        session: opts.session,
        vault: opts.vault,
      })
      const resolved = newPath ?? noProjectDoc
      updateHintPath(sessionId, resolved)
      return resolved
    }
    // No existing doc found — pre-compute a path if sessions are enabled
    if (!opts.sessionEnabled) return undefined
    const path = resolveSessionDocPath(opts.session.path, sessionId, projectSlug, opts.vault)
    updateHintPath(sessionId, path)
    return path
  }

  if (!cachedDocPath.includes(`/${FALLBACK_PROJECT_SLUG}/`)) return cachedDocPath
  if (!project) return cachedDocPath

  const newPath = relocateSessionDoc({
    oldDocPath: cachedDocPath,
    newProject: project,
    session: opts.session,
    vault: opts.vault,
  })
  if (!newPath) return cachedDocPath

  updateHintPath(sessionId, newPath)
  return newPath
}

/** Update the session_doc_path in the hint file. */
function updateHintPath(sessionId: string, docPath: string): void {
  updateContextHint(sessionId, { session_doc_path: docPath })
}

/** Find an existing session doc by scanning a project directory. Returns the vault-relative path if found, null otherwise. */
function findSessionDoc(
  sessionPath: string,
  sessionId: string,
  projectSlug: string,
  vault?: string,
): string | null {
  const firstSegment = sessionId.split("-")[0]
  const vaultPath = getVaultPath(vault)
  if (!vaultPath) return null
  const projectDir = join(vaultPath, sessionPath, projectSlug)
  let entries: string[]
  try {
    entries = readdirSync(projectDir)
  } catch {
    return null
  }
  for (const entry of entries) {
    const name = entry.replace(/\.md$/, "")
    if (COUNTER_PREFIX_RE.test(name) && name.endsWith(firstSegment)) {
      return `${sessionPath}/${projectSlug}/${name}`
    }
  }
  return null
}

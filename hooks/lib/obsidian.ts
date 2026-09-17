// obsidian.ts — Obsidian CLI & vault operations

import { type DateParts, formatDatePath, getDatePartsFor } from "./dates.ts"
import { PLAN_DIR_PATTERN } from "./path-style.ts"
import { appendRevisionToCallout } from "./session-state.ts"
import { ensureMdExt, escapeForObsidianAppend, formatJournalCallout, mergeTags } from "./text.ts"
import type { Config } from "./types.ts"

/** Execute the Obsidian CLI with the given arguments, optionally scoped to a vault. */
export function runObsidian(
  args: string[],
  vault?: string,
): { stdout: string; stderr: string; exitCode: number } {
  try {
    const cmd = vault ? ["obsidian", `vault=${vault}`, ...args] : ["obsidian", ...args]
    const result = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" })
    const stdout = result.stdout.toString().trim()
    const stderr = result.stderr.toString().trim()
    // Obsidian CLI returns exitCode 0 even on errors — detect via stdout
    const exitCode = result.exitCode !== 0 || stdout.startsWith("Error:") ? 1 : 0
    return { stdout, stderr, exitCode }
  } catch {
    return { stdout: "", stderr: "", exitCode: 1 }
  }
}

/** Default per-call watchdog for runObsidianAsync. */
const OBSIDIAN_ASYNC_TIMEOUT_MS = 15_000

/** Async variant of runObsidian for concurrent batch operations (e.g. the
 *  frontmatter backfill's worker pool). Same error detection semantics, plus
 *  a per-call watchdog: a CLI invocation that produces no result within the
 *  timeout is killed and reported as a failure instead of hanging the pool. */
export async function runObsidianAsync(
  args: string[],
  vault?: string,
  timeoutMs: number = OBSIDIAN_ASYNC_TIMEOUT_MS,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  try {
    const cmd = vault ? ["obsidian", `vault=${vault}`, ...args] : ["obsidian", ...args]
    const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    let timer: ReturnType<typeof setTimeout> | undefined
    const watchdog = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        proc.kill()
        resolve("timeout")
      }, timeoutMs)
    })
    const completion = Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    const result = await Promise.race([completion, watchdog])
    clearTimeout(timer)
    if (result === "timeout") {
      return { stdout: "", stderr: `timed out after ${timeoutMs}ms`, exitCode: 1 }
    }
    const [stdoutRaw, stderrRaw, rawExit] = result
    const stdout = stdoutRaw.trim()
    const stderr = stderrRaw.trim()
    const exitCode = rawExit !== 0 || stdout.startsWith("Error:") ? 1 : 0
    return { stdout, stderr, exitCode }
  } catch {
    return { stdout: "", stderr: "", exitCode: 1 }
  }
}

/** Create or replace a note in the vault via the Obsidian CLI.
 *  Uses the `overwrite` flag to atomically replace existing files without
 *  triggering Obsidian's auto-link-update (which corrupts wikilinks). */
export function createVaultNote(
  path: string,
  content: string,
  vault?: string,
): { success: boolean; exitCode: number; stdout: string; stderr: string } {
  // Note: Bun.spawnSync passes args directly (no shell), so real newlines work.
  // Escaping to literal \n causes Obsidian CLI to crash (exit 255) on Windows.
  const result = runObsidian(
    ["create", `path=${path}`, `content=${content}`, "overwrite", "silent"],
    vault,
  )
  return {
    success: result.exitCode === 0,
    exitCode: result.exitCode,
    stdout: result.stdout,
    stderr: result.stderr,
  }
}

/** List immediate child folder names under a vault folder. */
export function listVaultFolders(folderRel: string, vault?: string): string[] {
  const result = runObsidian(["folders", `folder=${folderRel}`], vault)
  if (result.exitCode !== 0) return []
  const prefix = `${folderRel}/`
  const depth = folderRel.split("/").length + 1
  return result.stdout
    .split("\n")
    .filter((line) => {
      if (!line?.startsWith(prefix)) return false
      return line.split("/").length === depth
    })
    .map((line) => line.slice(prefix.length))
}

/** List every folder beneath a vault folder, recursively, as vault-relative
 *  paths. The CLI's `folders` command already returns the full descendant tree,
 *  so one invocation replaces a recursive directory walk. */
export function listVaultFoldersRecursive(folderRel: string, vault?: string): string[] {
  const result = runObsidian(["folders", `folder=${folderRel}`], vault)
  if (result.exitCode !== 0) return []
  const prefix = `${folderRel}/`
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith(prefix))
}

/** Return the next plan counter for a vault-relative date directory by
 *  scanning existing `NNN-slug` subfolders via the Obsidian CLI.
 *  Returns 1 when the folder doesn't exist or contains no numbered entries. */
export function nextCounter(dateDirRel: string, vault?: string): number {
  const entries = listVaultFolders(dateDirRel, vault)
  let max = 0
  for (const entry of entries) {
    const match = entry.match(PLAN_DIR_PATTERN)
    if (match) {
      const num = parseInt(match[1], 10)
      if (num > max) max = num
    }
  }
  return max + 1
}

/** List immediate child file names under a vault folder (non-recursive). */
export function listVaultFiles(folderRel: string, vault?: string): string[] {
  const result = runObsidian(["files", `folder=${folderRel}`], vault)
  if (result.exitCode !== 0) return []
  const prefix = `${folderRel}/`
  return result.stdout
    .split("\n")
    .filter((line) => {
      if (!line?.startsWith(prefix)) return false
      const rest = line.slice(prefix.length)
      return !rest.includes("/")
    })
    .map((line) => line.slice(prefix.length))
}

/** Check if a folder exists in the vault. */
export function vaultFolderExists(folderRel: string, vault?: string): boolean {
  const result = runObsidian(["folder", `path=${folderRel}`], vault)
  return result.exitCode === 0
}

/** Check if a file exists in the vault. */
export function vaultFileExists(pathRel: string, vault?: string): boolean {
  const result = runObsidian(["file", `path=${pathRel}`], vault)
  return result.exitCode === 0
}

/** Read the full content of a vault note via the Obsidian CLI. Returns null if the file doesn't exist or the CLI fails. */
export function readVaultNote(pathRel: string, vault?: string): string | null {
  const pathWithExt = ensureMdExt(pathRel)
  const result = runObsidian(["read", `path=${pathWithExt}`], vault)
  if (result.exitCode !== 0) return null
  return result.stdout || null
}

/** Verify the configured vault is reachable through the Obsidian CLI.
 *
 *  Replaces the old `getVaultPath() !== null` precondition. Note that an unknown
 *  vault name makes the CLI print `Vault not found.` — which does *not* carry the
 *  `Error:` prefix that `runObsidian` detects — so it is matched explicitly. */
export function vaultIsAccessible(vault?: string): boolean {
  const result = runObsidian(["vault", "info=name"], vault)
  if (result.exitCode !== 0) return false
  const out = result.stdout
  return out.length > 0 && !/not found\.?$/i.test(out)
}

/** Read a vault note **without** trimming surrounding whitespace.
 *
 *  `runObsidian` trims its stdout, which silently discards a note's trailing
 *  newlines. That is harmless when the content is only parsed, but lossy for
 *  read-modify-write cycles (journal callout appends, frontmatter backfill),
 *  which would strip trailing blank lines on every rewrite. Use this whenever
 *  the content read back will be written to the vault again.
 *
 *  Returns null if the note doesn't exist or the CLI fails. */
export function readVaultNoteRaw(pathRel: string, vault?: string): string | null {
  try {
    const pathWithExt = ensureMdExt(pathRel)
    const cmd = vault
      ? ["obsidian", `vault=${vault}`, "read", `path=${pathWithExt}`]
      : ["obsidian", "read", `path=${pathWithExt}`]
    const result = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" })
    const stdout = result.stdout.toString()
    // The CLI exits 0 even on errors — detect via the stdout prefix (see runObsidian).
    if (result.exitCode !== 0 || stdout.trimStart().startsWith("Error:")) return null
    return stdout
  } catch {
    return null
  }
}

/** Async variant of readVaultNoteRaw, for concurrent batch reads (the frontmatter
 *  backfill's worker pool). Same untrimmed semantics and error detection. */
export async function readVaultNoteRawAsync(
  pathRel: string,
  vault?: string,
  timeoutMs: number = OBSIDIAN_ASYNC_TIMEOUT_MS,
): Promise<string | null> {
  try {
    const pathWithExt = ensureMdExt(pathRel)
    const cmd = vault
      ? ["obsidian", `vault=${vault}`, "read", `path=${pathWithExt}`]
      : ["obsidian", "read", `path=${pathWithExt}`]
    const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    let timer: ReturnType<typeof setTimeout> | undefined
    const watchdog = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        proc.kill()
        resolve("timeout")
      }, timeoutMs)
    })
    const completion = Promise.all([new Response(proc.stdout).text(), proc.exited])
    const result = await Promise.race([completion, watchdog])
    clearTimeout(timer)
    if (result === "timeout") return null
    const [stdout, rawExit] = result
    if (rawExit !== 0 || stdout.trimStart().startsWith("Error:")) return null
    return stdout
  } catch {
    return null
  }
}

/** List files anywhere beneath a vault folder, recursively, as vault-relative
 *  paths. The CLI's `files` command already returns the full descendant tree,
 *  so one invocation replaces a recursive directory walk. Pass `ext` to filter
 *  by extension (without the leading dot). */
export function listVaultFilesRecursive(folderRel: string, vault?: string, ext?: string): string[] {
  const args = ext
    ? ["files", `folder=${folderRel}`, `ext=${ext}`]
    : ["files", `folder=${folderRel}`]
  const result = runObsidian(args, vault)
  if (result.exitCode !== 0) return []
  const prefix = `${folderRel}/`
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith(prefix))
}

/** List markdown files anywhere beneath a vault folder, recursively, as
 *  vault-relative paths. */
export function listVaultMarkdownFiles(folderRel: string, vault?: string): string[] {
  return listVaultFilesRecursive(folderRel, vault, "md")
}

/** Metadata for a vault file, as reported by the CLI's `file` command. */
export interface VaultFileInfo {
  /** Vault-relative path. */
  path: string
  /** File name without extension. */
  name: string
  /** File extension without the leading dot. */
  extension: string
  /** Size in bytes. */
  size: number
  /** Creation time in epoch milliseconds. */
  created: number
  /** Last modification time in epoch milliseconds. */
  modified: number
}

/** Read a vault file's metadata (size and timestamps) via the Obsidian CLI —
 *  the CLI-only replacement for `statSync`. Returns null when the file doesn't
 *  exist or the output cannot be parsed. */
export function vaultFileInfo(pathRel: string, vault?: string): VaultFileInfo | null {
  const result = runObsidian(["file", `path=${pathRel}`], vault)
  if (result.exitCode !== 0) return null
  const fields = new Map<string, string>()
  for (const line of result.stdout.split("\n")) {
    const tab = line.indexOf("\t")
    if (tab === -1) continue
    fields.set(line.slice(0, tab).trim(), line.slice(tab + 1).trim())
  }
  const path = fields.get("path")
  if (!path) return null
  const num = (key: string): number => {
    const parsed = parseInt(fields.get(key) ?? "", 10)
    return Number.isNaN(parsed) ? 0 : parsed
  }
  return {
    path,
    name: fields.get("name") ?? "",
    extension: fields.get("extension") ?? "",
    size: num("size"),
    created: num("created"),
    modified: num("modified"),
  }
}

/** Read a single frontmatter property from a vault note. Returns null on failure or if the property doesn't exist. */
export function readVaultProperty(pathRel: string, name: string, vault?: string): string | null {
  const pathWithExt = ensureMdExt(pathRel)
  const result = runObsidian(["property:read", `name=${name}`, `path=${pathWithExt}`], vault)
  if (result.exitCode !== 0) return null
  return result.stdout || null
}

/** Set a single frontmatter property on a vault note via the Obsidian CLI. Returns true on success. */
export function setVaultProperty(
  pathRel: string,
  name: string,
  value: string,
  type: string,
  vault?: string,
): boolean {
  const pathWithExt = ensureMdExt(pathRel)
  const result = runObsidian(
    ["property:set", `name=${name}`, `value=${value}`, `type=${type}`, `path=${pathWithExt}`],
    vault,
  )
  return result.exitCode === 0
}

/** Remove a frontmatter property from a vault note via the Obsidian CLI. Returns true on success. */
export function removeVaultProperty(pathRel: string, name: string, vault?: string): boolean {
  const pathWithExt = ensureMdExt(pathRel)
  const result = runObsidian(["property:remove", `name=${name}`, `path=${pathWithExt}`], vault)
  return result.exitCode === 0
}

/** Ensure a vault directory exists by creating and deleting a placeholder file.
 *  The Obsidian CLI `create` command creates parent directories automatically. */
export function ensureVaultDir(dirRel: string, vault?: string): void {
  const placeholder = `${dirRel}/placeholder.md`
  runObsidian(["create", `path=${placeholder}`, "content=placeholder", "silent"], vault)
  runObsidian(["delete", `path=${placeholder}`, "permanent"], vault)
}

/** Read existing tags from a daily note and merge in new ones, deduplicating. */
export function mergeTagsOnDailyNote(newTags: string, journalPath: string, vault?: string): void {
  if (!journalPath) return
  const existingRaw = readVaultProperty(journalPath, "tags", vault)
  const existingTags = existingRaw ? existingRaw.split("\n").filter((l) => l.trim()) : []
  const mergedTags = mergeTags(existingTags, newTags)
  if (!mergedTags) return
  setVaultProperty(journalPath, "tags", mergedTags, "list", vault)
}

/** Build the date directory path for plans using the configured scheme. */
export function getPlanDatePath(config: Config, dateParts: DateParts): string {
  return `${config.plan.path}/${formatDatePath(config.plan.date_scheme, dateParts)}`
}

/** Build the date directory path for skills using the configured scheme. */
export function getSkillDatePath(config: Config, dateParts: DateParts): string {
  return `${config.skills.path}/${formatDatePath(config.skills.date_scheme, dateParts)}`
}

/** Build the Obsidian vault path for the daily journal note on a given date. */
export function getJournalPathForDate(config: Config, date: Date): string {
  const parts = getDatePartsFor(date)
  return `${config.journal.path}/${formatDatePath(config.journal.date_scheme, parts)}`
}

/** Build the Obsidian vault path for today's daily journal note. */
export function getJournalPath(config: Config): string {
  return getJournalPathForDate(config, new Date())
}

/** Append content to a journal note, creating the note first if it doesn't exist. Content is escaped for the Obsidian CLI automatically. */
export function appendToJournal(content: string, journalPath: string, vault?: string): void {
  const pathWithExt = ensureMdExt(journalPath)
  const escaped = escapeForObsidianAppend(content)
  const result = runObsidian(["append", `path=${pathWithExt}`, `content=${escaped}`], vault)
  if (result.exitCode !== 0) {
    // File doesn't exist yet — create it, then append
    runObsidian(["create", `path=${pathWithExt}`, "content= "], vault)
    runObsidian(["append", `path=${pathWithExt}`, `content=${escaped}`], vault)
  }
}

/** Properties to set or update on the daily journal note frontmatter. */
export interface JournalFrontmatterProps {
  date: string
  day: string
  project: string
  tags: string
}

/** Set or update frontmatter properties on the daily journal note (date, day, plans count,
 *  projects list, tags). All properties are idempotent except the plans counter; pass
 *  `incrementPlans: false` on re-captures so an already-counted capture isn't counted again
 *  while the journal (possibly a new day's, created bare by a callout append) still gets
 *  its type/date/day/projects/tags. */
export function updateJournalFrontmatter(
  journalPath: string,
  props: JournalFrontmatterProps,
  vault?: string,
  opts?: { incrementPlans?: boolean },
): void {
  if (!journalPath) return

  // type, date, and day: idempotent set
  setVaultProperty(journalPath, "type", "journal", "text", vault)
  setVaultProperty(journalPath, "date", props.date, "date", vault)
  setVaultProperty(journalPath, "day", props.day, "text", vault)

  // plans: read current count, increment by 1
  if (opts?.incrementPlans !== false) {
    const plansRaw = readVaultProperty(journalPath, "plans", vault)
    const currentPlans = parseInt(plansRaw ?? "", 10) || 0
    setVaultProperty(journalPath, "plans", `${currentPlans + 1}`, "number", vault)
  }

  // projects: read current list, add project if not present
  if (props.project) {
    const projRaw = readVaultProperty(journalPath, "projects", vault)
    const existingProjects = projRaw ? projRaw.split("\n").filter((l) => l.trim()) : []
    if (!existingProjects.includes(props.project)) {
      const merged = [...existingProjects, props.project].join(",")
      setVaultProperty(journalPath, "projects", merged, "list", vault)
    }
  }

  // tags: delegate to existing mergeTagsOnDailyNote
  mergeTagsOnDailyNote(props.tags, journalPath, vault)
}

/** Try to append a revision to an existing callout in the journal; if the callout doesn't exist, create a new one via the Obsidian CLI. When `fallbackJournalPath` is provided, the fallback write targets that path instead of `journalPath` (used when the append target is a prior day's journal). */
export async function appendOrCreateCallout(
  title: string,
  revision: string,
  project: string,
  source: string,
  journalPath: string,
  vault?: string,
  fallbackJournalPath?: string,
): Promise<void> {
  const appended = await appendRevisionToCallout(title, revision, journalPath, vault)
  if (!appended) {
    const callout = formatJournalCallout(title, project, source, revision)
    appendToJournal(`\n\n${callout}`, fallbackJournalPath ?? journalPath, vault)
  }
}

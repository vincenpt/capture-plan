// session-journal-entry.ts — Stop-hook orchestrator for the per-session journal timeline entry

import { existsSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  countRealPrompts,
  extractFirstExchange,
  extractLaterTurnReply,
  extractModel,
  parseTranscript,
} from "../transcript.ts"
import {
  isSessionJournalEnabled,
  readContextHint,
  readContextHintFull,
  resolveHostLabel,
  type SessionSummary,
  summarizeSession,
  upsertContextHint,
} from "./config.ts"
import { getDatePartsFor } from "./dates.ts"
import {
  findCalloutBlock,
  formatEntryTimeLabel,
  formatSessionCallout,
  formatSessionMarker,
  mergeSessionIntoBlock,
  type SessionCalloutEntry,
} from "./journal-session.ts"
import {
  appendToJournal,
  createVaultNote,
  getJournalPathForDate,
  getVaultPath,
  readVaultNote,
  updateJournalFrontmatter,
} from "./obsidian.ts"
import {
  parseSessionJournalFields,
  type SessionJournalFields,
  upsertSessionDoc,
} from "./session-doc.ts"
import { debugLog, ensureMdExt, formatModelLabel, getDayName, shortSessionId } from "./text.ts"
import { type Config, IS_DEV_MODE, isDevSessionInPluginRepo, PLUGIN_ROOT } from "./types.ts"

const DEBUG_LOG = join(tmpdir(), "capture-done-debug.log")

/** Inputs for writing a session's journal entry from the Stop hook. */
export interface WriteSessionJournalEntryOpts {
  sessionId: string
  config: Config
  project: string
  cwd?: string
  /** Vault path of the session document (no .md); undefined when SessionStart never resolved one. */
  sessionDocPath: string | undefined
  transcriptPath: string | null
  /** `last_assistant_message` from the Stop payload: preferred as the reply while the session is on turn 1
   *  (the transcript can lag behind it); ignored once a second real prompt exists. */
  lastAssistantMessage?: string
  /** Vault filesystem root for reading the journal; resolved via the CLI when omitted, CLI `read` used when null. */
  vaultPath?: string | null
  now?: Date
}

/** Result of one writeSessionJournalEntry attempt (logged by the Stop hook). */
export type SessionJournalOutcome =
  | "disabled"
  | "already-written"
  | "no-doc"
  | "pending"
  | "failed"
  | "written"

/** Strip a trailing `.md` so paths match the extension-less vault-path convention. */
function stripMd(path: string): string {
  return path.replace(/\.md$/, "")
}

/** Parse an ISO timestamp; undefined when absent or invalid. */
function parseDate(iso: string | undefined): Date | undefined {
  if (!iso) return undefined
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? undefined : d
}

/** Read the journal's current content: direct filesystem read when the vault root is known, else the CLI. */
function readJournal(
  journalPath: string,
  vaultPath: string | null,
  vault: string | undefined,
): string | null {
  if (!vaultPath) return readVaultNote(journalPath, vault)
  const file = join(vaultPath, ensureMdExt(journalPath))
  return existsSync(file) ? readFileSync(file, "utf-8") : null
}

/** Write the entry into the journal: merge into a callout carrying this session's marker, else append a new
 *  `[!session]` callout. Returns false when the entry was already present (nothing written). */
function writeJournalEntry(
  entry: SessionCalloutEntry,
  journalPath: string,
  vaultPath: string | null,
  vault: string | undefined,
): boolean {
  const content = readJournal(journalPath, vaultPath, vault)
  // CRLF-tolerant split; a merge writes the journal back with LF line endings
  const lines = content?.split(/\r?\n/)
  const block = lines
    ? findCalloutBlock(lines, { marker: formatSessionMarker(entry.shortId) })
    : null
  // A header-only block (no meta line) cannot be merged into: treat it as not found.
  if (lines && block && block.metaIdx <= block.end) {
    const merged = mergeSessionIntoBlock(lines, block, entry)
    if (merged === lines) return false
    const result = createVaultNote(ensureMdExt(journalPath), merged.join("\n"), vault)
    if (!result.success) {
      throw new Error(`journal merge failed: stdout=${result.stdout} stderr=${result.stderr}`)
    }
    return true
  }
  // appendToJournal reports nothing: verify the new callout's marker actually landed (one more
  // occurrence than before), so a failed CLI append is never recorded in the session doc.
  const marker = formatSessionMarker(entry.shortId)
  const before = countOccurrences(content ?? "", marker)
  appendToJournal(`\n\n${formatSessionCallout(entry)}`, journalPath, vault)
  const after = countOccurrences(readJournal(journalPath, vaultPath, vault) ?? "", marker)
  if (after <= before) throw new Error(`journal append failed: ${journalPath}`)
  return true
}

/** Haiku session-summary failures tolerated before the entry is written with a fallback summary. */
const MAX_SUMMARY_ATTEMPTS = 3

/** Text-extraction summary used once Haiku has failed MAX_SUMMARY_ATTEMPTS times: whitespace-collapsed
 *  prompt (≤ 60 chars) as title, whitespace-collapsed reply (≤ 200 chars) as summary, no tags. */
function fallbackSessionSummary(prompt: string, reply: string): SessionSummary {
  const collapse = (s: string) => s.replace(/\s+/g, " ").trim()
  return {
    title: collapse(prompt).slice(0, 60),
    summary: collapse(reply).slice(0, 200),
    tags: "",
  }
}

/** Count non-overlapping occurrences of `needle` in `haystack`. */
function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

/** Write the session's journal timeline entry on its first completed turn (idempotent across Stops).
 *  Never throws: any error is logged and reported as `"failed"`, leaving the session doc unmarked so
 *  the next Stop retries. */
export async function writeSessionJournalEntry(
  o: WriteSessionJournalEntryOpts,
): Promise<SessionJournalOutcome> {
  try {
    const { config, sessionId } = o
    if (!isSessionJournalEnabled(config)) return "disabled"
    if (isDevSessionInPluginRepo(o.cwd, PLUGIN_ROOT, IS_DEV_MODE)) return "disabled"

    const hint = readContextHintFull(sessionId)
    if (hint?.journal_entry_written) return "already-written"

    const markWritten = () =>
      upsertContextHint(sessionId, { journal_entry_written: true }, { session_enabled: true })

    if (!o.sessionDocPath) return "no-doc"
    const doc = readVaultNote(o.sessionDocPath, config.vault)
    if (doc === null) return "no-doc"
    if (parseSessionJournalFields(doc) !== null) {
      markWritten()
      return "already-written"
    }

    if (!o.transcriptPath || !existsSync(o.transcriptPath)) return "pending"
    const entries = parseTranscript(o.transcriptPath)
    const exchange = extractFirstExchange(entries)
    if (!exchange) return "pending"
    // Fast path: on turn 1 the Stop payload's last_assistant_message is turn 1's final reply, and the
    // transcript may still lag behind it. Later Stops answer later prompts, so use the transcript.
    const isTurnOne = countRealPrompts(entries, 2) < 2
    let reply = (isTurnOne ? o.lastAssistantMessage?.trim() : "") || exchange.reply.trim()
    // Turn 1 had no assistant text (interrupted): recover from the first later turn that has some.
    if (!reply) reply = extractLaterTurnReply(entries).trim()
    if (!reply) return "pending"

    // Bounded retry: after MAX_SUMMARY_ATTEMPTS Haiku failures, stop calling it and use a fallback
    const attempts = hint?.journal_attempts ?? 0
    const summary =
      attempts >= MAX_SUMMARY_ATTEMPTS
        ? fallbackSessionSummary(exchange.prompt, reply)
        : await summarizeSession(exchange.prompt, reply)
    if (!summary) {
      upsertContextHint(sessionId, { journal_attempts: attempts + 1 }, { session_enabled: true })
      debugLog(
        `Session journal: summariser failed for ${sessionId} (attempt ${attempts + 1}/${MAX_SUMMARY_ATTEMPTS}), will retry\n`,
        DEBUG_LOG,
      )
      return "failed"
    }

    const now = o.now ?? new Date()
    const promptAt = parseDate(exchange.promptAt) ?? now
    const host = resolveHostLabel(config.session)
    const model = extractModel(entries)
    const journalPath = stripMd(getJournalPathForDate(config, now))
    const entry: SessionCalloutEntry = {
      shortId: shortSessionId(sessionId),
      title: summary.title || exchange.prompt.slice(0, 60),
      summary: summary.summary,
      tags: summary.tags,
      host,
      project: o.project,
      modelLabel: formatModelLabel(
        model === "unknown" ? undefined : model,
        readContextHint(sessionId).context_cap,
      ),
      sessionDocPath: stripMd(o.sessionDocPath),
      timeLabel: formatEntryTimeLabel(promptAt, now),
    }

    const vaultPath = o.vaultPath !== undefined ? o.vaultPath : getVaultPath(config.vault)
    const isNew = writeJournalEntry(entry, journalPath, vaultPath, config.vault)

    const journal: SessionJournalFields = {
      journal_entry: journalPath,
      journal_title: entry.title,
      journal_summary: entry.summary,
      journal_tags: entry.tags,
      host,
      first_prompt_at: promptAt.toISOString(),
    }
    const docOk = upsertSessionDoc({
      sessionId,
      session: config.session,
      vault: config.vault,
      sessionDocPath: o.sessionDocPath,
      journal,
    })

    const { dateKey } = getDatePartsFor(now)
    updateJournalFrontmatter(
      journalPath,
      { date: dateKey, day: getDayName(now), project: o.project, tags: entry.tags },
      config.vault,
      { incrementPlans: false, incrementSessions: isNew },
    )

    if (!docOk) {
      // The journal entry carries the marker, so a retry merges idempotently instead of duplicating.
      debugLog(`Session journal: failed to mark session doc ${o.sessionDocPath}\n`, DEBUG_LOG)
      return "failed"
    }
    markWritten()
    debugLog(`Session journal entry written -> ${journalPath} (${entry.shortId})\n`, DEBUG_LOG)
    return "written"
  } catch (err) {
    debugLog(`Session journal entry error: ${err}\n`, DEBUG_LOG)
    return "failed"
  }
}

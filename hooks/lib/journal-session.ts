// journal-session.ts — Pure helpers for session callouts in the daily journal

import { formatAmPm } from "./dates.ts"
import { formatHashtags } from "./text.ts"

/** Data rendered into a session journal callout. */
export interface SessionCalloutEntry {
  shortId: string
  title: string
  summary: string
  tags: string
  host: string
  project: string
  modelLabel: string
  sessionDocPath: string
  timeLabel: string
}

/** Line span of one callout block in a journal (inclusive indices). */
export interface CalloutBlock {
  start: number
  metaIdx: number
  end: number
  type: string
  title: string
}

// `\r?` tolerates lines of a CRLF journal split on "\n" (`.` never matches `\r`)
const HEADER_RE = /^> \[!(\w+)\]\+ (.*)\r?$/
const MARKER_PREFIX = "%%session:"
const MARKER_STRIP_RE = /\s*%%session:[^%]*%%/g

/** Format the hidden session marker placed on a callout's meta line. */
export function formatSessionMarker(shortId: string): string {
  return `${MARKER_PREFIX}${shortId}%%`
}

/** Format a prompt time as AM/PM, prefixed with the date when it differs from the journal's day. */
export function formatEntryTimeLabel(promptAt: Date, journalDate: Date): string {
  const time = formatAmPm(promptAt.getHours(), promptAt.getMinutes())
  const sameDay =
    promptAt.getFullYear() === journalDate.getFullYear() &&
    promptAt.getMonth() === journalDate.getMonth() &&
    promptAt.getDate() === journalDate.getDate()
  if (sameDay) return time
  const mm = String(promptAt.getMonth() + 1).padStart(2, "0")
  const dd = String(promptAt.getDate()).padStart(2, "0")
  return `${promptAt.getFullYear()}-${mm}-${dd} ${time}`
}

function blockEnd(lines: string[], start: number): number {
  let end = start
  for (let i = start + 1; i < lines.length; i++) {
    if (!lines[i].startsWith(">")) break
    end = i
  }
  return end
}

/** Locate a callout block by session marker, falling back to a legacy `[!plan]` title match. */
export function findCalloutBlock(
  lines: string[],
  q: { marker?: string; title?: string },
): CalloutBlock | null {
  const blocks: CalloutBlock[] = []
  for (let i = 0; i < lines.length; i++) {
    const m = HEADER_RE.exec(lines[i])
    if (!m) continue
    const end = blockEnd(lines, i)
    blocks.push({ start: i, metaIdx: i + 1, end, type: m[1], title: m[2].trim() })
    i = end
  }
  const text = (b: CalloutBlock): string => lines.slice(b.start, b.end + 1).join("\n")

  if (q.marker) {
    const marker = q.marker
    const hit = blocks.find((b) => text(b).includes(marker))
    if (hit) return hit
  }
  const title = q.title
  if (title !== undefined) {
    const hit = blocks.find((b) => {
      if (b.type !== "plan" || b.title !== title.trim()) return false
      const t = text(b)
      if (!t.includes(MARKER_PREFIX)) return true
      return q.marker !== undefined && t.replaceAll(q.marker, "").indexOf(MARKER_PREFIX) === -1
    })
    if (hit) return hit
  }
  return null
}

/** Render a full session callout. */
export function formatSessionCallout(e: SessionCalloutEntry): string {
  const meta = [
    e.project && `\`${e.project}\``,
    `\`${e.host}\``,
    e.modelLabel && `\`${e.modelLabel}\``,
  ]
    .filter(Boolean)
    .join(" · ")
  const out = [
    `> [!session]+ ${e.timeLabel} · ${e.title}`,
    `> ${meta} ${formatSessionMarker(e.shortId)}`,
    `> [[${e.sessionDocPath}|session]]`,
    `> ${e.summary}`,
  ]
  const tags = formatHashtags(e.tags)
  if (tags) out.push(`> ${tags}`)
  return out.join("\n")
}

/** Merge a session into an existing callout block (idempotent). Returns a new array when it changes
 *  anything, and the SAME `lines` reference when the session link is already in the block — callers
 *  (writeJournalEntry) rely on `result === lines` to detect "nothing to write". */
export function mergeSessionIntoBlock(
  lines: string[],
  block: CalloutBlock,
  e: SessionCalloutEntry,
): string[] {
  const link = `[[${e.sessionDocPath}|session]]`
  if (lines.slice(block.start, block.end + 1).some((l) => l.includes(link))) return lines
  const existing = lines[block.metaIdx].replace(MARKER_STRIP_RE, "").trimEnd()
  const segments = [e.host, e.modelLabel]
    .filter(Boolean)
    .map((s) => `\`${s}\``)
    .filter((seg) => !existing.includes(seg))
  const meta = `${[existing, ...segments].join(" · ")} ${formatSessionMarker(e.shortId)}`
  const inserted = [`> ${link} · ${e.timeLabel}`, `> ${e.summary}`]
  const tags = formatHashtags(e.tags)
  if (tags) inserted.push(`> ${tags}`)
  const out = lines.slice()
  out.splice(block.metaIdx, 1, meta, ...inserted)
  return out
}

/** Splice revision lines after the last `>` line of the block. */
export function insertRevisionIntoBlock(
  lines: string[],
  block: CalloutBlock,
  revision: string,
): string[] {
  const out = lines.slice()
  out.splice(block.end + 1, 0, ...revision.split("\n"))
  return out
}

/** Append the marker to the block's meta line unless it already carries a session marker. Returns a
 *  new array when it adds the marker, and the SAME `lines` reference when the meta line already has
 *  one, so callers can use `result === lines` to detect "unchanged". */
export function ensureMarkerOnBlock(
  lines: string[],
  block: CalloutBlock,
  marker: string,
): string[] {
  if (lines[block.metaIdx].includes(MARKER_PREFIX)) return lines
  const out = lines.slice()
  out[block.metaIdx] = `${lines[block.metaIdx]} ${marker}`
  return out
}

// obsidian-async.ts — Non-blocking vault operations for long-lived plugin processes

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import {
  ensureMarkerOnBlock,
  findCalloutBlock,
  insertRevisionIntoBlock,
} from "./journal-session.ts"
import { appendToJournalAsync, createVaultNoteAsync } from "./obsidian.ts"
import { ensureMdExt, formatJournalCallout } from "./text.ts"

/** Read a UTF-8 file without relying on the Bun global. */
export async function readFileSafe(path: string): Promise<string> {
  return readFile(path, "utf8")
}

/** Append a revision to an existing journal callout using awaited vault writes. */
export async function appendRevisionToCalloutAsync(
  planTitle: string,
  revision: string,
  journalFilePath: string,
  journalRelPath: string,
  vault?: string,
): Promise<boolean> {
  try {
    const content = await readFile(journalFilePath, "utf8")
    const lines = content.split("\n")
    const headerPattern = `> [!plan]+ ${planTitle}`
    const headerIdx = lines.findIndex((line) => line.trim() === headerPattern)
    if (headerIdx === -1) return false
    let lastCalloutLine = headerIdx
    for (let i = headerIdx + 1; i < lines.length; i++) {
      if (!lines[i].startsWith(">")) break
      lastCalloutLine = i
    }
    lines.splice(lastCalloutLine + 1, 0, ...revision.split("\n"))
    const result = await createVaultNoteAsync(ensureMdExt(journalRelPath), lines.join("\n"), vault)
    return result.success
  } catch {
    return false
  }
}

/** Append a revision to an existing or new journal callout asynchronously. */
export async function appendOrCreateCalloutAsync(
  title: string,
  revision: string,
  project: string,
  source: string,
  journalPath: string,
  vaultPath: string | null,
  vault?: string,
  fallbackJournalPath?: string,
  sessionMarker?: string,
): Promise<void> {
  let appended = false
  if (vaultPath) {
    if (sessionMarker !== undefined) {
      appended = await appendRevisionToSessionCalloutAsync(
        title,
        revision,
        vaultPath,
        journalPath,
        vault,
        sessionMarker,
      )
    } else {
      appended = await appendRevisionToCalloutAsync(
        title,
        revision,
        join(vaultPath, ensureMdExt(journalPath)),
        journalPath,
        vault,
      )
    }
  }
  if (!appended) {
    const callout = formatJournalCallout(title, project, source, revision, sessionMarker)
    await appendToJournalAsync(`\n\n${callout}`, fallbackJournalPath ?? journalPath, vault)
  }
}

/** Rewrite a matching session-aware callout asynchronously. */
async function appendRevisionToSessionCalloutAsync(
  title: string,
  revision: string,
  vaultPath: string,
  journalPath: string,
  vault: string | undefined,
  marker: string,
): Promise<boolean> {
  try {
    const content = await readFile(join(vaultPath, ensureMdExt(journalPath)), "utf8")
    let lines = content.split(/\r?\n/)
    const block = findCalloutBlock(lines, { marker, title })
    if (!block) return false
    if (block.metaIdx <= block.end) lines = ensureMarkerOnBlock(lines, block, marker)
    lines = insertRevisionIntoBlock(lines, block, revision)
    const result = await createVaultNoteAsync(ensureMdExt(journalPath), lines.join("\n"), vault)
    return result.success
  } catch {
    return false
  }
}

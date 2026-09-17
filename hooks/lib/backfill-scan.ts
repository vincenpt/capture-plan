// backfill-scan.ts — Shared read-only vault scan for the frontmatter backfill
// runner and its estimator. Goes through the Obsidian CLI only; never touches
// the filesystem directly and never mutates the vault.

import {
  type BackfillDocType,
  classifyDoc,
  type NoteUpgrade,
  upgradeNoteContent,
} from "./backfill.ts"
import { listVaultMarkdownFiles, readVaultNoteRawAsync } from "./obsidian.ts"
import type { Config } from "./types.ts"

/** A note that needs upgrading, with its precomputed new content. */
export interface PendingUpgrade {
  relPath: string
  docType: BackfillDocType
  upgrade: NoteUpgrade
}

/** Aggregate results of scanning the plugin-generated vault trees. */
export interface ScanResult {
  /** Markdown files visited across the plan/journal/session trees. */
  scanned: number
  /** Files with nothing to do: already at the current standard, or not safely
   *  upgradable (no parseable frontmatter). */
  current: number
  /** Files skipped before inspection: unknown names, e2e/state artifacts, unreadable. */
  skipped: number
  /** Total bytes of all scanned markdown files. */
  totalBytes: number
  /** Notes that need upgrading, ready to apply. */
  queue: PendingUpgrade[]
  /** Pending change counts per frontmatter field (type, date, ...). */
  changeCounts: Map<string, number>
  /** Pending upgrade counts per doc type (plan, summary, ...). */
  byDocType: Map<string, number>
}

/** Collect vault-relative .md paths under a vault folder, recursively.
 *  The Obsidian CLI's `files` command already returns the full descendant tree,
 *  so a single invocation replaces a recursive directory walk. */
export function collectMarkdownFiles(folderRel: string, vault?: string): string[] {
  return listVaultMarkdownFiles(folderRel, vault)
}

/** Default number of concurrent Obsidian CLI reads during a scan. */
export const SCAN_CONCURRENCY = 8

/** Run an async worker over items with bounded concurrency. Stops picking new
 *  items once shouldStop() returns true; in-flight items finish cleanly. */
export async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<void>,
  shouldStop: () => boolean = () => false,
): Promise<void> {
  let next = 0
  const runners = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length)) },
    async () => {
      while (!shouldStop()) {
        const i = next++
        if (i >= items.length) return
        await worker(items[i], i)
      }
    },
  )
  await Promise.all(runners)
}

/** Scan the plugin's vault trees and compute every pending upgrade. Read-only;
 *  per-file failures count as skipped rather than aborting the scan.
 *
 *  Note reads go through the Obsidian CLI (one round trip each), so this is
 *  async and reads are issued through a bounded pool. Candidates are processed
 *  in batches so that a small `limit` still short-circuits instead of reading
 *  the whole vault. */
export async function scanVault(
  config: Config,
  limit: number = Number.POSITIVE_INFINITY,
  concurrency: number = SCAN_CONCURRENCY,
): Promise<ScanResult> {
  const paths = {
    planPath: config.plan.path,
    journalPath: config.journal.path,
    sessionPath: config.session.path,
  }
  const roots = [...new Set([paths.planPath, paths.journalPath, paths.sessionPath])]
  const result: ScanResult = {
    scanned: 0,
    current: 0,
    skipped: 0,
    totalBytes: 0,
    queue: [],
    changeCounts: new Map(),
    byDocType: new Map(),
  }

  // One CLI listing per root, then classify before reading so unclassifiable
  // files never cost a round trip.
  const candidates: { relPath: string; docType: BackfillDocType }[] = []
  for (const root of roots) {
    for (const relPath of collectMarkdownFiles(root, config.vault)) {
      const docType = classifyDoc(relPath, paths)
      if (!docType) {
        result.scanned++
        result.skipped++
        continue
      }
      candidates.push({ relPath, docType })
    }
  }

  const batchSize = Math.max(1, concurrency)
  for (let start = 0; start < candidates.length; start += batchSize) {
    if (result.queue.length >= limit) return result
    const batch = candidates.slice(start, start + batchSize)
    // Raw reads: upgradeNoteContent preserves note bodies byte-for-byte, so the
    // content must not be trimmed before it is rewritten.
    const contents = new Array<string | null>(batch.length)
    await runPool(batch, batchSize, async (item, i) => {
      contents[i] = await readVaultNoteRawAsync(item.relPath, config.vault)
    })

    for (let i = 0; i < batch.length; i++) {
      if (result.queue.length >= limit) return result
      const { relPath, docType } = batch[i]
      result.scanned++
      const content = contents[i]
      if (content === null) {
        result.skipped++
        continue
      }
      result.totalBytes += Buffer.byteLength(content)
      const upgrade = upgradeNoteContent(relPath, content, docType)
      if (!upgrade) {
        result.current++
        continue
      }
      for (const change of upgrade.changes) {
        result.changeCounts.set(change.key, (result.changeCounts.get(change.key) ?? 0) + 1)
      }
      result.byDocType.set(docType, (result.byDocType.get(docType) ?? 0) + 1)
      result.queue.push({ relPath, docType, upgrade })
    }
  }
  return result
}

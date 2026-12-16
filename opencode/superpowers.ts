// superpowers.ts — OpenCode superpowers plan/spec note writer
//
// OpenCode mirror of `buildSuperpowersState` (hooks/capture-done.ts): turns detected
// superpowers spec/plan writes into a `plan.md` (+ sibling `spec.md`) vault note pair, a
// "superpowers" journal callout and the journal frontmatter update. The plugin runs in a
// long-lived server, so every vault call uses the async CLI helpers — never the blocking
// ones — and everything transcript/Claude-specific (planning stats, hint file) is dropped.

import { tmpdir } from "node:os"
import { join } from "node:path"
import { isSessionJournalEnabled } from "../hooks/lib/config.ts"
import { getDateParts } from "../hooks/lib/dates.ts"
import { formatProvenanceYaml, getHarnessInfo } from "../hooks/lib/harness.ts"
import { formatSessionMarker } from "../hooks/lib/journal-session.ts"
import {
  createVaultNoteAsync,
  getJournalPath,
  getPlanDatePath,
  getVaultPathAsync,
  nextCounterAsync,
  updateJournalFrontmatterAsync,
} from "../hooks/lib/obsidian.ts"
import { appendOrCreateCalloutAsync } from "../hooks/lib/obsidian-async.ts"
import { PLAN_SYSTEM_PROMPT } from "../hooks/lib/prompts.ts"
import type { CaptureReuse } from "../hooks/lib/session-state.ts"
import { summarizeWithClaude } from "../hooks/lib/summarizer.ts"
import {
  debugLog,
  extractTitle,
  formatJournalRevision,
  formatSessionYaml,
  formatTagsYaml,
  getDayName,
  padCounter,
  shortSessionId,
  stripTitleLine,
  toSlug,
} from "../hooks/lib/text.ts"
import type { Config, SessionState } from "../hooks/lib/types.ts"
import type { SuperpowersWrite } from "../hooks/transcript.ts"

const DEBUG_LOG = join(tmpdir(), "opencode-superpowers-debug.log")
const MIN_PLAN_LENGTH = 20

/** Input for `writeOpenCodeSuperpowersPlan`. */
export interface OpenCodeSuperpowersInput {
  /** OpenCode session id. */
  sessionId: string
  /** Detected superpowers spec/plan writes, in session order. */
  writes: SuperpowersWrite[]
  /** Effective plugin configuration. */
  config: Config
  /** Project label for frontmatter and the journal callout. */
  project: string
  /** Prior capture coordinates: regenerate the notes in place instead of allocating a new directory. */
  reuse?: CaptureReuse
  /** Vault-relative session-document path to link from the plan note. */
  sessionDocPath?: string
}

/** Write the superpowers plan note (and sibling spec note), journal callout and journal
 *  frontmatter for an OpenCode session. Returns the new `SessionState`, or null when the
 *  primary content is under 20 characters or the plan-note create fails. */
export async function writeOpenCodeSuperpowersPlan(
  input: OpenCodeSuperpowersInput,
): Promise<SessionState | null> {
  const { sessionId, writes, config, project, reuse, sessionDocPath } = input

  // Pick primary: prefer the last plan, else the last write
  const plans = writes.filter((w) => w.type === "plan")
  const primary = plans.length > 0 ? plans[plans.length - 1] : writes[writes.length - 1]
  if (!primary) return null
  const specs = writes.filter((w) => w.type === "spec")

  const planContent = primary.content
  if (!planContent || planContent.length < MIN_PLAN_LENGTH) return null

  const title = reuse?.title ?? extractTitle(planContent)
  const slug = toSlug(title)
  const dateParts = getDateParts()
  const { dateKey, datetime, ampmTime } = dateParts
  const dateDirRelative = getPlanDatePath(config, dateParts)

  const { summary, tags: newTags } = await summarizeWithClaude(planContent, PLAN_SYSTEM_PROMPT)
  const planDir =
    reuse?.planDir ??
    `${dateDirRelative}/${padCounter(await nextCounterAsync(dateDirRelative, config.vault))}-${slug}`
  const planPath = `${planDir}/plan`
  const journalPath = getJournalPath(config)
  const tagsYaml = formatTagsYaml(newTags)
  const harness = getHarnessInfo()
  const provenanceYaml = formatProvenanceYaml(harness)
  const sessionYaml = formatSessionYaml(
    sessionId,
    config.session.enabled ?? false,
    config.session.path,
    sessionDocPath,
  )
  // A raw Windows path inside a YAML double-quoted string turns `\r`, `\d`, ... into
  // escape sequences, so normalize separators before embedding it.
  const specFile = primary.filePath.replace(/\\/g, "/")

  const noteContent = `---
type: plan
date: ${dateKey}
created: "[[${journalPath}|${datetime}]]"${project ? `\nproject: ${project}` : ""}${tagsYaml ? `\ntags:\n${tagsYaml}` : ""}${sessionYaml}${provenanceYaml}
source: superpowers${specFile ? `\nspec_file: "${specFile}"` : ""}
---
# ${title}

${stripTitleLine(planContent)}
`

  const createResult = await createVaultNoteAsync(planPath, noteContent, config.vault)
  if (!createResult.success) {
    debugLog(
      `Failed to create superpowers plan note: stdout=${createResult.stdout} stderr=${createResult.stderr}\n`,
      DEBUG_LOG,
    )
    return null
  }

  // If there's a separate spec, create it as a sibling note
  const spec = specs[specs.length - 1]
  if (spec && spec !== primary) {
    const specTitle = extractTitle(spec.content)
    // The title sits inside a YAML double-quoted string: escape its quotes.
    const linkTitle = title.replace(/"/g, '\\"')
    const specNoteContent = `---
type: spec
date: ${dateKey}
created: "[[${journalPath}|${datetime}]]"${project ? `\nproject: ${project}` : ""}
plan: "[[${planPath}|${linkTitle}]]"
source: superpowers
---
# ${specTitle}

${stripTitleLine(spec.content)}
`
    await createVaultNoteAsync(`${planDir}/spec`, specNoteContent, config.vault)
  }

  // No planning stats on OpenCode: the revision carries an empty model label.
  const revision = formatJournalRevision(ampmTime, planPath, "plan", "", summary, newTags)
  const vaultPath = await getVaultPathAsync(config.vault)
  const sessionMarker = isSessionJournalEnabled(config)
    ? formatSessionMarker(shortSessionId(sessionId))
    : undefined
  await appendOrCreateCalloutAsync(
    title,
    revision,
    project,
    "superpowers",
    journalPath,
    vaultPath,
    config.vault,
    undefined,
    sessionMarker,
  )

  // Idempotent properties always run; only the plans counter is gated, because a re-capture
  // reuses a directory that was already counted when it was created.
  await updateJournalFrontmatterAsync(
    journalPath,
    { date: dateKey, day: getDayName(), project, tags: newTags },
    config.vault,
    { incrementPlans: !reuse },
  )

  const state: SessionState = {
    session_id: sessionId,
    plan_slug: slug,
    plan_title: title,
    plan_dir: planDir,
    date_key: dateKey,
    timestamp: new Date().toISOString(),
    journal_path: journalPath,
    project,
    tags: newTags,
    oc_version: harness.version,
    harness: "opencode",
    source: "superpowers",
    spec_path: primary.filePath,
  }
  debugLog(`OpenCode superpowers plan written: ${title} -> ${planPath}\n`, DEBUG_LOG)
  return state
}

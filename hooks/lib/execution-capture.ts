// execution-capture.ts — Reusable execution-output writer (Claude Code + OpenCode)
//
// Extracted from `capture-done.ts` `main()`: given a resolved `SessionState` and
// pre-computed execution statistics, writes the summary / per-skill / tools / journal /
// session-doc outputs for a completed capture. Harness-agnostic by design — the caller
// (the Claude Stop hook or the OpenCode plugin) derives the summarization inputs from
// its own source (a JSONL transcript or OpenCode session messages) and passes them in,
// so this module never touches a transcript path or raw entry list.

import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import {
  type ExecutionStats,
  type SkillInvocation,
  selectDoneText,
  type ToolLog,
  type TranscriptStats,
} from "../transcript.ts"
import { isSessionJournalEnabled, resolveContextCap } from "./config.ts"
import { durationSeconds, formatDuration, getDateParts } from "./dates.ts"
import { formatModelYaml, formatToolsLogContent, formatToolsNoteContent } from "./formatting.ts"
import { formatProvenanceYaml } from "./harness.ts"
import { formatSessionMarker } from "./journal-session.ts"
import {
  appendOrCreateCallout,
  createVaultNote,
  createVaultNoteAsync,
  getJournalPath,
  updateJournalFrontmatter,
  updateJournalFrontmatterAsync,
} from "./obsidian.ts"
import { appendOrCreateCalloutAsync } from "./obsidian-async.ts"
import { DONE_SYSTEM_PROMPT } from "./prompts.ts"
import { upsertSessionDoc, upsertSessionDocAsync } from "./session-doc.ts"
import { appendEvent, formatStopText, readAndClearEvents } from "./session-events.ts"
import { deleteVaultState, deleteVaultStateAsync } from "./session-state.ts"
import { summarizeWithClaude } from "./summarizer.ts"
import {
  debugLog,
  formatJournalRevision,
  formatModelLabel,
  formatTagsYaml,
  getDayName,
  mergeTags,
  shortSessionId,
} from "./text.ts"
import type { Config, SessionState } from "./types.ts"

const DEBUG_LOG = join(tmpdir(), "execution-capture-debug.log")
const MAX_HAIKU_INPUT = 8000

/**
 * Inputs for {@link writeExecutionCapture}. Everything here is computable by the
 * caller from its own harness data (a Claude JSONL transcript or OpenCode session
 * messages); nothing carries a transcript path, raw entry list, or boundary index.
 */
export interface ExecutionCaptureInput {
  sessionId: string
  /** Resolved session state — carries plan_dir/title/date/source/project/tags/harness/version. */
  state: SessionState
  config: Config
  /** Absolute filesystem path of the vault (for journal appends); may be null. */
  vaultPath: string | null
  /** Execution-phase stats: files changed + assistant text (incl. conclusion/last text). */
  execStats: ExecutionStats
  /** Execution-phase aggregate stats (model/tokens/tools/MCP). */
  transcriptStats: TranscriptStats | null
  /** Planning-phase stats (from `state.planStats`). */
  planStats: TranscriptStats | null
  /** Planning-phase chronological tool log (pre-computed by the caller). */
  toolLogPlan: ToolLog | null
  /** Execution-phase chronological tool log (pre-computed by the caller). */
  toolLogExec: ToolLog | null
  /** Skill invocations detected in this session (for per-skill notes + stop stats). */
  skillInvocations: SkillInvocation[]
  /** Cached session-doc vault path from the context hint. */
  sessionDocPath?: string
  /** Last assistant message, trimmed (stop-event message). */
  lastMessage?: string
  /** Raw last assistant message (untrimmed) — highest-priority done-text source. */
  payloadMessage?: string
  /** Execution-phase narrative text, pre-validated against `MIN_DONE_LENGTH` by the caller. */
  narrativeText: string
  /** Full-session duration in ms (transcript-derived with wall-clock fallback). */
  durationMs: number
  /** Resolved project name (`state.project` or cwd-derived). */
  project: string
  /** ISO timestamp of this Stop (reused for the session-doc stop event). */
  stopTimestamp: string
  /** Non-sidechain assistant turns in the execution phase (stop-event stat). */
  turnCount?: number
  /** Increment the journal's `plans` counter (default true). Pass false for an in-place
   *  re-capture of a directory that was already counted, so re-captures don't inflate it. */
  incrementPlans?: boolean
}

/** Outcome of {@link writeExecutionCapture}. */
export interface CaptureResult {
  /** Vault-relative path of the written summary note (no `.md`). */
  summaryPath: string
  /** True when the tools-stats note was successfully written. */
  wroteTools: boolean
  /** True when the tools-log note was successfully written. */
  wroteLog: boolean
}

/**
 * Write every execution-output artifact for a completed capture: the summary note,
 * per-skill notes (mixed sessions), tools-stats, tools-log (+ agent prompt files), the
 * journal "done" callout, the session-doc upsert (enriched stop event + back-links), and
 * finally the `state.md` consumption.
 *
 * Returns `null` when the summary note could NOT be written — in that case `state.md` is
 * deliberately left in place as the durable retry marker and no state consumption occurs.
 * The harness provenance is derived from `state` (state-first), emitting `oc_version` for
 * opencode and `cc_version` for claude.
 */
export async function writeExecutionCapture(
  input: ExecutionCaptureInput,
): Promise<CaptureResult | null> {
  const {
    sessionId,
    state,
    config,
    vaultPath,
    execStats: stats,
    transcriptStats,
    planStats,
    toolLogPlan,
    toolLogExec,
    skillInvocations,
    sessionDocPath,
    lastMessage,
    payloadMessage = "",
    narrativeText,
    durationMs,
    project,
    stopTimestamp,
    turnCount = 0,
    incrementPlans = true,
  } = input

  const duration = formatDuration(durationMs)

  // Build richer context for Haiku summarization.
  // Put narrative first so that if Haiku fails, the fallback extracts from the narrative
  // rather than echoing the structured metadata header.
  const metadata = [
    `Plan: ${state.plan_title}`,
    `Duration: ${duration}`,
    `Files changed (${stats.filesChanged.length}): ${stats.filesChanged.map((f) => basename(f)).join(", ")}`,
  ].join(" | ")
  let haikuInput = `${metadata}\n\n${narrativeText}`
  if (haikuInput.length > MAX_HAIKU_INPUT) {
    // Truncate from the front of the narrative, keeping the most recent text
    haikuInput = `${metadata}\n\n${narrativeText.slice(-(MAX_HAIKU_INPUT - metadata.length - 2))}`
  }

  // Summarize with the active summarizer
  const { summary, tags: newTags } = await summarizeWithClaude(haikuInput, DONE_SYSTEM_PROMPT)

  // Select the richest available text for the Summary section body
  const doneText = selectDoneText(payloadMessage, stats, summary)

  // Build the summary note
  const { datetime, ampmTime, dateKey } = getDateParts()
  const journalPath = getJournalPath(config)

  const summaryPath = `${state.plan_dir}/summary`

  const planTags = state.tags
    ? state.tags
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean)
    : []
  const combinedTagsCsv = mergeTags(planTags, newTags)
  const tagsYaml = formatTagsYaml(combinedTagsCsv)

  const fileList =
    stats.filesChanged.length > 0
      ? stats.filesChanged.map((f) => `- \`${f}\``).join("\n")
      : "_No file changes recorded_"

  const contextCap = resolveContextCap(
    transcriptStats?.peakTurnContext ?? 0,
    config.context_cap,
    sessionId,
  )
  const modelYaml = formatModelYaml(transcriptStats, contextCap)
  const harness = state.harness ?? "claude"
  const version = harness === "opencode" ? state.oc_version : state.cc_version
  const provenanceYaml = formatProvenanceYaml({ harness, ...(version ? { version } : {}) })

  const planLink =
    state.source === "opencode"
      ? ""
      : `\nplan: "[[${state.plan_dir}/${state.source === "skill" ? "activity" : "plan"}|${state.plan_title.replace(/"/g, '\\"')}]]"`

  const noteContent = `---
type: summary
date: ${dateKey}
created: "[[${journalPath}|${datetime}]]"${project ? `\nproject: ${project}` : ""}${tagsYaml ? `\ntags:\n${tagsYaml}` : ""}${planLink}
duration: "${duration}"
duration_s: ${durationSeconds(durationMs)}${provenanceYaml}${modelYaml}
---
# Done: ${state.plan_title}

## Summary

${doneText}

## Files Changed

${fileList}

---
*Duration: ${duration}*
`

  const createResult =
    state.harness === "opencode"
      ? await createVaultNoteAsync(summaryPath, noteContent, config.vault)
      : createVaultNote(summaryPath, noteContent, config.vault)
  if (!createResult.success) {
    debugLog(
      `Failed to create summary note: stdout=${createResult.stdout} stderr=${createResult.stderr}\n`,
      DEBUG_LOG,
    )
    // Keep state.md: the caller treats null as "summary not written" and retains the
    // durable retry marker — for every source, including plan-mode, which has no rebuild
    // path and would otherwise permanently lack its summary.
    return null
  }

  // Create per-skill activity notes for mixed sessions (plan + skills)
  if (state.source !== "skill" && skillInvocations.length > 0) {
    debugLog(
      `Mixed session: ${skillInvocations.length} skill(s) detected alongside ${state.source}\n`,
      DEBUG_LOG,
    )

    const skillCounts = new Map<string, number>()
    for (const inv of skillInvocations) {
      const count = skillCounts.get(inv.skill) ?? 0
      skillCounts.set(inv.skill, count + 1)
      const suffix = count > 0 ? `-${count + 1}` : ""
      const skillNotePath = `${state.plan_dir}/${inv.skill}${suffix}`
      const contextText = [inv.contextBefore, inv.contextAfter].filter(Boolean).join("\n\n")
      const skillNoteContent = `---
type: skill
date: ${dateKey}
created: "[[${journalPath}|${datetime}]]"
plan: "[[${state.plan_dir}/plan|${state.plan_title.replace(/"/g, '\\"')}]]"
source: skill
skill: ${inv.skill}
---
# ${inv.skill}

${contextText || "_No context captured_"}
`
      const skillResult =
        state.harness === "opencode"
          ? await createVaultNoteAsync(skillNotePath, skillNoteContent, config.vault)
          : createVaultNote(skillNotePath, skillNoteContent, config.vault)
      if (!skillResult.success) {
        debugLog(
          `Failed to create skill note: ${skillNotePath} stdout=${skillResult.stdout} stderr=${skillResult.stderr}\n`,
          DEBUG_LOG,
        )
      } else {
        debugLog(`Skill note captured -> ${skillNotePath}.md\n`, DEBUG_LOG)
      }
    }
  }

  // Create tools-stats.md with combined stats from both phases
  const toolsNoteContent = formatToolsNoteContent({
    planStats,
    execStats: transcriptStats,
    planTitle: state.plan_title,
    planDir: state.plan_dir,
    journalPath,
    datetime,
    project,
    contextCap,
    harness,
    ccVersion: state.cc_version,
    ocVersion: state.oc_version,
    source: state.source,
  })

  let wroteTools = false
  if (toolsNoteContent) {
    const toolsNotePath = `${state.plan_dir}/tools-stats`
    const toolsResult =
      state.harness === "opencode"
        ? await createVaultNoteAsync(toolsNotePath, toolsNoteContent, config.vault)
        : createVaultNote(toolsNotePath, toolsNoteContent, config.vault)
    if (!toolsResult.success) {
      debugLog(
        `Failed to create tools-stats note: stdout=${toolsResult.stdout} stderr=${toolsResult.stderr}\n`,
        DEBUG_LOG,
      )
    } else {
      wroteTools = true
      debugLog(`Tools stats captured -> ${toolsNotePath}.md\n`, DEBUG_LOG)
    }
  }

  // Create tools-log.md with chronological tool use log
  const toolsLogResult = formatToolsLogContent({
    planLog: toolLogPlan,
    execLog: toolLogExec,
    planTitle: state.plan_title,
    planDir: state.plan_dir,
    journalPath,
    datetime,
    project,
    contextCap,
    harness,
    ccVersion: state.cc_version,
    ocVersion: state.oc_version,
    model: transcriptStats?.model ?? planStats?.model,
    source: state.source,
  })

  let wroteLog = false
  if (toolsLogResult) {
    // Create agent prompt files
    for (const agentFile of toolsLogResult.agentFiles) {
      const result =
        state.harness === "opencode"
          ? await createVaultNoteAsync(agentFile.path, agentFile.content, config.vault)
          : createVaultNote(agentFile.path, agentFile.content, config.vault)
      if (!result.success) {
        debugLog(
          `Failed to create agent file: ${agentFile.path} stdout=${result.stdout} stderr=${result.stderr}\n`,
          DEBUG_LOG,
        )
      } else {
        debugLog(`Agent prompt captured -> ${agentFile.path}.md\n`, DEBUG_LOG)
      }
    }

    // Create tools-log.md
    const toolsLogPath = `${state.plan_dir}/tools-log`
    const logResult =
      state.harness === "opencode"
        ? await createVaultNoteAsync(toolsLogPath, toolsLogResult.markdown, config.vault)
        : createVaultNote(toolsLogPath, toolsLogResult.markdown, config.vault)
    if (!logResult.success) {
      debugLog(
        `Failed to create tools-log note: stdout=${logResult.stdout} stderr=${logResult.stderr}\n`,
        DEBUG_LOG,
      )
    } else {
      wroteLog = true
      debugLog(`Tools log captured -> ${toolsLogPath}.md\n`, DEBUG_LOG)
    }
  }

  // Append summary revision to existing plan callout in journal
  const doneModelLabel = formatModelLabel(transcriptStats?.model, contextCap)
  const doneRevision = formatJournalRevision(
    ampmTime,
    summaryPath,
    "done",
    doneModelLabel,
    summary,
    newTags,
  )
  const journalToModify = state.journal_path || journalPath
  const appendCallout =
    state.harness === "opencode" ? appendOrCreateCalloutAsync : appendOrCreateCallout
  await appendCallout(
    state.plan_title,
    doneRevision,
    project,
    state.source || "plan-mode",
    journalToModify,
    vaultPath,
    config.vault,
    journalPath,
    isSessionJournalEnabled(config) ? formatSessionMarker(shortSessionId(sessionId)) : undefined,
  )

  if (state.harness === "opencode") {
    await updateJournalFrontmatterAsync(
      journalPath,
      { date: state.date_key, day: getDayName(), project, tags: newTags },
      config.vault,
      { incrementPlans },
    )
  } else {
    updateJournalFrontmatter(
      journalPath,
      { date: state.date_key, day: getDayName(), project, tags: newTags },
      config.vault,
      { incrementPlans },
    )
  }

  // Session docs are opt-in: gate the stop event, buffer flush and upsert together so a
  // disabled session neither writes a doc nor leaves a temp events file behind.
  if (config.session.enabled === true) {
    const stopText = formatStopText({
      durationMs: transcriptStats?.durationMs,
      turns: turnCount,
      totalToolCalls: transcriptStats?.totalToolCalls,
      mcpServerCount: transcriptStats?.mcpServers.length,
      skillCount: skillInvocations.length,
    })
    appendEvent(sessionId, {
      ts: stopTimestamp,
      type: "stop",
      ...(stopText ? { text: stopText } : {}),
      ...(lastMessage ? { message: lastMessage } : {}),
    })

    // Create/update session document with all back-links and flush buffered events
    const planNoteName = state.source === "skill" ? "activity" : "plan"
    const pendingEvents = readAndClearEvents(sessionId)
    const upsert = state.harness === "opencode" ? upsertSessionDocAsync : upsertSessionDoc
    await upsert({
      sessionId,
      session: config.session,
      vault: config.vault,
      project,
      sessionDocPath,
      summaries: [{ path: summaryPath, title: `Done: ${state.plan_title}` }],
      ...(toolsNoteContent
        ? {
            toolsStats: [
              {
                path: `${state.plan_dir}/tools-stats`,
                title: `Session Tools: ${state.plan_title}`,
              },
            ],
          }
        : {}),
      ...(toolsLogResult
        ? {
            toolsLogs: [
              { path: `${state.plan_dir}/tools-log`, title: `Tool Log: ${state.plan_title}` },
            ],
          }
        : {}),
      ...(state.source === "skill"
        ? { activities: [{ path: `${state.plan_dir}/${planNoteName}`, title: state.plan_title }] }
        : state.source === "opencode"
          ? {}
          : { plans: [{ path: `${state.plan_dir}/${planNoteName}`, title: state.plan_title }] }),
      events: pendingEvents,
    })
  }

  // Consume the state.md marker only on full success (summary written). The harness-specific
  // re-capture watermark bookkeeping happens in the caller after this returns.
  if (state.harness === "opencode") {
    await deleteVaultStateAsync(state.plan_dir, config.vault)
  } else {
    deleteVaultState(state.plan_dir, config.vault)
  }

  return { summaryPath, wroteTools, wroteLog }
}

// capture.ts — OpenCode session-capture orchestrator
//
// The OpenCode plugin runs as a long-lived Node process and has no ExitPlanMode, so
// it reuses the shared execution-output writer directly: on each session-idle event it
// ingests the session's messages, summarizes, builds an opencode `SessionState` (no plan
// note), and calls `writeExecutionCapture` to emit summary/tools/journal/session-doc
// outputs. Idempotency lives in `ctx.storage` (a durable JSON store): the consumed
// message count is persisted so a later idle with no new messages writes nothing.

import { loadConfig } from "../hooks/lib/config.ts"
import { getDateParts } from "../hooks/lib/dates.ts"
import { writeExecutionCapture } from "../hooks/lib/execution-capture.ts"
import { getHarnessInfo, setHarnessInfoProvider } from "../hooks/lib/harness.ts"
import {
  getJournalPath,
  getPlanDatePath,
  getVaultPathAsync,
  nextCounterAsync,
} from "../hooks/lib/obsidian.ts"
import { SESSION_SYSTEM_PROMPT } from "../hooks/lib/prompts.ts"
import { writeVaultStateAsync } from "../hooks/lib/session-state.ts"
import {
  parseSessionSummaryOutput,
  type Summarizer,
  setSummarizer,
  summarizeSession,
} from "../hooks/lib/summarizer.ts"
import {
  extractTitle,
  filterNoiseTags,
  getProjectName,
  padCounter,
  toSlug,
} from "../hooks/lib/text.ts"
import type { Config, SessionState } from "../hooks/lib/types.ts"
import { collectOpenCodeCapture, type OpenCodeCapture, type OpenCodeMessage } from "./ingest.ts"

/** Capture trigger routed by the entrypoint when a session's run succeeds: the session id
 *  plus the session's own working directory (resolved via `ctx.session.get`). */
export interface OpenCodeIdleEvent {
  sessionID: string
  directory: string
}

/** Model reference shape accepted by `ctx.experimental.generate.text`. */
export interface SummarizerModelRef {
  providerID: string
  id: string
}

/** Text-generation input for the OpenCode experimental API. */
export interface GenerateTextInput {
  model: SummarizerModelRef
  prompt: string
}

/** Text-generation output from the OpenCode experimental API. */
export interface GenerateTextOutput {
  text?: string
}

/** Durable JSON store exposed by the OpenCode plugin context (`ctx.storage`).
 *  Access is async in the real SDK, so every read/write is awaited. */
export interface PluginStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

/** Minimal structural view of the OpenCode `@opencode/plugin` context used here.
 *  Defined locally so this module stays free of a runtime dependency on the plugin SDK;
 *  the real `ctx` is structurally compatible. */
export interface PluginContext {
  app: { version?: string }
  session: { context(opts: { sessionID: string }): Promise<unknown> }
  storage: PluginStorage
  experimental: {
    generate: { text(input: GenerateTextInput): Promise<GenerateTextOutput> }
  }
}

/** Default OpenCode summarization model (OpenRouter vendor + model id). */
const DEFAULT_SUMMARIZE_MODEL = "openrouter/deepseek/deepseek-v4.1-flash-1017"

/** `ctx.storage` key prefix for OpenCode capture idempotency records. */
const STORAGE_PREFIX = "oc-capture:"

/** Idempotency value persisted under `oc-capture:${sessionID}` in `ctx.storage`. */
interface OpenCodeCaptureStorage {
  messageCount: number
  planDir?: string
  title?: string
}

/** Provider used when `summarize_model` carries no `providerID/` prefix. */
const DEFAULT_SUMMARIZE_PROVIDER = "openrouter"

/** Parse a `providerID/rest` model id into a `{ providerID, id }` reference, defaulting to
 *  the OpenRouter flash model when the config omits one. A bare id with no `/` is kept
 *  whole as the model id under the default provider (never duplicated as the provider). */
function summarizeModelRef(config: Config): SummarizerModelRef {
  const raw = (config.summarize_model ?? DEFAULT_SUMMARIZE_MODEL).trim()
  const slash = raw.indexOf("/")
  if (slash <= 0 || slash === raw.length - 1) {
    return { providerID: DEFAULT_SUMMARIZE_PROVIDER, id: raw.replace(/^\/+|\/+$/g, "") }
  }
  return { providerID: raw.slice(0, slash), id: raw.slice(slash + 1) }
}

/** Narrow the raw `ctx.session.context()` result (an array, or an object wrapping one
 *  under `.messages`/`.data`) onto a defensive `OpenCodeMessage[]`. Non-object items are
 *  dropped; every ingestion-time read below is further guarded. */
function toOpenCodeMessages(raw: unknown): OpenCodeMessage[] {
  let list: unknown[] = []
  if (Array.isArray(raw)) {
    list = raw
  } else if (typeof raw === "object" && raw !== null) {
    const record = raw as Record<string, unknown>
    if (Array.isArray(record.messages)) list = record.messages
    else if (Array.isArray(record.data)) list = record.data
  }
  const messages: OpenCodeMessage[] = []
  for (const item of list) {
    if (typeof item === "object" && item !== null) messages.push(item as OpenCodeMessage)
  }
  return messages
}

/** Read the durable idempotency record from `ctx.storage`, tolerating a malformed/absent value. */
function readCaptureStorage(value: unknown): OpenCodeCaptureStorage | null {
  if (typeof value !== "object" || value === null) return null
  const record = value as Record<string, unknown>
  return {
    messageCount: typeof record.messageCount === "number" ? record.messageCount : 0,
    planDir: typeof record.planDir === "string" ? record.planDir : undefined,
    title: typeof record.title === "string" ? record.title : undefined,
  }
}

/** Coerce an epoch value (ms/seconds) or ISO string to epoch milliseconds, else null. */
function toMillis(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

/** Earliest message start (epoch ms) across a message list, or undefined when none carries a timestamp. */
function earliestStartedAt(messages: readonly OpenCodeMessage[]): number | undefined {
  let earliest: number | undefined
  for (const message of messages) {
    const value =
      toMillis(message.time?.created) ??
      toMillis(message.timestamp) ??
      toMillis(message.createdAt) ??
      toMillis(message.created)
    if (value !== null && (earliest === undefined || value < earliest)) earliest = value
  }
  return earliest
}

/**
 * Build the OpenCode summarizer: text generation via `ctx.experimental.generate.text`.
 *
 * `summarize` returns `{ summary: "", tags: "" }` and `summarizeSession` returns `null`
 * when generation throws, so the shared delegators can apply their text-extraction
 * fallback exactly as they do for the Claude CLI summarizer.
 */
export function makeOpenCodeSummarizer(ctx: PluginContext, config: Config): Summarizer {
  const model = summarizeModelRef(config)
  return {
    async summarize(content: string, systemPrompt: string) {
      try {
        const result = await ctx.experimental.generate.text({
          model,
          prompt: `${systemPrompt}\n\n${content}`,
        })
        const text = result.text?.trim() ?? ""
        if (!text) return { summary: "", tags: "" }
        const lines = text.split("\n").filter(Boolean)
        const summary = lines[0]?.trim() ?? ""
        const tags = lines.length >= 2 ? filterNoiseTags(lines[lines.length - 1].trim()) : ""
        return { summary, tags }
      } catch {
        return { summary: "", tags: "" }
      }
    },
    async summarizeSession(prompt: string, reply: string) {
      try {
        const content = `Initial prompt:\n${prompt.slice(0, 2000)}\n\nFirst reply:\n${reply.slice(
          0,
          3000,
        )}`
        const result = await ctx.experimental.generate.text({
          model,
          prompt: `${SESSION_SYSTEM_PROMPT}\n\n${content}`,
        })
        const text = result.text?.trim() ?? ""
        return text ? parseSessionSummaryOutput(text) : null
      } catch {
        return null
      }
    },
  }
}

/** Prior capture coordinates enabling in-place re-capture into the same vault directory. */
export interface OpencodeStateReuse {
  planDir: string
  title: string
}

/** Options for {@link buildOpencodeState}. */
export interface BuildOpencodeStateOptions {
  sessionId: string
  config: Config
  project: string
  title: string
  reuse?: OpencodeStateReuse
}

/**
 * Resolve the SessionState for an OpenCode capture (`source: "opencode"`, no plan note).
 *
 * `plan_dir` is `${plan.path}/${date}/${counter}-${slug}` on a fresh capture; when
 * `reuse` is supplied the prior directory/title are used instead (no counter scan, so a
 * re-capture rewrites the same notes in place). No `plan.md` is created for opencode.
 */
export async function buildOpencodeState(opts: BuildOpencodeStateOptions): Promise<SessionState> {
  const { sessionId, config, project, title, reuse } = opts
  const dateParts = getDateParts()
  const dateDir = getPlanDatePath(config, dateParts)
  const planDir = reuse
    ? reuse.planDir
    : `${dateDir}/${padCounter(await nextCounterAsync(dateDir, config.vault))}-${toSlug(title)}`
  const planTitle = reuse ? reuse.title : title
  const harness = getHarnessInfo()

  return {
    session_id: sessionId,
    plan_slug: toSlug(planTitle),
    plan_title: planTitle,
    plan_dir: planDir,
    date_key: dateParts.dateKey,
    timestamp: new Date().toISOString(),
    journal_path: getJournalPath(config),
    project,
    harness: "opencode",
    oc_version: harness.version,
    source: "opencode",
  }
}

/**
 * Handle an OpenCode session-idle event.
 *
 * Ingest the session messages, and when there is a capture (execution activity), write
 * the execution outputs via the shared writer. Idempotency: the consumed message count is
 * persisted in `ctx.storage`; a later idle with the same count writes nothing, while a new
 * message re-captures in place (reusing the stored directory/title).
 */
export async function onSessionIdle(ctx: PluginContext, ev: OpenCodeIdleEvent): Promise<void> {
  const config = await loadConfig(ev.directory)

  // Register the harness identity + summarizer seams (idempotent setters).
  setHarnessInfoProvider(() => ({ harness: "opencode", version: ctx.app.version }))
  setSummarizer(makeOpenCodeSummarizer(ctx, config))

  const messages = toOpenCodeMessages(await ctx.session.context({ sessionID: ev.sessionID }))
  const cap: OpenCodeCapture | null = collectOpenCodeCapture(messages, {
    model: "",
    startedAt: earliestStartedAt(messages),
  })
  if (cap === null) return

  const storageKey = `${STORAGE_PREFIX}${ev.sessionID}`
  const stored = readCaptureStorage(await ctx.storage.get(storageKey))
  if (stored && stored.messageCount === messages.length) return

  const sessionSummary = await summarizeSession(cap.firstPrompt, cap.lastReply)
  const title = sessionSummary?.title || extractTitle(cap.narrativeText) || "OpenCode session"

  const project = getProjectName(ev.directory, config.project_name)
  const reuse = stored?.planDir
    ? { planDir: stored.planDir, title: stored.title || title }
    : undefined

  const state = await buildOpencodeState({
    sessionId: ev.sessionID,
    config,
    project,
    title,
    ...(reuse ? { reuse } : {}),
  })

  await writeVaultStateAsync(state, config.vault)

  const result = await writeExecutionCapture({
    sessionId: ev.sessionID,
    state,
    config,
    vaultPath: await getVaultPathAsync(config.vault),
    execStats: {
      filesChanged: cap.filesChanged,
      allAssistantText: cap.narrativeText,
      lastAssistantText: cap.lastReply,
      conclusionText: cap.lastReply,
    },
    transcriptStats: cap.stats,
    planStats: null,
    toolLogPlan: null,
    toolLogExec: cap.toolLog,
    skillInvocations: [],
    sessionDocPath: undefined,
    lastMessage: cap.lastReply,
    payloadMessage: cap.lastReply,
    narrativeText: cap.narrativeText,
    durationMs: cap.stats.durationMs,
    project,
    stopTimestamp: new Date().toISOString(),
    turnCount: cap.toolLog.turns.length,
    // Count the directory in the journal only on its first successful capture: a later
    // re-capture (watermark > 0) rewrites a directory the journal already counted, while a
    // retry after a failed first attempt (pinned dir, watermark still 0) has not been counted.
    incrementPlans: (stored?.messageCount ?? 0) === 0,
  })
  if (result === null) {
    // Summary write failed: the shared writer keeps `state.md` as the durable retry
    // marker. Do NOT advance the message-count watermark, so a later idle with the same
    // count retries the summary instead of short-circuiting and losing it — but DO pin
    // the allocated directory/title, so the retry rewrites this directory (and its
    // state.md) rather than allocating a fresh counter and orphaning this one.
    await ctx.storage.set(storageKey, {
      messageCount: stored?.messageCount ?? 0,
      planDir: state.plan_dir,
      title: state.plan_title,
    })
    return
  }

  await ctx.storage.set(storageKey, {
    messageCount: messages.length,
    planDir: state.plan_dir,
    title: state.plan_title,
  })
}

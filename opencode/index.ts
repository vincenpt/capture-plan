// index.ts — OpenCode server-plugin entrypoint (thin wiring)
//
// This is the thin server-part entrypoint OpenCode loads for the capture-plan OpenCode
// plugin. It wires the reusable capture core for the OpenCode harness: registers the
// harness-identity and summarizer seams, syncs the managed Bases once, and routes
// session events onto the orchestrator (onSessionIdle) and creates the per-session document
// on `session.created`. All vault work for one session runs on a per-session promise chain
// (`enqueueForSession`) so the shared event loop never awaits the Obsidian CLI; the captures
// themselves additionally run one at a time on a process-wide lane (`runOnCaptureLane`)
// because they share the daily journal and plan counter. No capture
// business logic lives here — that stays in capture.ts.

import { tmpdir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"

import { syncBasesAsync } from "../hooks/lib/bases.ts"
import { loadConfig } from "../hooks/lib/config.ts"
import { setHarnessInfoProvider } from "../hooks/lib/harness.ts"
import { createSessionDocAsync } from "../hooks/lib/session-doc.ts"
import { setSummarizer } from "../hooks/lib/summarizer.ts"
import { getProjectName } from "../hooks/lib/text.ts"
import type { Config } from "../hooks/lib/types.ts"
import {
  type PluginContext as CorePluginContext,
  makeOpenCodeSummarizer,
  onSessionIdle,
  SESSION_DOC_PREFIX,
} from "./capture.ts"
import { type RuntimeContext, type RuntimeRegistration, registerRuntime } from "./runtime.ts"
import { ownsDirectory, resolveSessionTarget } from "./session-target.ts"

/** Debug-log path for base-management failures (written to the OS temp dir). */
const BASES_DEBUG_LOG = join(tmpdir(), "capture-opencode-debug.log")

/** Event types that drive an OpenCode capture (execution succeeded) or a Bases re-check
 *  (created). The deprecated `session.idle` is not subscribed: every completed run also
 *  emits `session.execution.succeeded`, so listening to both captured each run twice. */
const CAPTURE_EVENT_TYPES: string[] = ["session.execution.succeeded", "session.created"]

/** True once the managed Bases have been synced for this plugin process. */
let basesSynced = false

/** The sync currently running, if any — shared so overlapping triggers (setup plus an
 *  early `session.created`) never run two reconciliations against the vault at once. */
let basesSyncInFlight: Promise<void> | null = null

/** Per-session promise chains: the tail of each session's queued vault work. */
const sessionChains = new Map<string, Promise<void>>()

/** Queue `task` behind all earlier work for `sessionID`. Tasks of one session run in order;
 *  different sessions run concurrently. A failing task is logged and never breaks the chain,
 *  and the map entry is dropped once the chain's tail settles. Returns immediately. */
function enqueueForSession(sessionID: string, task: () => Promise<void>): void {
  const previous = sessionChains.get(sessionID) ?? Promise.resolve()
  const tail: Promise<void> = previous
    .then(task)
    .catch((err: unknown) => {
      console.error("[capture-plan] session task failed:", err)
    })
    .then(() => {
      if (sessionChains.get(sessionID) === tail) sessionChains.delete(sessionID)
    })
  sessionChains.set(sessionID, tail)
}

/** Tail of the process-wide capture lane. Every `onSessionIdle` capture runs here, one at a
 *  time across ALL sessions: captures read-modify-write shared vault state (the daily
 *  journal's callouts and frontmatter, the plan-directory counter) across awaited CLI calls,
 *  and the summarizer seam is module-global. Session-doc creation stays off the lane, so a
 *  hung doc creation for one session never blocks another session's capture; each CLI call's
 *  watchdog bounds how long a capture can hold the lane. */
let captureLane: Promise<void> = Promise.resolve()

/** Run `task` after every capture already on the lane. The returned promise settles with the
 *  task (rejections reach the caller's session chain for logging), while the lane itself
 *  swallows them so one failed capture never poisons later ones. */
function runOnCaptureLane(task: () => Promise<void>): Promise<void> {
  const run = captureLane.then(task)
  captureLane = run.catch(() => {})
  return run
}

/** One server event yielded by `ctx.event.subscribe()`. In OpenCode 2.x every event is an
 *  envelope `{ id, created, type, location?: { directory }, data: { … } }` with the payload
 *  under `data`; reads stay structurally guarded rather than trusting the shape. */
interface OpencodeEvent {
  type: string
  [key: string]: unknown
}

/** Event subscription surface used by setup (minimal structural view of the SDK). */
interface EventContext {
  subscribe(options?: { types?: string[]; signal?: AbortSignal }): AsyncIterable<OpencodeEvent>
}

/** Full OpenCode plugin context for this entrypoint: the minimal capture-core view plus
 *  the `location` and `event` domains and the `session.get` lookup the wiring consumes. */
interface PluginContext extends CorePluginContext, RuntimeContext {
  location: { directory: string }
  event: EventContext
  session: CorePluginContext["session"] & {
    get(opts: { sessionID: string }): Promise<unknown>
  }
}

/** Sync the managed Bases, closing the gate only when a sync actually ran. A disabled or
 *  failed sync leaves the gate open so the `session.created` re-check can retry on a later
 *  session. Concurrent callers share the in-flight run. Never rejects. */
function syncBasesOnce(config: Config): Promise<void> {
  if (basesSynced) return Promise.resolve()
  if (basesSyncInFlight) return basesSyncInFlight
  basesSyncInFlight = (async () => {
    try {
      const result = await syncBasesAsync(config, BASES_DEBUG_LOG)
      if (result.synced) basesSynced = true
    } catch {
      // Leave basesSynced false so the session.created re-check can retry.
    } finally {
      basesSyncInFlight = null
    }
  })()
  return basesSyncInFlight
}

/** Narrow an unknown value to a plain object record, else null. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** A non-blank trimmed string, else null. */
function asNonBlank(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

/** The session id carried in an event envelope's `data`, else null. */
function readEventSessionId(event: OpencodeEvent): string | null {
  return asNonBlank(asRecord(event.data)?.sessionID)
}

/** The directory on an event envelope's optional `location`, else null. */
function readEventDirectory(event: OpencodeEvent): string | null {
  return asNonBlank(asRecord(event.location)?.directory)
}

/** The epoch-ms `created` of an event envelope as an ISO string, else the current time. */
function readEventStartedAt(event: OpencodeEvent): string {
  const created = event.created
  if (typeof created === "number" && Number.isFinite(created))
    return new Date(created).toISOString()
  return new Date().toISOString()
}

/** `providerID/id` for a `Model.Ref`-shaped value, else undefined. */
function readModelRef(value: unknown): string | undefined {
  const model = asRecord(value)
  const id = asNonBlank(model?.id)
  if (!id) return undefined
  const providerID = asNonBlank(model?.providerID)
  return providerID ? `${providerID}/${id}` : id
}

/** Create the session document for a new top-level session (when sessions are enabled) and
 *  remember its path for the idle capture. The project directory comes from `data.location`,
 *  else the session's own `Session.Info.location`, else the envelope location, else the
 *  plugin location. Runs on the session's chain, never on the capture lane. */
async function createSessionDocForEvent(
  ctx: PluginContext,
  sessionID: string,
  data: Record<string, unknown>,
  event: OpencodeEvent,
): Promise<void> {
  const known =
    asNonBlank(asRecord(data.location)?.directory) ??
    (await resolveSessionTarget(ctx, sessionID)).directory ??
    readEventDirectory(event)
  // Another location's plugin instance creates that session's document.
  if (!ownsDirectory(ctx.location.directory, known)) return
  const dir = known ?? ctx.location.directory
  const config = await loadConfig(dir)
  if (config.session.enabled !== true) return
  const docPath = await createSessionDocAsync({
    sessionId: sessionID,
    session: config.session,
    vault: config.vault,
    project: getProjectName(dir, config.project_name),
    started: readEventStartedAt(event),
    model: readModelRef(data.model),
    harness: "opencode",
    ocVersion: asNonBlank(data.version) ?? undefined,
  })
  if (docPath) await ctx.storage.set(`${SESSION_DOC_PREFIX}${sessionID}`, docPath)
}

/** Route one server event onto the per-session chains. Never awaits vault work and never
 *  throws — task failures are logged by the chain; callers still catch synchronous faults. */
function handleEvent(ctx: PluginContext, config: Config, event: OpencodeEvent): void {
  if (event.type === "session.execution.succeeded") {
    const sessionID = readEventSessionId(event)
    if (!sessionID) return
    enqueueForSession(sessionID, async () => {
      const target = await resolveSessionTarget(ctx, sessionID)
      if (target.isChild) return
      const known = target.directory ?? readEventDirectory(event)
      // Every loaded location's instance sees this event; only the session's own captures.
      if (!ownsDirectory(ctx.location.directory, known)) return
      const directory = known ?? ctx.location.directory
      await runOnCaptureLane(() => onSessionIdle(ctx, { sessionID, directory }))
    })
    return
  }
  if (event.type === "session.created") {
    // Fire-and-forget: a slow or hung Obsidian CLI must not hold up idle captures queued
    // behind this event on the same subscription.
    void syncBasesOnce(config)
    const data = asRecord(event.data)
    const sessionID = readEventSessionId(event)
    // Child (subagent) sessions get no document of their own.
    if (!data || !sessionID || asNonBlank(data.parentID)) return
    enqueueForSession(sessionID, () => createSessionDocForEvent(ctx, sessionID, data, event))
  }
}

/** Start the event loop and return a cleanup that aborts the subscription. */
function subscribe(ctx: PluginContext, config: Config): () => void {
  const controller = new AbortController()
  void (async () => {
    try {
      for await (const event of ctx.event.subscribe({
        types: CAPTURE_EVENT_TYPES,
        signal: controller.signal,
      })) {
        try {
          handleEvent(ctx, config, event)
        } catch (err) {
          console.error("[capture-plan] event handler failed:", err)
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        console.error("[capture-plan] event stream failed:", err)
      }
    }
  })()
  return () => controller.abort()
}

/**
 * The OpenCode capture-plan server plugin.
 *
 * `setup` wires the shared core for this harness and returns a cleanup that aborts the
 * event subscription and disposes the runtime tool/skill registrations when the plugin
 * unloads (so a reload does not leave stale or duplicate tools). The cleanup is idempotent.
 */
export default Plugin.define({
  id: "capture-plan",
  async setup(ctx: PluginContext) {
    const config = await loadConfig(ctx.location.directory)
    setHarnessInfoProvider(() => ({ harness: "opencode", version: ctx.app.version }))
    setSummarizer(makeOpenCodeSummarizer(ctx, config))
    // Not awaited: each Obsidian CLI call may take up to its watchdog timeout, and setup
    // must not stall OpenCode's server start on the vault.
    void syncBasesOnce(config)
    // Runtime tools and skills are additive: a registration failure must not stop capture.
    let runtime: RuntimeRegistration | null = null
    try {
      runtime = await registerRuntime(ctx)
    } catch (err) {
      console.error("[capture-plan] runtime registration failed:", err)
    }

    const unsubscribe = subscribe(ctx, config)
    let cleanedUp = false
    return async () => {
      if (cleanedUp) return
      cleanedUp = true
      unsubscribe()
      try {
        await runtime?.dispose()
      } catch (err) {
        console.error("[capture-plan] runtime disposal failed:", err)
      }
    }
  },
})

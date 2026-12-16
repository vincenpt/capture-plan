// index.ts — OpenCode server-plugin entrypoint (thin wiring)
//
// This is the thin server-part entrypoint OpenCode loads for the capture-plan OpenCode
// plugin. It wires the reusable capture core for the OpenCode harness: registers the
// harness-identity and summarizer seams, syncs the managed Bases once, and routes
// session events onto the orchestrator (onSessionIdle). No capture business logic lives
// here — that stays in capture.ts.

import { tmpdir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin"

import { syncBasesAsync } from "../hooks/lib/bases.ts"
import { loadConfig } from "../hooks/lib/config.ts"
import { setHarnessInfoProvider } from "../hooks/lib/harness.ts"
import { setSummarizer } from "../hooks/lib/summarizer.ts"
import type { Config } from "../hooks/lib/types.ts"
import {
  type PluginContext as CorePluginContext,
  makeOpenCodeSummarizer,
  onSessionIdle,
} from "./capture.ts"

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
interface PluginContext extends CorePluginContext {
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

/** What a capture needs to know about a session before running. */
interface SessionTarget {
  /** True for a subagent child session (`parentID` set); its work belongs to the parent. */
  isChild: boolean
  /** The session's own working directory, when the lookup succeeded. */
  directory: string | null
}

/** Look the session up via `ctx.session.get`. A failed lookup yields an unknown target
 *  (not a child, no directory) so the caller falls back rather than dropping the capture. */
async function resolveSessionTarget(ctx: PluginContext, sessionID: string): Promise<SessionTarget> {
  try {
    const info = asRecord(await ctx.session.get({ sessionID }))
    return {
      isChild: asNonBlank(info?.parentID) !== null,
      directory: asNonBlank(asRecord(info?.location)?.directory),
    }
  } catch {
    return { isChild: false, directory: null }
  }
}

/** Route one server event. Never throws — callers catch and log. */
async function handleEvent(
  ctx: PluginContext,
  config: Config,
  event: OpencodeEvent,
): Promise<void> {
  if (event.type === "session.execution.succeeded") {
    const sessionID = readEventSessionId(event)
    if (!sessionID) return
    const target = await resolveSessionTarget(ctx, sessionID)
    if (target.isChild) return
    const directory = target.directory ?? readEventDirectory(event) ?? ctx.location.directory
    await onSessionIdle(ctx, { sessionID, directory })
    return
  }
  if (event.type === "session.created") {
    // Fire-and-forget: a slow or hung Obsidian CLI must not hold up idle captures queued
    // behind this event on the same subscription.
    void syncBasesOnce(config)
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
          await handleEvent(ctx, config, event)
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
 * event subscription when the plugin unloads.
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

    return subscribe(ctx, config)
  },
})

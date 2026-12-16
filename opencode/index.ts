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

/** Event types that drive an OpenCode capture (idle/succeeded) or a Bases re-check
 *  (created). */
const CAPTURE_EVENT_TYPES: string[] = [
  "session.idle",
  "session.execution.succeeded",
  "session.created",
]

/** True once the managed Bases have been synced for this plugin process. */
let basesSynced = false

/** The sync currently running, if any — shared so overlapping triggers (setup plus an
 *  early `session.created`) never run two reconciliations against the vault at once. */
let basesSyncInFlight: Promise<void> | null = null

/** One server event yielded by `ctx.event.subscribe()`. Payload fields may be present
 *  top-level or nested under `properties` depending on the OpenCode version, so every
 *  read goes through {@link readEventString}. */
interface OpencodeEvent {
  type: string
  [key: string]: unknown
}

/** Event subscription surface used by setup (minimal structural view of the SDK). */
interface EventContext {
  subscribe(options?: { types?: string[]; signal?: AbortSignal }): AsyncIterable<OpencodeEvent>
}

/** Full OpenCode plugin context for this entrypoint: the minimal capture-core view plus
 *  the `location` and `event` domains the wiring consumes. */
interface PluginContext extends CorePluginContext {
  location: { directory: string }
  event: EventContext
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

/** Read a string field from an event, checking both the top level and `properties`. */
function readEventString(event: OpencodeEvent, key: string): string | null {
  const direct = event[key]
  if (typeof direct === "string" && direct.trim()) return direct.trim()
  const props = event.properties
  if (typeof props === "object" && props !== null && !Array.isArray(props)) {
    const nested = (props as Record<string, unknown>)[key]
    if (typeof nested === "string" && nested.trim()) return nested.trim()
  }
  return null
}

/** Resolve a session id from an idle/succeeded event, tolerating variable casing. */
function readEventSessionId(event: OpencodeEvent): string | null {
  return (
    readEventString(event, "sessionID") ??
    readEventString(event, "sessionId") ??
    readEventString(event, "session_id")
  )
}

/** Route one server event. Never throws — callers catch and log. */
async function handleEvent(
  ctx: PluginContext,
  config: Config,
  event: OpencodeEvent,
): Promise<void> {
  if (event.type === "session.idle" || event.type === "session.execution.succeeded") {
    const sessionID = readEventSessionId(event)
    if (!sessionID) return
    const directory = readEventString(event, "directory") ?? ctx.location.directory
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

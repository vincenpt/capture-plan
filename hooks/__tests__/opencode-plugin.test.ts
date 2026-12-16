// opencode-plugin.test.ts — OpenCode server-plugin entrypoint wiring (opencode/index.ts)
//
// The real `@opencode/plugin` SDK is not installed in this repo, so it is replaced with a
// pass-through `Plugin.define` via mock.module (nothing else imports it, so the mock cannot
// leak into other suites). The plugin's `setup` is then driven with a stub context whose
// `event.subscribe()` is a hand-fed async queue, and the routing is observed through the
// stub's `session.context` and a spy on the Bases sync.

import { afterAll, beforeAll, describe, expect, it, mock, spyOn } from "bun:test"
import * as basesModule from "../lib/bases.ts"
import * as configModule from "../lib/config.ts"
import { getHarnessInfo, setHarnessInfoProvider } from "../lib/harness.ts"
import { setSummarizer } from "../lib/summarizer.ts"
import type { Config } from "../shared.ts"

mock.module("@opencode/plugin", () => ({
  Plugin: { define: <T>(definition: T): T => definition },
}))

const config: Config = {
  vault: "TestVault",
  plan: { path: "Claude/Plans", date_scheme: "calendar" },
  journal: { path: "Claude/Journal", date_scheme: "calendar" },
  skills: { path: "Claude/Skills", date_scheme: "calendar" },
  session: { enabled: false, path: "Claude/Sessions" },
  bases: { enabled: true, path: "Claude/Bases" },
}

/** A server event as the stub stream yields it. */
type TestEvent = { type: string; [key: string]: unknown }

/** Hand-fed async event stream. `push` resolves once the consumer has fully handled the
 *  event (i.e. asked for the next one), so assertions run after routing completes. */
function makeEventQueue(): {
  subscribe: (opts?: { types?: string[]; signal?: AbortSignal }) => AsyncIterable<TestEvent>
  push: (event: TestEvent) => Promise<void>
  lastOptions: () => { types?: string[]; signal?: AbortSignal } | undefined
} {
  const pending: Array<{ event: TestEvent; handled: () => void }> = []
  let wake: (() => void) | null = null
  let options: { types?: string[]; signal?: AbortSignal } | undefined

  return {
    subscribe(opts) {
      options = opts
      return {
        async *[Symbol.asyncIterator]() {
          while (!opts?.signal?.aborted) {
            const next = pending.shift()
            if (!next) {
              await new Promise<void>((resolve) => {
                wake = resolve
                opts?.signal?.addEventListener("abort", () => resolve(), { once: true })
              })
              continue
            }
            yield next.event
            // Control returns here only when the consumer asks for the next event,
            // i.e. after it finished handling this one.
            next.handled()
          }
        },
      }
    },
    push(event) {
      return new Promise<void>((resolve) => {
        pending.push({ event, handled: resolve })
        wake?.()
        wake = null
      })
    },
    lastOptions: () => options,
  }
}

/** A promise whose settlement the test controls. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

interface PluginDefinition {
  id: string
  setup: (ctx: unknown) => Promise<() => void>
}

const contextCalls: string[] = []
const loadConfigDirs: (string | undefined)[] = []
let failNextContext = false
const queue = makeEventQueue()

const ctx = {
  app: { version: "9.9.9" },
  location: { directory: "/proj/setup-dir" },
  event: { subscribe: queue.subscribe },
  session: {
    context: async ({ sessionID }: { sessionID: string }) => {
      contextCalls.push(sessionID)
      if (failNextContext) {
        failNextContext = false
        throw new Error("context unavailable")
      }
      // No messages → no capture: routing is observable without any vault writes.
      return []
    },
  },
  storage: { get: async () => undefined, set: async () => {} },
  experimental: { generate: { text: async () => ({ text: "" }) } },
}

let loadSpy: ReturnType<typeof spyOn>
let errorSpy: ReturnType<typeof spyOn>

beforeAll(() => {
  loadSpy = spyOn(configModule, "loadConfig").mockImplementation(async (dir?: string) => {
    loadConfigDirs.push(dir)
    return config
  })
  errorSpy = spyOn(console, "error").mockImplementation(() => {})
})

afterAll(() => {
  loadSpy.mockRestore()
  errorSpy.mockRestore()
  setHarnessInfoProvider(null)
  setSummarizer(null)
})

describe("opencode plugin entrypoint", () => {
  // One plugin instance for the whole suite: the Bases gate is per-process module state,
  // so these steps run in order against the same setup.
  let cleanup: (() => void) | undefined
  const firstSync = deferred<basesModule.SyncBasesResult>()
  const syncResults: Promise<basesModule.SyncBasesResult>[] = [
    firstSync.promise,
    Promise.resolve({ synced: true, written: [], created: [] }),
  ]
  const syncSpy = spyOn(basesModule, "syncBasesAsync").mockImplementation(
    () => syncResults.shift() ?? Promise.resolve({ synced: true, written: [], created: [] }),
  )

  afterAll(() => {
    cleanup?.()
    syncSpy.mockRestore()
  })

  it("defines the capture-plan plugin", async () => {
    const plugin = (await import("../../opencode/index.ts")).default as unknown as PluginDefinition
    expect(plugin.id).toBe("capture-plan")
    expect(typeof plugin.setup).toBe("function")
  })

  it("setup resolves without waiting on the Bases sync (Obsidian may be slow or down)", async () => {
    const plugin = (await import("../../opencode/index.ts")).default as unknown as PluginDefinition
    const raced = await Promise.race([
      plugin.setup(ctx).then((fn) => {
        cleanup = fn
        return "setup-done" as const
      }),
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 1_000)),
    ])
    expect(raced).toBe("setup-done")
    expect(typeof cleanup).toBe("function")
    expect(syncSpy).toHaveBeenCalledTimes(1)
    expect(loadConfigDirs[0]).toBe("/proj/setup-dir")
  })

  it("registers the opencode harness identity", () => {
    expect(getHarnessInfo()).toEqual({ harness: "opencode", version: "9.9.9" })
  })

  it("subscribes only to the capture event types", () => {
    expect(queue.lastOptions()?.types).toEqual([
      "session.idle",
      "session.execution.succeeded",
      "session.created",
    ])
  })

  it("does not start a second Bases sync while the first is still in flight", async () => {
    await queue.push({ type: "session.created" })
    expect(syncSpy).toHaveBeenCalledTimes(1)
  })

  it("retries the Bases sync on session.created after a sync that did not complete", async () => {
    firstSync.resolve({ synced: false, written: [], created: [] })
    await firstSync.promise
    await queue.push({ type: "session.created" })
    // Let the fire-and-forget retry settle.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(syncSpy).toHaveBeenCalledTimes(2)
  })

  it("stops re-syncing once a sync has succeeded", async () => {
    await queue.push({ type: "session.created" })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(syncSpy).toHaveBeenCalledTimes(2)
  })

  it("routes session.idle with a top-level sessionID onto the capture", async () => {
    await queue.push({ type: "session.idle", sessionID: "ses_top" })
    expect(contextCalls).toEqual(["ses_top"])
    // No event directory → falls back to the plugin's location.
    expect(loadConfigDirs.at(-1)).toBe("/proj/setup-dir")
  })

  it("reads sessionID and directory nested under properties (session.execution.succeeded)", async () => {
    await queue.push({
      type: "session.execution.succeeded",
      properties: { sessionID: " ses_nested ", directory: "/proj/other" },
    })
    expect(contextCalls.at(-1)).toBe("ses_nested")
    expect(loadConfigDirs.at(-1)).toBe("/proj/other")
  })

  it("accepts sessionId / session_id spellings", async () => {
    await queue.push({ type: "session.idle", sessionId: "ses_camel" })
    await queue.push({ type: "session.idle", properties: { session_id: "ses_snake" } })
    expect(contextCalls.slice(-2)).toEqual(["ses_camel", "ses_snake"])
  })

  it("ignores an idle event without any session id", async () => {
    const before = contextCalls.length
    await queue.push({ type: "session.idle", sessionID: "   " })
    await queue.push({ type: "session.idle", properties: { sessionID: 42 } })
    expect(contextCalls.length).toBe(before)
  })

  it("keeps consuming events after a handler throws", async () => {
    failNextContext = true
    await queue.push({ type: "session.idle", sessionID: "ses_boom" })
    await queue.push({ type: "session.idle", sessionID: "ses_after" })
    expect(contextCalls.slice(-2)).toEqual(["ses_boom", "ses_after"])
    expect(errorSpy).toHaveBeenCalled()
  })

  it("cleanup aborts the event subscription", () => {
    cleanup?.()
    expect(queue.lastOptions()?.signal?.aborted).toBe(true)
  })
})

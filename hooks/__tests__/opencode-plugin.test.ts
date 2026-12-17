// opencode-plugin.test.ts — OpenCode server-plugin entrypoint wiring (opencode/index.ts)
//
// The real `@opencode/plugin` SDK is not installed in this repo, so it is replaced with a
// pass-through `Plugin.define` via mock.module (nothing else imports it, so the mock cannot
// leak into other suites). The plugin's `setup` is then driven with a stub context whose
// `event.subscribe()` is a hand-fed async queue, and the routing is observed through the
// stub's `session.context` and a spy on the Bases sync.

import { afterAll, afterEach, beforeAll, describe, expect, it, mock, spyOn } from "bun:test"
import * as basesModule from "../lib/bases.ts"
import * as configModule from "../lib/config.ts"
import { getHarnessInfo, setHarnessInfoProvider } from "../lib/harness.ts"
import * as sessionDocModule from "../lib/session-doc.ts"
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

/** Let the per-session chains run: the event loop only enqueues vault work, so handlers
 *  finish after `push` resolves. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

interface PluginDefinition {
  id: string
  setup: (ctx: unknown) => Promise<() => void | Promise<void>>
}

const contextCalls: string[] = []
const loadConfigDirs: (string | undefined)[] = []
let failNextContext = false
/** Per-session gates: `session.context` for that session waits on its gate (after recording
 *  the call), so a test can hold a capture open. */
const contextGates = new Map<string, Promise<void>>()
const queue = makeEventQueue()

/** A `SessionInfo` as `ctx.session.get` returns it in @opencode/client 2.5.1. */
function sessionInfo(id: string, directory: string, parentID?: string): Record<string, unknown> {
  return {
    id,
    ...(parentID ? { parentID } : {}),
    projectID: "prj_test",
    agent: "build",
    model: { id: "anthropic/claude-opus-4-6", providerID: "openrouter" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 1_765_000_000_000, updated: 1_765_000_001_000 },
    location: { directory },
  }
}

/** Sessions known to the stub's `session.get`; an unknown id makes `get` reject. */
const sessions = new Map<string, Record<string, unknown>>([
  ["ses_a", sessionInfo("ses_a", "/proj/session-a")],
  ["ses_child", sessionInfo("ses_child", "/proj/session-a", "ses_a")],
  ["ses_boom", sessionInfo("ses_boom", "/proj/session-a")],
  ["ses_after", sessionInfo("ses_after", "/proj/session-a")],
  // Same location as the plugin, reported with the other separator style.
  ["ses_b", sessionInfo("ses_b", "\\proj\\session-a")],
  ["ses_ser", sessionInfo("ses_ser", "/proj/session-a/")],
  // A session owned by another plugin instance (OpenCode loads one per location).
  ["ses_other", sessionInfo("ses_other", "/proj/elsewhere")],
])

/** A 2.5.1 event envelope: payload under `data`, optional envelope `location`. */
function envelope(
  type: string,
  data: Record<string, unknown>,
  location?: { directory: string },
): TestEvent {
  return {
    id: `evt_${type}`,
    created: 1_765_000_002_000,
    type,
    ...(location ? { location } : {}),
    data,
  }
}

/** Tools and skills the stub's `tool.transform` / `skill.transform` editors received. */
const addedTools: unknown[] = []
const addedSkills: unknown[] = []
/** Registrations disposed so far (`"tool"` / `"skill"`), via the plugin's cleanup. */
const disposedRegistrations: string[] = []

/** Every `ctx.storage.set` the plugin made, in order. */
const storageSets: [string, unknown][] = []

const ctx = {
  app: { version: "9.9.9" },
  tool: {
    transform: async (cb: (editor: { add(t: unknown): void }) => void) => {
      cb({ add: (t) => addedTools.push(t) })
      return { dispose: async () => void disposedRegistrations.push("tool") }
    },
  },
  skill: {
    transform: async (cb: (editor: { add(s: unknown): void }) => void) => {
      cb({ add: (s) => addedSkills.push(s) })
      return { dispose: async () => void disposedRegistrations.push("skill") }
    },
  },
  location: { directory: "/proj/session-a" },
  event: { subscribe: queue.subscribe },
  session: {
    get: async ({ sessionID }: { sessionID: string }) => {
      const info = sessions.get(sessionID)
      if (!info) throw new Error(`session not found: ${sessionID}`)
      return info
    },
    context: async ({ sessionID }: { sessionID: string }) => {
      contextCalls.push(sessionID)
      const gate = contextGates.get(sessionID)
      if (gate) await gate
      if (failNextContext) {
        failNextContext = false
        throw new Error("context unavailable")
      }
      // No messages → no capture: routing is observable without any vault writes.
      return []
    },
  },
  storage: {
    get: async () => undefined,
    set: async (key: string, value: unknown) => {
      storageSets.push([key, value])
    },
  },
  experimental: { generate: { text: async () => ({ text: "" }) } },
}

let loadSpy: ReturnType<typeof spyOn>
let createDocSpy: ReturnType<typeof spyOn>
let errorSpy: ReturnType<typeof spyOn>

beforeAll(() => {
  loadSpy = spyOn(configModule, "loadConfig").mockImplementation(async (dir?: string) => {
    loadConfigDirs.push(dir)
    return config
  })
  createDocSpy = spyOn(sessionDocModule, "createSessionDocAsync").mockImplementation(
    async (opts) => `Claude/Sessions/${opts.sessionId}.md`,
  )
  errorSpy = spyOn(console, "error").mockImplementation(() => {})
})

afterAll(() => {
  loadSpy.mockRestore()
  createDocSpy.mockRestore()
  errorSpy.mockRestore()
  setHarnessInfoProvider(null)
  setSummarizer(null)
})

describe("opencode plugin entrypoint", () => {
  // One plugin instance for the whole suite: the Bases gate is per-process module state,
  // so these steps run in order against the same setup.
  let cleanup: (() => void | Promise<void>) | undefined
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
    expect(loadConfigDirs[0]).toBe("/proj/session-a")
  })

  it("registers the runtime tools and skills during setup", () => {
    expect(addedTools).toHaveLength(3)
    expect(addedSkills).toHaveLength(3)
  })

  it("registers the opencode harness identity", () => {
    expect(getHarnessInfo()).toEqual({ harness: "opencode", version: "9.9.9" })
  })

  it("subscribes to execution.succeeded and created, not the deprecated session.idle", () => {
    expect(queue.lastOptions()?.types).toEqual(["session.execution.succeeded", "session.created"])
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

  it("captures on session.execution.succeeded, reading the session id from data", async () => {
    await queue.push(envelope("session.execution.succeeded", { sessionID: "ses_a" }))
    await settle()
    expect(contextCalls).toEqual(["ses_a"])
  })

  it("loads config from the session's own directory, not the plugin location", async () => {
    await queue.push(envelope("session.execution.succeeded", { sessionID: "ses_b" }))
    await settle()
    expect(loadConfigDirs.at(-1)).toBe("\\proj\\session-a")
  })

  it("skips sessions that belong to another plugin location", async () => {
    const before = contextCalls.length
    await queue.push(envelope("session.execution.succeeded", { sessionID: "ses_other" }))
    await settle()
    expect(contextCalls.length).toBe(before)
  })

  it("skips an unknown session whose event location is another plugin's", async () => {
    const before = contextCalls.length
    await queue.push(
      envelope(
        "session.execution.succeeded",
        { sessionID: "ses_unknown" },
        { directory: "/proj/elsewhere" },
      ),
    )
    await settle()
    expect(contextCalls.length).toBe(before)
  })

  it("skips subagent child sessions (parentID set)", async () => {
    const before = contextCalls.length
    await queue.push(envelope("session.execution.succeeded", { sessionID: "ses_child" }))
    await settle()
    expect(contextCalls.length).toBe(before)
  })

  it("falls back to the event location when the session lookup fails", async () => {
    await queue.push(
      envelope(
        "session.execution.succeeded",
        { sessionID: "ses_unknown" },
        { directory: "/proj/session-a/" },
      ),
    )
    await settle()
    expect(contextCalls.at(-1)).toBe("ses_unknown")
    expect(loadConfigDirs.at(-1)).toBe("/proj/session-a/")
  })

  it("ignores the deprecated session.idle (succeeded already covers the run)", async () => {
    const before = contextCalls.length
    await queue.push(envelope("session.idle", { sessionID: "ses_a" }))
    await settle()
    expect(contextCalls.length).toBe(before)
  })

  it("ignores events whose data carries no usable session id", async () => {
    const before = contextCalls.length
    await queue.push(envelope("session.execution.succeeded", { sessionID: "   " }))
    await queue.push(envelope("session.execution.succeeded", { sessionID: 42 }))
    await queue.push({ type: "session.execution.succeeded", sessionID: "ses_a" })
    await settle()
    expect(contextCalls.length).toBe(before)
  })

  it("serializes different sessions' captures on one process-wide lane", async () => {
    const gate = deferred<void>()
    contextGates.set("ses_a", gate.promise)
    const before = contextCalls.length
    try {
      await queue.push(envelope("session.execution.succeeded", { sessionID: "ses_a" }))
      await queue.push(envelope("session.execution.succeeded", { sessionID: "ses_b" }))
      await settle()
      // ses_a's capture is still running: ses_b's capture must not have started.
      expect(contextCalls.slice(before)).toEqual(["ses_a"])
    } finally {
      // Always release ses_a so a failure here cannot wedge later tests' captures.
      contextGates.delete("ses_a")
      gate.resolve()
    }
    await settle()
    expect(contextCalls.slice(before)).toEqual(["ses_a", "ses_b"])
  })

  it("keeps consuming events after a handler throws", async () => {
    failNextContext = true
    await queue.push(envelope("session.execution.succeeded", { sessionID: "ses_boom" }))
    await queue.push(envelope("session.execution.succeeded", { sessionID: "ses_after" }))
    await settle()
    expect(contextCalls.slice(-2)).toEqual(["ses_boom", "ses_after"])
    expect(errorSpy).toHaveBeenCalled()
  })

  describe("session documents", () => {
    /** A `session.created` envelope as 2.5.1 emits it. */
    function created(sessionID: string, extra: Record<string, unknown> = {}): TestEvent {
      return {
        ...envelope("session.created", {
          sessionID,
          location: { directory: "/proj/session-a" },
          model: { id: "anthropic/claude-opus-4-6", providerID: "openrouter" },
          version: "2.5.1",
          projectID: "prj",
          slug: "s",
          ...extra,
        }),
      }
    }

    afterEach(() => {
      config.session.enabled = false
      createDocSpy.mockClear()
      storageSets.length = 0
    })

    it("creates the session doc on session.created when sessions are enabled", async () => {
      config.session.enabled = true
      await queue.push(created("ses_a"))
      await settle()

      expect(createDocSpy).toHaveBeenCalledTimes(1)
      const opts = createDocSpy.mock.calls[0][0]
      expect(opts.sessionId).toBe("ses_a")
      expect(opts.harness).toBe("opencode")
      expect(opts.ocVersion).toBe("2.5.1")
      expect(opts.started).toBe("2025-12-06T05:46:42.000Z")
      expect(opts.model).toBe("openrouter/anthropic/claude-opus-4-6")
      expect(opts.session).toEqual(config.session)
      expect(opts.vault).toBe("TestVault")
      expect(loadConfigDirs.at(-1)).toBe("/proj/session-a")
      expect(storageSets).toContainEqual(["oc-sessiondoc:ses_a", "Claude/Sessions/ses_a.md"])
    })

    it("resolves the session's directory via session.get when data.location is absent", async () => {
      config.session.enabled = true
      const event = created("ses_b")
      const data = event.data as Record<string, unknown>
      delete data.location
      await queue.push(event)
      await settle()

      expect(createDocSpy).toHaveBeenCalledTimes(1)
      expect(loadConfigDirs.at(-1)).toBe("\\proj\\session-a")
      expect(createDocSpy.mock.calls[0][0].project).toBe("session-a")
    })

    it("creates no session doc for a session in another plugin location", async () => {
      config.session.enabled = true
      await queue.push(created("ses_other", { location: { directory: "/proj/elsewhere" } }))
      await settle()
      expect(createDocSpy).not.toHaveBeenCalled()
      expect(storageSets).toEqual([])
    })

    it("creates no session doc for child sessions or when disabled", async () => {
      config.session.enabled = true
      await queue.push(created("ses_child", { parentID: "ses_a" }))
      await settle()
      config.session.enabled = false
      await queue.push(created("ses_a"))
      await settle()
      expect(createDocSpy).not.toHaveBeenCalled()
      expect(storageSets).toEqual([])
    })

    it("logs a failed doc creation and still runs that session's later work", async () => {
      config.session.enabled = true
      createDocSpy.mockImplementationOnce(async () => {
        throw new Error("obsidian exploded")
      })
      errorSpy.mockClear()
      await queue.push(created("ses_after"))
      await queue.push(envelope("session.execution.succeeded", { sessionID: "ses_after" }))
      const before = contextCalls.length
      await settle()
      expect(
        errorSpy.mock.calls.some((c: unknown[]) => c[0] === "[capture-plan] session task failed:"),
      ).toBe(true)
      expect(contextCalls.length).toBe(before + 1)
      expect(contextCalls.at(-1)).toBe("ses_after")
    })

    it("a hung doc creation does not block another session's capture", async () => {
      config.session.enabled = true
      createDocSpy.mockImplementationOnce(() => new Promise<string | null>(() => {}))
      await queue.push(created("ses_hung"))
      await queue.push(envelope("session.execution.succeeded", { sessionID: "ses_b" }))
      await settle()
      expect(createDocSpy).toHaveBeenCalledTimes(1)
      expect(contextCalls).toContain("ses_b")
    })

    it("runs a session's capture only after its doc creation settles", async () => {
      config.session.enabled = true
      const gate = deferred<string | null>()
      createDocSpy.mockImplementationOnce(() => gate.promise)
      await queue.push(created("ses_ser"))
      await queue.push(envelope("session.execution.succeeded", { sessionID: "ses_ser" }))
      await settle()
      expect(contextCalls).not.toContain("ses_ser")

      gate.resolve("Claude/Sessions/ses_ser.md")
      await settle()
      expect(contextCalls).toContain("ses_ser")
      expect(storageSets).toContainEqual(["oc-sessiondoc:ses_ser", "Claude/Sessions/ses_ser.md"])
    })
  })

  it("cleanup aborts the event subscription and disposes the runtime registrations", async () => {
    expect(disposedRegistrations).toEqual([])
    await cleanup?.()
    expect(queue.lastOptions()?.signal?.aborted).toBe(true)
    expect([...disposedRegistrations].sort()).toEqual(["skill", "tool"])
    // A second cleanup (e.g. the suite's afterAll) does not dispose again.
    await cleanup?.()
    expect(disposedRegistrations).toHaveLength(2)
  })
})

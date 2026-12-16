// opencode-capture.test.ts — OpenCode session-capture orchestrator
//
// Drives `onSessionIdle` with a stub `PluginContext` (session messages + storage + app
// version + summarizer seam), mocks the Obsidian CLI at the spawn seam, and asserts the
// artifacts the orchestrator produces: summary/tools-stats/tools-log notes, the journal
// callout, and idempotent re-capture (skip on unchanged messages, rewrite in place on new
// tool calls). No real OpenCode server is required.

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import {
  buildOpencodeState,
  makeOpenCodeSummarizer,
  onSessionIdle,
  type PluginContext,
  type SummarizerModelRef,
} from "../../opencode/capture.ts"
import type { OpenCodeMessage } from "../../opencode/ingest.ts"
import * as configModule from "../lib/config.ts"
import { setHarnessInfoProvider } from "../lib/harness.ts"
import * as spawn from "../lib/spawn.ts"
import * as summarizerModule from "../lib/summarizer.ts"
import type { Config } from "../shared.ts"

type SpawnResult = {
  exitCode: number
  success: boolean
  stdout: string
  stderr: string
}

const config: Config = {
  vault: "TestVault",
  plan: { path: "Claude/Plans", date_scheme: "calendar" },
  journal: { path: "Claude/Journal", date_scheme: "calendar" },
  skills: { path: "Claude/Skills", date_scheme: "calendar" },
  session: { enabled: false, path: "Claude/Sessions" },
  bases: { enabled: false, path: "Claude/Bases" },
}

const CREATE = 1_765_000_000_000

/** A user message in the parts-array shape. */
function user(text: string): OpenCodeMessage {
  return { type: "user", text }
}

/** An assistant message that writes a file (execution activity). */
function writeTurn(callId: string, filePath: string, text: string): OpenCodeMessage {
  return {
    role: "assistant",
    model: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    time: { created: CREATE, completed: CREATE + 1500 },
    tokens: { input: 100, output: 20, cache: { read: 50, write: 10 } },
    parts: [
      { type: "text", text },
      {
        type: "tool",
        tool: "write",
        id: callId,
        state: { status: "completed", input: { file_path: filePath, content: "x" } },
      },
    ],
  }
}

/** A tool-using assistant message with no text (used to append a new tool call). */
function editTurn(callId: string, filePath: string): OpenCodeMessage {
  return {
    role: "assistant",
    model: "openrouter/deepseek/deepseek-v4.1-flash-1017",
    time: { created: CREATE + 2000, completed: CREATE + 3000 },
    parts: [
      {
        type: "tool",
        tool: "edit",
        id: callId,
        state: {
          status: "completed",
          input: { file_path: filePath, old_string: "a", new_string: "b" },
        },
      },
    ],
  }
}

/** A starting session: a user prompt plus one write turn and its tool result. */
function makeMessages(): OpenCodeMessage[] {
  return [
    user("Add a feature"),
    writeTurn("call_1", "/proj/src/a.ts", "Implementing the feature now."),
    { role: "tool", parts: [{ type: "tool-result", callID: "call_1", result: "ok" }] },
  ]
}

/** Build a stub `PluginContext` whose messages and durable storage are mutable and inspectable. */
function makePluginStub(messages: () => OpenCodeMessage[]): {
  ctx: PluginContext
  storage: Map<string, unknown>
} {
  const storage = new Map<string, unknown>()
  const ctx: PluginContext = {
    app: { version: "0.1.0" },
    session: { context: async () => messages() },
    storage: {
      get: async (key) => storage.get(key),
      set: async (key, value) => {
        storage.set(key, value)
      },
    },
    experimental: {
      generate: { text: async () => ({ text: "" }) },
    },
  }
  return { ctx, storage }
}

/** Catch-all spawn spy: records every Obsidian CLI call, serves a sibling dir to `folders`
 *  (so a fresh capture allocates `008-`), and succeeds silently on everything else.
 *  `fail` lets a test force a non-zero exit for selected calls. */
function installRecorder(fail?: (cmd: string[]) => boolean): {
  restore: () => void
  calls: string[][]
} {
  const calls: string[][] = []
  const spy = spyOn(spawn, "runCommand").mockImplementation((cmd: string[]) => {
    calls.push([...cmd])
    const result: SpawnResult = { exitCode: 0, success: true, stdout: "", stderr: "" }
    if (cmd.includes("folders")) {
      const folderArg = cmd.find((c) => c.startsWith("folder=")) ?? ""
      result.stdout = `${folderArg.slice("folder=".length)}/007-existing`
    }
    if (fail?.(cmd)) {
      result.exitCode = 1
      result.success = false
    }
    const stream = (text: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text))
          controller.close()
        },
      })
    return {
      stdout: stream(result.stdout),
      stderr: stream(result.stderr),
      exited: Promise.resolve(result.exitCode),
      kill: () => {},
      pid: 1,
    }
  })
  return { restore: () => spy.mockRestore(), calls }
}

/** Filter recorded calls to Obsidian `create` invocations targeting the given note name. */
function createCallsFor(calls: string[][], noteName: string): string[][] {
  return calls.filter(
    (c) => c.includes("create") && c.some((a) => a.startsWith("path=") && a.endsWith(noteName)),
  )
}

/** Extract the `content=` argument from a recorded CLI call. */
function contentOf(call: string[]): string {
  return call.find((a) => a.startsWith("content="))?.slice("content=".length) ?? ""
}

/** Extract the plan directory (path before the trailing note name) from a create call. */
function dirOf(call: string[], noteName: string): string {
  const pathArg = call.find((a) => a.startsWith("path=")) ?? ""
  const suffix = `/${noteName}`
  return pathArg.slice("path=".length, pathArg.length - suffix.length)
}

afterEach(() => {
  setHarnessInfoProvider(null)
  summarizerModule.setSummarizer(null)
})

describe("buildOpencodeState", () => {
  beforeEach(() => {
    setHarnessInfoProvider(() => ({ harness: "opencode", version: "0.1.0" }))
  })

  it("allocates a fresh directory and stamps opencode provenance", async () => {
    const { restore, calls } = installRecorder()
    const state = await buildOpencodeState({
      sessionId: "oc-1",
      config,
      project: "capture-plan",
      title: "Add a feature",
    })
    restore()

    expect(state.source).toBe("opencode")
    expect(state.harness).toBe("opencode")
    expect(state.oc_version).toBe("0.1.0")
    expect(state.plan_dir).toMatch(/\/008-add-a-feature$/)
    expect(state.tags).toBeUndefined()
    expect(calls.filter((c) => c.includes("folders")).length).toBe(1)
  })

  it("reuses the prior directory and title without a counter scan", async () => {
    const { restore, calls } = installRecorder()
    const state = await buildOpencodeState({
      sessionId: "oc-2",
      config,
      project: "capture-plan",
      title: "Drifted Title",
      reuse: { planDir: "Claude/Plans/2026/06-12/008-add-a-feature", title: "Add a feature" },
    })
    restore()

    expect(state.plan_dir).toBe("Claude/Plans/2026/06-12/008-add-a-feature")
    expect(state.plan_title).toBe("Add a feature")
    expect(calls.filter((c) => c.includes("folders")).length).toBe(0)
  })
})

describe("makeOpenCodeSummarizer", () => {
  let lastModel: SummarizerModelRef | undefined

  function stubCtx(lines: string[]): PluginContext {
    return {
      app: { version: "0.1.0" },
      session: { context: async () => [] },
      storage: { get: async () => undefined, set: async () => {} },
      experimental: {
        generate: {
          text: async (input) => {
            lastModel = input.model
            return { text: lines.join("\n") }
          },
        },
      },
    }
  }

  it("summarize parses two lines, filters noise tags, and uses the default model ref", async () => {
    const s = makeOpenCodeSummarizer(
      stubCtx(["Summary of the work", "plugin,claude-session"]),
      config,
    )
    const result = await s.summarize("content", "system")
    expect(result.summary).toBe("Summary of the work")
    expect(result.tags).toBe("plugin")
    expect(lastModel).toEqual({
      providerID: "openrouter",
      id: "deepseek/deepseek-v4.1-flash-1017",
    })
  })

  it("summarize returns an empty body when generation throws", async () => {
    const failing: PluginContext = {
      ...stubCtx([]),
      experimental: { generate: { text: async () => Promise.reject(new Error("boom")) } },
    }
    const s = makeOpenCodeSummarizer(failing, config)
    expect(await s.summarize("c", "s")).toEqual({ summary: "", tags: "" })
  })

  it("summarizeSession parses the three-line title/summary/tags shape", async () => {
    const s = makeOpenCodeSummarizer(stubCtx(["My Title", "A summary", "tag-a,tag-b"]), config)
    const session = await s.summarizeSession("prompt", "reply")
    expect(session?.title).toBe("My Title")
    expect(session?.summary).toBe("A summary")
    expect(session?.tags).toBe("tag-a,tag-b")
  })

  it("summarize honors a configured providerID/modelID summarize_model", async () => {
    const s = makeOpenCodeSummarizer(stubCtx(["x", "y"]), {
      ...config,
      summarize_model: "anthropic/claude-haiku-4-5",
    })
    await s.summarize("c", "s")
    expect(lastModel).toEqual({ providerID: "anthropic", id: "claude-haiku-4-5" })
  })

  it("summarize keeps a bare model id intact instead of duplicating it as the provider", async () => {
    const s = makeOpenCodeSummarizer(stubCtx(["x", "y"]), {
      ...config,
      summarize_model: "gpt-4o-mini",
    })
    await s.summarize("c", "s")
    expect(lastModel?.id).toBe("gpt-4o-mini")
    expect(lastModel?.providerID).not.toBe("gpt-4o-mini")
  })

  it("summarizeSession returns null when generation throws", async () => {
    const failing: PluginContext = {
      ...stubCtx([]),
      experimental: { generate: { text: async () => Promise.reject(new Error("boom")) } },
    }
    const s = makeOpenCodeSummarizer(failing, config)
    expect(await s.summarizeSession("p", "r")).toBeNull()
  })
})

describe("onSessionIdle", () => {
  beforeEach(() => {
    process.env.CAPTURE_PLAN_MOCK_SUMMARIZE = "1"
  })

  afterEach(() => {
    delete process.env.CAPTURE_PLAN_MOCK_SUMMARIZE
  })

  it("(a) idle with execution writes summary/tools-stats/tools-log + a journal callout", async () => {
    const messages = makeMessages()
    const { ctx, storage } = makePluginStub(() => messages)
    const { restore, calls } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)

    await onSessionIdle(ctx, { sessionID: "oc-session-1", directory: "/proj/capture-plan" })
    restore()
    loadSpy.mockRestore()

    const summaryCreates = createCallsFor(calls, "summary")
    expect(summaryCreates.length).toBe(1)
    const summary = contentOf(summaryCreates[0])
    expect(summary).toContain("harness: opencode")
    expect(summary).toContain('oc_version: "0.1.0"')
    expect(summary).not.toContain('plan: "')

    expect(createCallsFor(calls, "tools-stats").length).toBe(1)
    expect(createCallsFor(calls, "tools-log").length).toBe(1)
    expect(calls.some((c) => c.includes("append"))).toBe(true)

    const toolsStats = contentOf(createCallsFor(calls, "tools-stats")[0])
    expect(toolsStats).toContain("harness: opencode")
    expect(toolsStats).toContain('oc_version: "0.1.0"')
    expect(toolsStats).not.toContain('plan: "')

    const toolsLog = contentOf(createCallsFor(calls, "tools-log")[0])
    expect(toolsLog).not.toContain('plan: "')

    const stored = storage.get("oc-capture:oc-session-1") as {
      messageCount: number
      planDir: string
    }
    expect(stored.messageCount).toBe(3)
  })

  it("(b) a second idle with unchanged messages writes nothing new", async () => {
    const messages = makeMessages()
    const { ctx } = makePluginStub(() => messages)
    const { restore, calls } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)

    const ev = { sessionID: "oc-session-2", directory: "/proj/capture-plan" }
    await onSessionIdle(ctx, ev)
    const createCountAfterFirst = calls.filter((c) => c.includes("create")).length

    await onSessionIdle(ctx, ev)
    expect(calls.filter((c) => c.includes("create")).length).toBe(createCountAfterFirst)
    restore()
    loadSpy.mockRestore()
  })

  it("(c) an idle after a new tool call rewrites the summary into the same directory", async () => {
    const messages = makeMessages()
    const { ctx } = makePluginStub(() => messages)
    const { restore, calls } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)

    const ev = { sessionID: "oc-session-3", directory: "/proj/capture-plan" }
    await onSessionIdle(ctx, ev)

    const firstSummary = createCallsFor(calls, "summary")
    expect(firstSummary.length).toBe(1)
    const firstDir = dirOf(firstSummary[0], "summary")

    // A new tool call changes the message count, forcing a re-capture.
    messages.push(editTurn("call_2", "/proj/src/b.ts"))
    await onSessionIdle(ctx, ev)

    const secondSummary = createCallsFor(calls, "summary")
    expect(secondSummary.length).toBe(2)
    expect(dirOf(secondSummary[1], "summary")).toBe(firstDir)
    // The re-capture reuses the directory, so no fresh counter scan happens.
    expect(calls.filter((c) => c.includes("folders")).length).toBe(1)
    restore()
    loadSpy.mockRestore()
  })

  it("(d) does not pre-summarize: only summarizeSession for the title, then the writer's summarize", async () => {
    const messages = makeMessages()
    const { ctx } = makePluginStub(() => messages)
    const { restore } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)

    const summarizeSpy = spyOn(summarizerModule, "summarizeWithClaude").mockImplementation(
      async () => ({ summary: "Writer summary", tags: "writer-tag" }),
    )
    const sessionSummarizeSpy = spyOn(summarizerModule, "summarizeSession").mockImplementation(
      async () => ({ title: "Session Title", summary: "s", tags: "t" }),
    )

    await onSessionIdle(ctx, { sessionID: "oc-session-4", directory: "/proj/capture-plan" })

    // The title is derived via one summarizeSession call; the ONLY summarize call is the
    // writer's own (a second pre-summarize before writeExecutionCapture would make this 2).
    expect(sessionSummarizeSpy).toHaveBeenCalledTimes(1)
    expect(summarizeSpy).toHaveBeenCalledTimes(1)

    restore()
    loadSpy.mockRestore()
    summarizeSpy.mockRestore()
    sessionSummarizeSpy.mockRestore()
  })

  it("(e) a session with no execution tool and no assistant text writes nothing", async () => {
    const messages: OpenCodeMessage[] = [user("hello?")]
    const { ctx, storage } = makePluginStub(() => messages)
    const { restore, calls } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)

    await onSessionIdle(ctx, { sessionID: "oc-session-5", directory: "/proj/capture-plan" })
    restore()
    loadSpy.mockRestore()

    expect(calls.length).toBe(0)
    expect(storage.size).toBe(0)
  })

  it("(f) a failed summary write is retried into the SAME directory on the next idle", async () => {
    const messages = makeMessages()
    const { ctx, storage } = makePluginStub(() => messages)
    let failSummary = true
    const isSummaryCreate = (cmd: string[]) =>
      cmd.includes("create") && cmd.some((a) => a.startsWith("path=") && a.endsWith("/summary"))
    const { restore, calls } = installRecorder((cmd) => failSummary && isSummaryCreate(cmd))
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)

    const ev = { sessionID: "oc-session-6", directory: "/proj/capture-plan" }
    await onSessionIdle(ctx, ev)

    // Summary failed: no idempotency watermark may be recorded (so the retry is not skipped).
    const afterFailure = storage.get("oc-capture:oc-session-6") as
      | { messageCount: number }
      | undefined
    expect(afterFailure?.messageCount ?? -1).not.toBe(messages.length)
    const firstDir = dirOf(createCallsFor(calls, "summary")[0], "summary")

    failSummary = false
    await onSessionIdle(ctx, ev)
    restore()
    loadSpy.mockRestore()

    const summaries = createCallsFor(calls, "summary")
    expect(summaries.length).toBe(2)
    // The retry must not allocate a fresh counter directory (orphaning the first state.md).
    expect(dirOf(summaries[1], "summary")).toBe(firstDir)
    expect(calls.filter((c) => c.includes("folders")).length).toBe(1)
    const stored = storage.get("oc-capture:oc-session-6") as { messageCount: number }
    expect(stored.messageCount).toBe(messages.length)
    // The failed attempt never reached the journal, so the successful retry counts it once.
    const plansSets = calls.filter((c) => c.includes("property:set") && c.includes("name=plans"))
    expect(plansSets.length).toBe(1)
  })

  it("(g) a re-capture does not increment the journal `plans` counter again", async () => {
    const messages = makeMessages()
    const { ctx } = makePluginStub(() => messages)
    const { restore, calls } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)
    const plansSets = () =>
      calls.filter((c) => c.includes("property:set") && c.includes("name=plans")).length

    const ev = { sessionID: "oc-session-7", directory: "/proj/capture-plan" }
    await onSessionIdle(ctx, ev)
    expect(plansSets()).toBe(1)

    messages.push(editTurn("call_2", "/proj/src/b.ts"))
    await onSessionIdle(ctx, ev)
    restore()
    loadSpy.mockRestore()

    expect(createCallsFor(calls, "summary").length).toBe(2)
    expect(plansSets()).toBe(1)
  })
})

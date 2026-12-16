// opencode-capture.test.ts — OpenCode session-capture orchestrator
//
// Drives `onSessionIdle` with a stub `PluginContext` (session messages + storage + app
// version + summarizer seam), mocks the Obsidian CLI at the spawn seam, and asserts the
// artifacts the orchestrator produces: summary/tools-stats/tools-log notes, the journal
// callout, and idempotent re-capture (skip on unchanged messages, rewrite in place on new
// tool calls). No real OpenCode server is required.

import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import {
  buildOpencodeState,
  makeOpenCodeSummarizer,
  onSessionIdle,
  type PluginContext,
  type SummarizerModelRef,
} from "../../opencode/capture.ts"
import type { OpenCodeMessage } from "../../opencode/ingest.ts"
import * as superpowersModule from "../../opencode/superpowers.ts"
import * as configModule from "../lib/config.ts"
import { setHarnessInfoProvider } from "../lib/harness.ts"
import * as obsidianModule from "../lib/obsidian.ts"
import * as obsidianAsyncModule from "../lib/obsidian-async.ts"
import * as sessionDocModule from "../lib/session-doc.ts"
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
function installRecorder(
  fail?: (cmd: string[]) => boolean,
  stdoutFor?: (cmd: string[]) => string | undefined,
): {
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
    const served = stdoutFor?.(cmd)
    if (served !== undefined) result.stdout = served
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

// 2.5.1-shaped fixtures (copied from opencode-ingest.test.ts): messages are discriminated by
// `type`, assistant content lives in `content`, and tool parts carry `name`/`state.input`.

/** A 2.5.1 user message. */
function v2User(text: string): OpenCodeMessage {
  return { id: `msg_user_${text.length}`, type: "user", time: { created: CREATE }, text }
}

/** A 2.5.1 assistant message with the given content parts. */
function v2Assistant(content: unknown[], created = CREATE + 1_000): OpenCodeMessage {
  return {
    id: `msg_asst_${created}`,
    type: "assistant",
    time: { created, completed: created + 500 },
    agent: "build",
    model: { id: "anthropic/claude-opus-4-6", providerID: "openrouter" },
    content,
    finish: "stop",
    tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 50, write: 0 } },
  }
}

/** A 2.5.1 tool part as it appears inside an assistant message's `content`. */
function v2Tool(name: string, input: Record<string, unknown>, id = `call_${name}`): unknown {
  return {
    type: "tool",
    id,
    name,
    executed: false,
    state: { status: "completed", input, content: [{ type: "text", text: "ok" }] },
    time: { created: CREATE + 1_100, ran: CREATE + 1_110, completed: CREATE + 1_120 },
  }
}

const SP_PLAN_PATH = "C:\\repo\\docs\\superpowers\\plans\\2026-12-16-x.md"
const SP_PLAN_CONTENT = "# X Plan\n\nBody long enough."
const SP_SPEC_PATH = "C:\\repo\\docs\\superpowers\\specs\\2026-12-16-x-design.md"
const SP_SPEC_CONTENT = "# X Design\n\nSpec body long enough."

/** The write key the orchestrator stores for a superpowers write (`/`-path NUL sha256(content)). */
function writeKey(filePath: string, content: string): string {
  const digest = createHash("sha256").update(content).digest("hex")
  return `${filePath.replace(/\\/g, "/")}\u0000${digest}`
}

/** A 2.5.1 assistant turn that writes the superpowers plan and edits a source file. */
function planWriteTurn(created = CREATE + 1_000): OpenCodeMessage {
  return v2Assistant(
    [
      { type: "text", text: "Writing the plan." },
      v2Tool("write", { path: SP_PLAN_PATH, content: SP_PLAN_CONTENT }, "call_w"),
      v2Tool("edit", { path: "C:\\repo\\src\\a.ts", oldString: "a", newString: "b" }, "call_e"),
    ],
    created,
  )
}

describe("onSessionIdle — superpowers routing", () => {
  beforeEach(() => {
    process.env.CAPTURE_PLAN_MOCK_SUMMARIZE = "1"
  })

  afterEach(() => {
    delete process.env.CAPTURE_PLAN_MOCK_SUMMARIZE
    // A failed assertion must not leak module spies into the next test.
    mock.restore()
  })

  /** The `incrementPlans` option of every `updateJournalFrontmatterAsync` call so far. */
  function incrementFlags(spy: { mock: { calls: unknown[][] } }): boolean[] {
    return spy.mock.calls.map((args) => {
      const opts = args[3] as { incrementPlans?: boolean } | undefined
      return opts?.incrementPlans === true
    })
  }

  it("captures a superpowers plan write as plan + summary in one directory", async () => {
    const messages = [v2User("plan it"), planWriteTurn()]
    const { ctx, storage } = makePluginStub(() => messages)
    const { restore, calls } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)
    const writerSpy = spyOn(superpowersModule, "writeOpenCodeSuperpowersPlan")

    await onSessionIdle(ctx, { sessionID: "oc-sp-1", directory: "/proj/capture-plan" })
    restore()
    loadSpy.mockRestore()

    expect(writerSpy).toHaveBeenCalledTimes(1)
    expect(writerSpy.mock.calls[0][0].reuse).toBeUndefined()
    writerSpy.mockRestore()

    const planCreates = createCallsFor(calls, "plan")
    const summaryCreates = createCallsFor(calls, "summary")
    expect(planCreates.length).toBe(1)
    expect(summaryCreates.length).toBe(1)
    expect(dirOf(summaryCreates[0], "summary")).toBe(dirOf(planCreates[0], "plan"))
    expect(contentOf(summaryCreates[0])).toContain('plan: "[[')

    const stored = storage.get("oc-capture:oc-sp-1") as {
      kind?: string
      spWriteKeys?: string[]
      spWriteCount?: number
      planDir?: string
    }
    expect(stored.kind).toBe("superpowers")
    expect(stored.spWriteKeys).toEqual([writeKey(SP_PLAN_PATH, SP_PLAN_CONTENT)])
    expect(stored.spWriteCount).toBeUndefined()
    expect(stored.planDir).toBe(dirOf(planCreates[0], "plan"))
  })

  it("morphs an earlier opencode capture in place when a plan is written later", async () => {
    const messages: OpenCodeMessage[] = [
      v2User("do it"),
      v2Assistant([
        v2Tool("edit", { path: "C:\\repo\\src\\a.ts", oldString: "a", newString: "b" }),
      ]),
    ]
    const { ctx, storage } = makePluginStub(() => messages)
    const { restore, calls } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)
    const journalSpy = spyOn(obsidianModule, "updateJournalFrontmatterAsync")
    const writerSpy = spyOn(superpowersModule, "writeOpenCodeSuperpowersPlan")

    const ev = { sessionID: "oc-sp-2", directory: "/proj/capture-plan" }
    await onSessionIdle(ctx, ev)
    const first = storage.get("oc-capture:oc-sp-2") as { kind?: string; planDir?: string }
    expect(first.kind).toBe("opencode")
    expect(writerSpy).not.toHaveBeenCalled()
    const firstDir = first.planDir ?? ""
    expect(firstDir).not.toBe("")

    messages.push(planWriteTurn(CREATE + 5_000))
    await onSessionIdle(ctx, ev)
    restore()
    loadSpy.mockRestore()

    expect(writerSpy).toHaveBeenCalledTimes(1)
    expect(writerSpy.mock.calls[0][0].reuse?.planDir).toBe(firstDir)
    // The first (opencode) capture counted the directory; neither later write counts it again.
    expect(incrementFlags(journalSpy)).toEqual([true, false, false])
    expect(calls.filter((c) => c.includes("folders")).length).toBe(1)
    const second = storage.get("oc-capture:oc-sp-2") as { kind?: string; planDir?: string }
    expect(second.kind).toBe("superpowers")
    expect(second.planDir).toBe(firstDir)
    writerSpy.mockRestore()
    journalSpy.mockRestore()
  })

  it("does not rewrite the plan or re-append its callout on later runs", async () => {
    const messages = [v2User("plan it"), planWriteTurn()]
    const { ctx, storage } = makePluginStub(() => messages)
    const { restore, calls } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)
    const writerSpy = spyOn(superpowersModule, "writeOpenCodeSuperpowersPlan")
    const journalSpy = spyOn(obsidianModule, "updateJournalFrontmatterAsync")

    const ev = { sessionID: "oc-sp-3", directory: "/proj/capture-plan" }
    await onSessionIdle(ctx, ev)
    const firstDir = (storage.get("oc-capture:oc-sp-3") as { planDir?: string }).planDir

    messages.push(
      v2Assistant(
        [v2Tool("edit", { path: "C:\\repo\\src\\b.ts", oldString: "a", newString: "b" }, "c2")],
        CREATE + 5_000,
      ),
    )
    await onSessionIdle(ctx, ev)
    restore()
    loadSpy.mockRestore()

    expect(writerSpy).toHaveBeenCalledTimes(1)
    expect(createCallsFor(calls, "plan").length).toBe(1)
    const summaries = createCallsFor(calls, "summary")
    expect(summaries.length).toBe(2)
    expect(dirOf(summaries[1], "summary")).toBe(firstDir ?? "")
    // Re-run keeps the plan link in the summary and does not count the directory again:
    // [plan writer (counts), first execution write, re-run execution write].
    expect(contentOf(summaries[1])).toContain('plan: "[[')
    expect(incrementFlags(journalSpy)).toEqual([true, false, false])
    const stored = storage.get("oc-capture:oc-sp-3") as {
      kind?: string
      spWriteKeys?: string[]
      messageCount: number
    }
    expect(stored.kind).toBe("superpowers")
    expect(stored.spWriteKeys).toEqual([writeKey(SP_PLAN_PATH, SP_PLAN_CONTENT)])
    expect(stored.messageCount).toBe(messages.length)
    writerSpy.mockRestore()
    journalSpy.mockRestore()
  })

  it("treats edit-only changes to a plan file as an ordinary capture", async () => {
    const messages = [
      v2User("execute the plan"),
      v2Assistant([v2Tool("edit", { path: SP_PLAN_PATH, oldString: "- [ ]", newString: "- [x]" })]),
    ]
    const { ctx, storage } = makePluginStub(() => messages)
    const { restore, calls } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)
    const writerSpy = spyOn(superpowersModule, "writeOpenCodeSuperpowersPlan")

    await onSessionIdle(ctx, { sessionID: "oc-sp-4", directory: "/proj/capture-plan" })
    restore()
    loadSpy.mockRestore()

    expect(writerSpy).not.toHaveBeenCalled()
    writerSpy.mockRestore()
    expect(createCallsFor(calls, "plan").length).toBe(0)
    expect((storage.get("oc-capture:oc-sp-4") as { kind?: string }).kind).toBe("opencode")
  })

  it("counts a pinned, never-counted opencode directory once when it morphs into superpowers", async () => {
    const messages: OpenCodeMessage[] = [
      v2User("do it"),
      v2Assistant([
        v2Tool("edit", { path: "C:\\repo\\src\\a.ts", oldString: "a", newString: "b" }),
      ]),
    ]
    const { ctx, storage } = makePluginStub(() => messages)
    let failSummary = true
    const { restore } = installRecorder(
      (cmd) =>
        failSummary &&
        cmd.includes("create") &&
        cmd.some((a) => a.startsWith("path=") && a.endsWith("/summary")),
    )
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)
    const journalSpy = spyOn(obsidianModule, "updateJournalFrontmatterAsync")

    const ev = { sessionID: "oc-sp-6", directory: "/proj/capture-plan" }
    await onSessionIdle(ctx, ev)
    const pinned = storage.get("oc-capture:oc-sp-6") as { messageCount: number; kind?: string }
    expect(pinned.messageCount).toBe(0)
    expect(pinned.kind).toBe("opencode")
    expect(incrementFlags(journalSpy)).toEqual([])

    failSummary = false
    messages.push(planWriteTurn(CREATE + 5_000))
    await onSessionIdle(ctx, ev)
    restore()
    loadSpy.mockRestore()

    // [plan writer on the reused dir (no count), execution writer (counts the dir once)].
    expect(incrementFlags(journalSpy)).toEqual([false, true])
    expect((storage.get("oc-capture:oc-sp-6") as { kind?: string }).kind).toBe("superpowers")
  })

  it("keeps kind and write keys through a failed summary and retries without rewriting the plan", async () => {
    const messages = [v2User("plan it"), planWriteTurn()]
    const { ctx, storage } = makePluginStub(() => messages)
    let failSummary = true
    const { restore, calls } = installRecorder(
      (cmd) =>
        failSummary &&
        cmd.includes("create") &&
        cmd.some((a) => a.startsWith("path=") && a.endsWith("/summary")),
    )
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)
    const writerSpy = spyOn(superpowersModule, "writeOpenCodeSuperpowersPlan")
    const journalSpy = spyOn(obsidianModule, "updateJournalFrontmatterAsync")

    const ev = { sessionID: "oc-sp-5", directory: "/proj/capture-plan" }
    await onSessionIdle(ctx, ev)
    const pinned = storage.get("oc-capture:oc-sp-5") as {
      messageCount: number
      kind?: string
      spWriteKeys?: string[]
      planDir?: string
    }
    expect(pinned.messageCount).toBe(0)
    expect(pinned.kind).toBe("superpowers")
    expect(pinned.spWriteKeys).toEqual([writeKey(SP_PLAN_PATH, SP_PLAN_CONTENT)])

    failSummary = false
    await onSessionIdle(ctx, ev)
    restore()
    loadSpy.mockRestore()

    // The plan was already written and counted: the retry only rewrites the summary.
    expect(writerSpy).toHaveBeenCalledTimes(1)
    expect(createCallsFor(calls, "plan").length).toBe(1)
    expect(createCallsFor(calls, "summary").length).toBe(2)
    expect(incrementFlags(journalSpy)).toEqual([true, false])
    expect((storage.get("oc-capture:oc-sp-5") as { messageCount: number }).messageCount).toBe(
      messages.length,
    )
    writerSpy.mockRestore()
    journalSpy.mockRestore()
  })

  /** Plan revisions appended to the journal so far (revision links labelled `plan`, as
   *  opposed to the execution writer's `done` revisions). */
  function superpowersRevisions(spy: { mock: { calls: unknown[][] } }): number {
    return spy.mock.calls.filter((args) => String(args[1]).includes("|plan]]")).length
  }

  it("re-runs the plan writer in place when a plan follows an earlier spec write", async () => {
    const messages: OpenCodeMessage[] = [
      v2User("design it"),
      v2Assistant([v2Tool("write", { path: SP_SPEC_PATH, content: SP_SPEC_CONTENT }, "call_s")]),
    ]
    const { ctx, storage } = makePluginStub(() => messages)
    const { restore, calls } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)
    const writerSpy = spyOn(superpowersModule, "writeOpenCodeSuperpowersPlan")
    const journalSpy = spyOn(obsidianModule, "updateJournalFrontmatterAsync")
    const calloutSpy = spyOn(obsidianAsyncModule, "appendOrCreateCalloutAsync")

    const ev = { sessionID: "oc-sp-7", directory: "/proj/capture-plan" }
    await onSessionIdle(ctx, ev)
    const first = storage.get("oc-capture:oc-sp-7") as { planDir?: string; spWriteKeys?: string[] }
    expect(writerSpy).toHaveBeenCalledTimes(1)
    expect(writerSpy.mock.calls[0][0].reuse).toBeUndefined()
    expect(first.spWriteKeys).toEqual([writeKey(SP_SPEC_PATH, SP_SPEC_CONTENT)])
    expect(superpowersRevisions(calloutSpy)).toBe(1)

    messages.push(planWriteTurn(CREATE + 5_000))
    await onSessionIdle(ctx, ev)
    restore()
    loadSpy.mockRestore()

    expect(writerSpy).toHaveBeenCalledTimes(2)
    expect(writerSpy.mock.calls[1][0].reuse?.planDir).toBe(first.planDir ?? "")
    // [writer 1 (counts the new dir), exec 1, writer 2 (reuse: no count), exec 2].
    expect(incrementFlags(journalSpy)).toEqual([true, false, false, false])
    expect(superpowersRevisions(calloutSpy)).toBe(2)
    expect(calls.filter((c) => c.includes("folders")).length).toBe(1)
    const second = storage.get("oc-capture:oc-sp-7") as { planDir?: string; spWriteKeys?: string[] }
    expect(second.planDir).toBe(first.planDir ?? "")
    expect([...(second.spWriteKeys ?? [])].sort()).toEqual(
      [writeKey(SP_SPEC_PATH, SP_SPEC_CONTENT), writeKey(SP_PLAN_PATH, SP_PLAN_CONTENT)].sort(),
    )
    writerSpy.mockRestore()
    journalSpy.mockRestore()
    calloutSpy.mockRestore()
  })

  it("does not re-run the plan writer when compaction drops an earlier write and nothing new is written", async () => {
    let messages: OpenCodeMessage[] = [v2User("plan it"), planWriteTurn()]
    const { ctx, storage } = makePluginStub(() => messages)
    const { restore } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)
    const writerSpy = spyOn(superpowersModule, "writeOpenCodeSuperpowersPlan")

    const ev = { sessionID: "oc-sp-8", directory: "/proj/capture-plan" }
    await onSessionIdle(ctx, ev)
    expect(writerSpy).toHaveBeenCalledTimes(1)

    // Compaction-scoped context: the plan write is gone, a new edit-only turn arrives.
    messages = [
      v2User("continue"),
      v2Assistant(
        [v2Tool("edit", { path: "C:\\repo\\src\\c.ts", oldString: "a", newString: "b" }, "c3")],
        CREATE + 9_000,
      ),
      v2Assistant([{ type: "text", text: "Done." }], CREATE + 9_500),
    ]
    await onSessionIdle(ctx, ev)
    restore()
    loadSpy.mockRestore()

    expect(writerSpy).toHaveBeenCalledTimes(1)
    const stored = storage.get("oc-capture:oc-sp-8") as {
      kind?: string
      spWriteKeys?: string[]
      messageCount: number
    }
    expect(stored.kind).toBe("superpowers")
    expect(stored.messageCount).toBe(messages.length)
    // The dropped write's key is kept: a later context that shows it again is not "new".
    expect(stored.spWriteKeys).toEqual([writeKey(SP_PLAN_PATH, SP_PLAN_CONTENT)])
    writerSpy.mockRestore()
  })

  it("captures a plan written after compaction even when the write count does not grow", async () => {
    let messages: OpenCodeMessage[] = [v2User("design it"), planWriteTurn()]
    const { ctx } = makePluginStub(() => messages)
    const { restore } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)
    const writerSpy = spyOn(superpowersModule, "writeOpenCodeSuperpowersPlan")

    const ev = { sessionID: "oc-sp-9", directory: "/proj/capture-plan" }
    await onSessionIdle(ctx, ev)
    expect(writerSpy).toHaveBeenCalledTimes(1)

    // After compaction only one (different) superpowers write is visible: same count, new key.
    messages = [
      v2User("revise the plan"),
      v2Assistant(
        [v2Tool("write", { path: SP_PLAN_PATH, content: "# X Plan\n\nRevised body." }, "call_w2")],
        CREATE + 9_000,
      ),
      v2Assistant([{ type: "text", text: "Revised." }], CREATE + 9_500),
    ]
    await onSessionIdle(ctx, ev)
    restore()
    loadSpy.mockRestore()

    expect(writerSpy).toHaveBeenCalledTimes(2)
    expect(writerSpy.mock.calls[1][0].reuse).toBeDefined()
    writerSpy.mockRestore()
  })
})

/** Recorded CLI calls whose `path=` argument targets the session doc named `id`. */
function docCalls(calls: string[][], id: string): string[][] {
  return calls.filter((c) =>
    c.some((a) => a.startsWith("path=") && a.replace(/\.md$/, "").endsWith(`/${id}`)),
  )
}

describe("onSessionIdle — session documents", () => {
  const enabledConfig: Config = { ...config, session: { enabled: true, path: "Claude/Sessions" } }

  beforeEach(() => {
    process.env.CAPTURE_PLAN_MOCK_SUMMARIZE = "1"
  })

  afterEach(() => {
    delete process.env.CAPTURE_PLAN_MOCK_SUMMARIZE
    mock.restore()
  })

  it("passes the stored session doc path when enabled and creates one lazily when missing", async () => {
    // Empty storage: the doc is created lazily, its path stored, and passed to both writers.
    const messages = [v2User("plan it"), planWriteTurn()]
    const { ctx, storage } = makePluginStub(() => messages)
    const { restore, calls } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(enabledConfig)
    const createSpy = spyOn(sessionDocModule, "createSessionDocAsync").mockResolvedValue(
      "Claude/Sessions/2026/12-16/ses_lazy.md",
    )
    const writerSpy = spyOn(superpowersModule, "writeOpenCodeSuperpowersPlan")

    await onSessionIdle(ctx, { sessionID: "ses_lazy", directory: "/proj/capture-plan" })

    expect(createSpy).toHaveBeenCalledTimes(1)
    const opts = createSpy.mock.calls[0][0]
    expect(opts.sessionId).toBe("ses_lazy")
    expect(opts.harness).toBe("opencode")
    expect(opts.ocVersion).toBe("0.1.0")
    expect(opts.session).toEqual(enabledConfig.session)
    // started = the earliest message time (the user message's `time.created`).
    expect(opts.started).toBe(new Date(CREATE).toISOString())
    // The lazily created doc carries the session's model (normalized from the messages).
    expect(opts.model).toBe("claude-opus-4-6")
    expect(storage.get("oc-sessiondoc:ses_lazy")).toBe("Claude/Sessions/2026/12-16/ses_lazy.md")
    expect(writerSpy.mock.calls[0][0].sessionDocPath).toBe("Claude/Sessions/2026/12-16/ses_lazy.md")
    // The plan note's session YAML links the doc, and the writer upserts that very path.
    expect(contentOf(createCallsFor(calls, "plan")[0])).toContain(
      'session: "[[Claude/Sessions/2026/12-16/ses_lazy.md|',
    )
    expect(docCalls(calls, "ses_lazy").some((c) => c.includes("create"))).toBe(true)
    restore()
    loadSpy.mockRestore()
    writerSpy.mockRestore()
    createSpy.mockRestore()

    // A stored path is reused: no second creation, and the summary references it.
    const second = makePluginStub(() => makeMessages())
    second.storage.set("oc-sessiondoc:ses_stored", "Claude/Sessions/2026/12-16/ses_stored.md")
    const recorder = installRecorder()
    const loadSpy2 = spyOn(configModule, "loadConfig").mockResolvedValue(enabledConfig)
    const createSpy2 = spyOn(sessionDocModule, "createSessionDocAsync").mockResolvedValue(
      "should-not-be-used",
    )
    await onSessionIdle(second.ctx, { sessionID: "ses_stored", directory: "/proj/capture-plan" })
    recorder.restore()
    loadSpy2.mockRestore()

    expect(createSpy2).not.toHaveBeenCalled()
    expect(docCalls(recorder.calls, "ses_stored").some((c) => c.includes("create"))).toBe(true)
  })

  it("falls back to now for a lazy doc when no message carries a timestamp, and skips a null result", async () => {
    const messages: OpenCodeMessage[] = [
      user("go"),
      {
        role: "assistant",
        parts: [
          {
            type: "tool",
            tool: "write",
            id: "c1",
            state: { status: "completed", input: { file_path: "/p/a.ts", content: "x" } },
          },
        ],
      },
    ]
    const { ctx, storage } = makePluginStub(() => messages)
    const { restore } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(enabledConfig)
    const createSpy = spyOn(sessionDocModule, "createSessionDocAsync").mockResolvedValue(null)
    const before = Date.now()

    await onSessionIdle(ctx, { sessionID: "ses_now", directory: "/proj/capture-plan" })
    restore()
    loadSpy.mockRestore()

    // No message names a model ("unknown"): the doc gets no model rather than "unknown".
    expect(createSpy.mock.calls[0][0].model).toBeUndefined()
    const started = Date.parse(createSpy.mock.calls[0][0].started)
    expect(started).toBeGreaterThanOrEqual(before)
    expect(started).toBeLessThanOrEqual(Date.now())
    // A null result (doc already exists / create failed) stores nothing.
    expect(storage.has("oc-sessiondoc:ses_now")).toBe(false)
  })

  it("stores and links an already-existing session doc found by the lazy branch", async () => {
    const messages = makeMessages()
    const { ctx, storage } = makePluginStub(() => messages)
    const isDocRead = (cmd: string[]) =>
      cmd.includes("read") && cmd.some((a) => a.startsWith("path=Claude/Sessions/"))
    const { restore, calls } = installRecorder(undefined, (cmd) =>
      isDocRead(cmd) ? "---\nsession_id: ses_exist\n---\n# Session Log\n" : undefined,
    )
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(enabledConfig)

    await onSessionIdle(ctx, { sessionID: "ses_exist", directory: "/proj/capture-plan" })
    restore()
    loadSpy.mockRestore()

    const stored = storage.get("oc-sessiondoc:ses_exist")
    expect(typeof stored).toBe("string")
    expect(String(stored)).toMatch(/^Claude\/Sessions\/.+ses_exist$/)
    // The writer upserts that very doc, back-linking the summary into it.
    const docWrites = calls.filter(
      (c) => c.includes("create") && c.includes(`path=${String(stored)}`),
    )
    expect(docWrites.length).toBe(1)
    expect(contentOf(docWrites[0])).toContain("/summary|Done: ")
  })

  it("creates no session doc and passes no path when sessions are disabled", async () => {
    const messages = [v2User("plan it"), planWriteTurn()]
    const { ctx, storage } = makePluginStub(() => messages)
    storage.set("oc-sessiondoc:ses_off", "Claude/Sessions/stale.md")
    const { restore, calls } = installRecorder()
    const loadSpy = spyOn(configModule, "loadConfig").mockResolvedValue(config)
    const createSpy = spyOn(sessionDocModule, "createSessionDocAsync")
    const writerSpy = spyOn(superpowersModule, "writeOpenCodeSuperpowersPlan")

    await onSessionIdle(ctx, { sessionID: "ses_off", directory: "/proj/capture-plan" })
    restore()
    loadSpy.mockRestore()

    expect(createSpy).not.toHaveBeenCalled()
    expect(writerSpy.mock.calls[0][0].sessionDocPath).toBeUndefined()
    expect(contentOf(createCallsFor(calls, "plan")[0])).not.toContain("session:")
    expect(docCalls(calls, "stale")).toEqual([])
  })
})

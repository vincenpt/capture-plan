// opencode-ingest.test.ts — OpenCode session messages → neutral capture shapes
//
// Drives the pure ingestion mapper with hand-built OpenCode message fixtures (the
// shape Task 8 will hand it from `ctx.session.context({ sessionID })`) and asserts the
// neutral `TranscriptStats` / `ToolLog` / text outputs the shared writer consumes.

import { describe, expect, it } from "bun:test"
import {
  collectOpenCodeCapture,
  normalizeOpenCodeModel,
  type OpenCodeCapture,
  type OpenCodeMessage,
} from "../../opencode/ingest.ts"

const CREATE = 1_765_000_000_000

/** A user message in the parts-array shape. */
function userPart(text: string): OpenCodeMessage {
  return { role: "user", parts: [{ type: "text", text }] }
}

/** Assert non-null and narrow, so tests can read fields without non-null assertions. */
function requireCapture(capture: OpenCodeCapture | null): OpenCodeCapture {
  if (!capture) throw new Error("expected a capture, got null")
  return capture
}

describe("normalizeOpenCodeModel", () => {
  it("strips the provider prefix, vendor namespace, variant, and date suffix", () => {
    expect(normalizeOpenCodeModel("openrouter/deepseek/deepseek-v4.1-flash-1017")).toBe(
      "deepseek-v4.1-flash",
    )
    expect(normalizeOpenCodeModel("anthropic/claude-opus-4-6#fast")).toBe("claude-opus-4-6")
  })

  it("leaves bare ids alone and still strips a context-cap suffix", () => {
    expect(normalizeOpenCodeModel("claude-opus-4-6")).toBe("claude-opus-4-6")
    expect(normalizeOpenCodeModel("claude-sonnet-4-5[1m]")).toBe("claude-sonnet-4-5")
    expect(normalizeOpenCodeModel("  ")).toBe("")
  })
})

describe("collectOpenCodeCapture", () => {
  it("maps assistant text, a write tool part, and its tool-state message", () => {
    const messages: OpenCodeMessage[] = [
      { type: "user", text: "Add a file" },
      {
        role: "assistant",
        model: "openrouter/deepseek/deepseek-v4.1-flash-1017",
        time: { created: CREATE, completed: CREATE + 1500 },
        tokens: { input: 100, output: 20, cache: { read: 50, write: 10 } },
        parts: [
          { type: "text", text: "Writing the file." },
          {
            type: "tool",
            tool: "write",
            id: "call_1",
            state: {
              status: "completed",
              input: { file_path: "/proj/src/a.ts", content: "hi" },
            },
          },
        ],
      },
      { role: "tool", parts: [{ type: "tool-result", callID: "call_1", result: "ok" }] },
    ]

    const capture = requireCapture(
      collectOpenCodeCapture(messages, {
        model: "openrouter/deepseek/deepseek-v4.1-flash-1017",
        startedAt: CREATE,
      }),
    )

    expect(capture.firstPrompt).toBe("Add a file")
    expect(capture.narrativeText).toBe("Writing the file.")
    expect(capture.lastReply).toBe("Writing the file.")
    expect(capture.filesChanged).toEqual(["/proj/src/a.ts"])
    expect(capture.skillNames).toEqual([])

    expect(capture.stats.model).toBe("deepseek-v4.1-flash")
    expect(capture.stats.durationMs).toBe(1500)
    expect(capture.stats.tokens).toEqual({
      input: 100,
      output: 20,
      cache_read: 50,
      cache_create: 10,
    })
    expect(capture.stats.peakTurnContext).toBe(150)
    expect(capture.stats.subagentCount).toBe(0)
    expect(capture.stats.tools).toEqual([{ name: "write", calls: 1, errors: 0 }])
    expect(capture.stats.mcpServers).toEqual([])
    expect(capture.stats.totalToolCalls).toBe(1)
    expect(capture.stats.totalErrors).toBe(0)
  })

  it("builds a chronological tool log turn with justification and token split", () => {
    const messages: OpenCodeMessage[] = [
      userPart("Add a file"),
      {
        role: "assistant",
        time: { created: CREATE, completed: CREATE + 1500 },
        tokens: { input: 100, output: 20, cacheRead: 50 },
        parts: [
          { type: "text", text: "Writing the file." },
          {
            type: "tool",
            tool: "write",
            id: "call_1",
            state: { input: { file_path: "/proj/src/a.ts" } },
          },
        ],
      },
      {
        role: "tool",
        time: { created: CREATE + 1000 },
        parts: [{ type: "tool-result", callID: "call_1", result: "ok" }],
      },
      {
        role: "assistant",
        time: { created: CREATE + 2500 },
        parts: [{ type: "text", text: "Done." }],
      },
    ]

    const capture = requireCapture(
      collectOpenCodeCapture(messages, { model: "deepseek-v4.1-flash" }),
    )
    const { toolLog } = capture

    expect(toolLog.totalToolCalls).toBe(1)
    expect(toolLog.totalErrors).toBe(0)
    expect(toolLog.turns).toHaveLength(1)
    expect(capture.lastReply).toBe("Done.")
    expect(capture.narrativeText).toBe("Writing the file.\n\nDone.")

    const turn = toolLog.turns[0]
    expect(turn?.turnNumber).toBe(1)
    expect(turn?.timestamp).toBe(new Date(CREATE).toISOString())
    expect(turn?.durationMs).toBe(1000)
    expect(turn?.tokensIn).toBe(150)
    expect(turn?.tokensOut).toBe(20)
    expect(turn?.justification).toBe("Writing the file.")
    expect(turn?.isSidechain).toBe(false)
    expect(turn?.tools).toEqual([
      {
        seq: 1,
        name: "write",
        input: { file_path: "/proj/src/a.ts" },
        isError: false,
        blockId: "call_1",
      },
    ])
  })

  it("returns null for a chat with no assistant text and no execution tools", () => {
    expect(collectOpenCodeCapture([userPart("just chatting")], { model: "m" })).toBeNull()
    expect(collectOpenCodeCapture([], { model: "m" })).toBeNull()
  })

  it("still captures a chat reply that used only non-execution tools", () => {
    const messages: OpenCodeMessage[] = [
      userPart("What is in this file?"),
      {
        role: "assistant",
        parts: [
          { type: "text", text: "It reads a config file." },
          {
            type: "tool",
            tool: "read",
            id: "call_r",
            state: { input: { file_path: "/proj/c.toml" } },
          },
        ],
      },
    ]

    const capture = requireCapture(collectOpenCodeCapture(messages, { model: "m" }))
    expect(capture.filesChanged).toEqual([])
    expect(capture.stats.totalToolCalls).toBe(1)
    expect(capture.stats.tools).toEqual([{ name: "read", calls: 1, errors: 0 }])
  })

  it("sums no tokens and peaks at zero when messages carry no usage", () => {
    const messages: OpenCodeMessage[] = [
      userPart("hi"),
      { role: "assistant", parts: [{ type: "text", text: "Hello." }] },
    ]

    const capture = requireCapture(collectOpenCodeCapture(messages, { model: "m" }))
    expect(capture.stats.tokens).toEqual({ input: 0, output: 0, cache_read: 0, cache_create: 0 })
    expect(capture.stats.peakTurnContext).toBe(0)
    expect(capture.stats.durationMs).toBe(0)
  })

  it("attributes tool errors from error states and from tool-result ids or names", () => {
    const messages: OpenCodeMessage[] = [
      userPart("Run it"),
      {
        role: "assistant",
        time: { created: CREATE },
        parts: [
          {
            type: "tool",
            tool: "bash",
            id: "call_a",
            state: { status: "error", input: { command: "false" } },
          },
          { type: "tool", tool: "edit", id: "call_b", state: { input: { path: "/proj/b.ts" } } },
        ],
      },
      { role: "tool", parts: [{ type: "tool-error", toolID: "edit", error: "no such file" }] },
    ]

    const capture = requireCapture(collectOpenCodeCapture(messages, { model: "m" }))
    expect(capture.filesChanged).toEqual(["/proj/b.ts"])
    expect(capture.narrativeText).toBe("")
    expect(capture.stats.totalToolCalls).toBe(2)
    expect(capture.stats.totalErrors).toBe(2)
    expect(capture.stats.tools).toEqual([
      { name: "bash", calls: 1, errors: 1 },
      { name: "edit", calls: 1, errors: 1 },
    ])
    expect(capture.toolLog.totalErrors).toBe(2)
    expect(capture.toolLog.turns[0]?.tools.map((t) => t.isError)).toEqual([true, true])
  })

  it("parses mcp tool names into mcpServers", () => {
    const messages: OpenCodeMessage[] = [
      userPart("list files"),
      {
        role: "assistant",
        parts: [
          { type: "text", text: "Listing the directory." },
          { type: "tool", tool: "mcp__filesystem__list_directory", id: "c1", state: { input: {} } },
          { type: "tool", tool: "mcp__filesystem__read_file", id: "c2", state: { input: {} } },
        ],
      },
    ]

    const capture = requireCapture(collectOpenCodeCapture(messages, { model: "m" }))
    expect(capture.stats.mcpServers).toEqual([
      {
        name: "filesystem",
        tools: ["filesystem__list_directory", "filesystem__read_file"],
        calls: 2,
      },
    ])
  })

  it("collects distinct skill names from skill parts and skill messages", () => {
    const messages: OpenCodeMessage[] = [
      userPart("plan this"),
      {
        role: "assistant",
        parts: [
          { type: "text", text: "Using the skills." },
          { type: "tool", tool: "skill", state: { input: { skill: "brainstorming" } } },
          { type: "tool", tool: "skill", state: { input: { skill: "brainstorming" } } },
        ],
      },
      { type: "skill", skill: "writing-plans" },
    ]

    const capture = requireCapture(collectOpenCodeCapture(messages, { model: "m" }))
    expect(capture.skillNames).toEqual(["brainstorming", "writing-plans"])
  })

  it("falls back to the message model when opts.model is empty", () => {
    const messages: OpenCodeMessage[] = [
      userPart("hi"),
      {
        role: "assistant",
        model: { providerID: "openrouter", modelID: "deepseek/deepseek-v4.1-flash-1017" },
        parts: [{ type: "text", text: "Hello." }],
      },
    ]

    const capture = requireCapture(collectOpenCodeCapture(messages, { model: "" }))
    expect(capture.stats.model).toBe("deepseek-v4.1-flash")
  })
})

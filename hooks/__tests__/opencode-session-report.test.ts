// opencode-session-report.test.ts — session-print report built from the live OpenCode session

import { describe, expect, it } from "bun:test"
import type { OpenCodeMessage } from "../../opencode/ingest.ts"
import {
  buildSessionPrintReport,
  type SessionReportContext,
} from "../../opencode/session-report.ts"

const CREATE = 1_765_000_000_000

/** A 2.5.1 user message. */
function v2User(text: string): OpenCodeMessage {
  return {
    id: `msg_user_${text.length}`,
    type: "user",
    time: { created: CREATE },
    text,
    files: [],
    agents: [],
    skills: [],
  }
}

/** A 2.5.1 assistant message with the given content parts. */
function v2Assistant(content: unknown[], created = CREATE + 1_000): OpenCodeMessage {
  return {
    id: `msg_asst_${created}`,
    type: "assistant",
    time: { created, completed: created + 500 },
    agent: "build",
    model: { id: "anthropic/claude-opus-4-6", providerID: "openrouter", variant: "high" },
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

/** Build a stub plugin context whose session calls resolve the given values. */
function stubCtx(messages: unknown, version = "2.5.1"): SessionReportContext {
  return {
    app: { version },
    session: {
      get: async () => ({
        id: "ses_abc123456789",
        projectID: "prj_1",
        agent: "build",
        model: { id: "anthropic/claude-opus-4-6", providerID: "openrouter" },
        cost: 0,
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 50, write: 0 } },
        time: { created: CREATE, updated: CREATE + 2_000 },
        location: { directory: "C:\\repo" },
      }),
      context: async () => messages,
    },
  }
}

const LIVE_MESSAGES = [
  v2User("write a file"),
  v2Assistant([
    { type: "text", text: "Writing." },
    v2Tool("write", { path: "C:\\repo\\a.ts", content: "x" }),
  ]),
]

describe("buildSessionPrintReport", () => {
  it("reports harness opencode with the app version and no events", async () => {
    const report = await buildSessionPrintReport(
      stubCtx(LIVE_MESSAGES),
      "ses_abc123456789",
      "C:\\repo",
    )

    expect(report.session.harness).toBe("opencode")
    expect(report.session.version).toBe("2.5.1")
    expect(report.session.source).toBe("opencode")
    expect(report.session.id).toBe("ses_abc123456789")
    expect(report.session.started).toBe(new Date(CREATE).toISOString())
    expect(report.session.model).toBe("claude-opus-4-6")
    expect(report.events).toBeNull()
    expect(report.error).toBeNull()
  })

  it("sums tokens and lists tools from the live session", async () => {
    const report = await buildSessionPrintReport(
      stubCtx(LIVE_MESSAGES),
      "ses_abc123456789",
      "C:\\repo",
    )

    expect(report.transcript?.tokens).toEqual({
      input: 100,
      output: 20,
      cacheRead: 50,
      cacheCreate: 0,
      total: 170,
    })
    expect(report.transcript?.tools).toEqual([{ name: "write", calls: 1, errors: 0 }])
  })

  it("still reports an empty session with a null transcript and no error", async () => {
    const report = await buildSessionPrintReport(stubCtx([]), "ses_abc123456789", "C:\\repo")

    expect(report.error).toBeNull()
    expect(report.transcript).toBeNull()
    expect(report.session.harness).toBe("opencode")
    expect(report.session.model).toBe("claude-opus-4-6")
  })

  it("falls back to the session's model when no message carries one", async () => {
    const { model: _dropped, ...noModel } = v2Assistant([
      { type: "text", text: "Writing." },
      v2Tool("write", { path: "C:\\repo\\a.ts", content: "x" }),
    ]) as OpenCodeMessage & { model?: unknown }
    const report = await buildSessionPrintReport(
      stubCtx([v2User("write a file"), noModel]),
      "ses_abc123456789",
      "C:\\repo",
    )

    expect(report.transcript).not.toBeNull()
    expect(report.session.model).toBe("claude-opus-4-6")
  })

  it("takes the model from the messages when the session has none and nothing is capturable", async () => {
    // OpenCode stores no session-level model for a session on the default model, and early in
    // a run (no tool or text yet) the capture is null — the model must still be reported.
    const ctx = stubCtx([v2User("hi"), v2Assistant([])])
    const get = ctx.session.get
    ctx.session.get = async (o) => {
      const { model: _none, ...info } = (await get(o)) as Record<string, unknown>
      return info
    }

    const report = await buildSessionPrintReport(ctx, "ses_abc123456789", "C:\\repo")

    expect(report.transcript).toBeNull()
    expect(report.session.model).toBe("claude-opus-4-6")
  })

  it("returns an error report when the session cannot be read", async () => {
    const ctx = stubCtx([])
    ctx.session.context = async () => {
      throw new Error("session store unavailable")
    }

    const report = await buildSessionPrintReport(ctx, "ses_abc123456789", "C:\\repo")

    expect(typeof report.error).toBe("string")
    expect(report.error?.length).toBeGreaterThan(0)
    expect(report.transcript).toBeNull()
    expect(report.events).toBeNull()
  })
})

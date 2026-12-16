// execution-capture.test.ts — writeExecutionCapture output wiring
//
// Drives the shared execution-output writer with a fixture SessionState +
// TranscriptStats/ToolLog, mocking the Obsidian CLI at the spawn seam, and asserts
// the artifacts the write side-effects produce: summary/tools-stats/tools-log notes,
// the journal "done" callout, state.md consumption, and the CaptureResult flags.

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { existsSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type ExecutionCaptureInput, writeExecutionCapture } from "../lib/execution-capture.ts"
import * as spawn from "../lib/spawn.ts"
import type { Config, SessionState } from "../shared.ts"
import type { ExecutionStats, ToolLog, TranscriptStats } from "../transcript.ts"

type SpawnResult = {
  exitCode: number
  success: boolean
  stdout: string
  stderr: string
}

const PLAN_DIR = "Claude/Plans/2026/04-12/001-done-plan"
const SESSION_ID = "exec-capture-test-session"

const config: Config = {
  vault: "TestVault",
  plan: { path: "Claude/Plans", date_scheme: "calendar" },
  journal: { path: "Journal", date_scheme: "calendar" },
  skills: { path: "Claude/Skills", date_scheme: "calendar" },
  session: { enabled: false, path: "Claude/Sessions" },
  bases: { enabled: false, path: "Claude/Bases" },
}

const transcriptStats: TranscriptStats = {
  model: "claude-opus-4-6",
  durationMs: 60_000,
  tokens: { input: 100, output: 50, cache_read: 0, cache_create: 0 },
  peakTurnContext: 100,
  subagentCount: 0,
  tools: [{ name: "Write", calls: 1, errors: 0 }],
  mcpServers: [],
  totalToolCalls: 1,
  totalErrors: 0,
}

const execStats: ExecutionStats = {
  filesChanged: ["/proj/src/a.ts"],
  allAssistantText: "Refactored the writer and updated the surrounding tests.",
  lastAssistantText: "Refactored the writer and updated the surrounding tests.",
  conclusionText: "Refactored the writer and updated the surrounding tests.",
}

const toolLogExec: ToolLog = {
  turns: [
    {
      turnNumber: 1,
      timestamp: "2026-03-30T14:00:00.000Z",
      durationMs: 1000,
      tokensIn: 100,
      tokensOut: 50,
      justification: "Executing the plan.",
      tools: [
        {
          seq: 1,
          name: "Write",
          input: { file_path: "/proj/src/a.ts", content: "x" },
          isError: false,
        },
      ],
      isSidechain: false,
    },
  ],
  totalToolCalls: 1,
  totalErrors: 0,
}

function makeState(overrides: Partial<SessionState> = {}): SessionState {
  return {
    session_id: SESSION_ID,
    plan_slug: "done-plan",
    plan_title: "Done Plan",
    plan_dir: PLAN_DIR,
    date_key: "2026-04-12",
    timestamp: new Date().toISOString(),
    source: "plan-mode",
    harness: "claude",
    cc_version: "v1.0.0",
    ...overrides,
  }
}

function makeInput(overrides: Partial<ExecutionCaptureInput> = {}): ExecutionCaptureInput {
  return {
    sessionId: SESSION_ID,
    state: makeState(),
    config,
    vaultPath: null,
    execStats,
    transcriptStats,
    planStats: null,
    toolLogPlan: null,
    toolLogExec,
    skillInvocations: [],
    narrativeText: "Refactored the writer and updated the surrounding tests.",
    durationMs: 60_000,
    project: "testproj",
    stopTimestamp: new Date().toISOString(),
    turnCount: 1,
    ...overrides,
  }
}

/** Catch-all process spy: records every call and succeeds silently unless asked to
 *  fail the summary-note `create` (to exercise the keep-state.md failure path). */
function installRecorder(opts: { failSummaryCreate?: boolean } = {}): {
  restore: () => void
  calls: string[][]
  syncCalls: string[][]
} {
  const calls: string[][] = []
  const syncCalls: string[][] = []
  const syncSpy = spyOn(spawn, "runCommandSync").mockImplementation(((cmd: string[]) => {
    calls.push([...cmd])
    syncCalls.push([...cmd])
    const result: SpawnResult = { exitCode: 0, success: true, stdout: "", stderr: "" }
    if (opts.failSummaryCreate) {
      const pathArg = cmd.find((a) => a.startsWith("path=")) ?? ""
      if (cmd.includes("create") && pathArg.endsWith("/summary")) {
        result.exitCode = 1
        result.success = false
      }
    }
    return result
  }) as typeof spawn.runCommandSync)
  const asyncSpy = spyOn(spawn, "runCommand").mockImplementation((cmd: string[]) => {
    calls.push([...cmd])
    const pathArg = cmd.find((a) => a.startsWith("path=")) ?? ""
    const failed = Boolean(
      opts.failSummaryCreate && cmd.includes("create") && pathArg.endsWith("/summary"),
    )
    const stream = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close()
        },
      })
    return {
      stdout: stream(),
      stderr: stream(),
      exited: Promise.resolve(failed ? 1 : 0),
      kill: () => {},
      pid: 1,
    }
  })
  return {
    restore: () => {
      syncSpy.mockRestore()
      asyncSpy.mockRestore()
    },
    calls,
    syncCalls,
  }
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

beforeEach(() => {
  process.env.CAPTURE_PLAN_MOCK_SUMMARIZE = "1"
})

afterEach(() => {
  delete process.env.CAPTURE_PLAN_MOCK_SUMMARIZE
})

describe("writeExecutionCapture", () => {
  it("writes summary, tools-stats, tools-log, the journal callout, and consumes state.md", async () => {
    const { restore, calls } = installRecorder()
    const result = await writeExecutionCapture(makeInput())
    restore()

    expect(result).not.toBeNull()
    expect(result?.summaryPath).toBe(`${PLAN_DIR}/summary`)

    const summaryCreates = createCallsFor(calls, "/summary")
    expect(summaryCreates.length).toBe(1)
    expect(summaryCreates[0]).toContain(`path=${PLAN_DIR}/summary`)
    expect(contentOf(summaryCreates[0])).toContain("# Done: Done Plan")

    expect(createCallsFor(calls, "/tools-stats").length).toBe(1)
    expect(createCallsFor(calls, "/tools-log").length).toBe(1)

    // Journal "done" callout appended (writer's only append of this kind)
    expect(calls.some((c) => c.includes("append") && c.some((a) => a.includes("Journal")))).toBe(
      true,
    )

    // state.md consumed
    expect(
      calls.some((c) => c.includes("delete") && c.some((a) => a === `path=${PLAN_DIR}/state.md`)),
    ).toBe(true)

    expect(result?.wroteTools).toBe(true)
    expect(result?.wroteLog).toBe(true)
  })

  it("sets wroteTools/wroteLog false when there is no stats or tool-log content", async () => {
    const { restore } = installRecorder()
    const result = await writeExecutionCapture(
      makeInput({
        execStats: { ...execStats, filesChanged: [] },
        transcriptStats: null,
        planStats: null,
        toolLogPlan: null,
        toolLogExec: null,
      }),
    )
    restore()

    expect(result).not.toBeNull()
    expect(result?.wroteTools).toBe(false)
    expect(result?.wroteLog).toBe(false)
  })

  it("keeps state.md and returns null when the summary note cannot be written", async () => {
    const { restore, calls } = installRecorder({ failSummaryCreate: true })
    const result = await writeExecutionCapture(makeInput())
    restore()

    expect(result).toBeNull()
    expect(
      calls.some((c) => c.includes("delete") && c.some((a) => a === `path=${PLAN_DIR}/state.md`)),
    ).toBe(false)
  })

  it("emits oc_version provenance from state for opencode harnesses", async () => {
    const { restore, calls } = installRecorder()
    const result = await writeExecutionCapture(
      makeInput({
        state: makeState({ harness: "opencode", cc_version: undefined, oc_version: "0.1.0" }),
      }),
    )
    restore()

    expect(result).not.toBeNull()
    const summaryContent = contentOf(createCallsFor(calls, "/summary")[0])
    expect(summaryContent).toContain("harness: opencode")
    expect(summaryContent).toContain('oc_version: "0.1.0"')
  })

  it("omits the plan wikilink from the summary note for opencode source", async () => {
    const { restore, calls } = installRecorder()
    const result = await writeExecutionCapture(
      makeInput({
        state: makeState({
          source: "opencode",
          harness: "opencode",
          cc_version: undefined,
          oc_version: "0.1.0",
        }),
      }),
    )
    restore()

    expect(result).not.toBeNull()
    const summaryContent = contentOf(createCallsFor(calls, "/summary")[0])
    expect(summaryContent).toContain("harness: opencode")
    expect(summaryContent).toContain('oc_version: "0.1.0"')
    expect(summaryContent).not.toContain('plan: "')
  })

  it("increments the journal plans counter by default", async () => {
    const { restore, calls } = installRecorder()
    await writeExecutionCapture(makeInput())
    restore()

    expect(calls.some((c) => c.includes("property:set") && c.includes("name=plans"))).toBe(true)
  })

  it("leaves the journal plans counter alone when incrementPlans is false", async () => {
    const { restore, calls } = installRecorder()
    const result = await writeExecutionCapture(makeInput({ incrementPlans: false }))
    restore()

    expect(result).not.toBeNull()
    expect(calls.some((c) => c.includes("name=plans"))).toBe(false)
    // The rest of the journal frontmatter is still maintained.
    expect(calls.some((c) => c.includes("property:set") && c.includes("name=type"))).toBe(true)
  })

  it("routes every vault call through the non-blocking spawn for opencode source", async () => {
    const { restore, calls, syncCalls } = installRecorder()
    const result = await writeExecutionCapture(
      makeInput({
        state: makeState({
          source: "opencode",
          harness: "opencode",
          cc_version: undefined,
          oc_version: "0.1.0",
        }),
        vaultPath: "/nonexistent-vault-root",
      }),
    )
    restore()

    expect(result).not.toBeNull()
    expect(calls.length).toBeGreaterThan(0)
    // A blocking spawnSync would stall OpenCode's long-lived server event loop.
    expect(syncCalls).toEqual([])
  })

  it("uses the async CLI for an OpenCode superpowers capture and links the plan", async () => {
    const { restore, calls, syncCalls } = installRecorder()
    const result = await writeExecutionCapture(
      makeInput({
        state: makeState({
          source: "superpowers",
          harness: "opencode",
          cc_version: undefined,
          oc_version: "2.5.1",
        }),
        vaultPath: "/nonexistent-vault-root",
      }),
    )
    restore()

    expect(result).not.toBeNull()
    expect(syncCalls).toEqual([])
    const summaryContent = contentOf(createCallsFor(calls, "/summary")[0])
    expect(summaryContent).toContain("harness: opencode")
    expect(summaryContent).toContain(`plan: "[[${PLAN_DIR}/plan|`)
  })

  describe("session.enabled gate", () => {
    const eventsFile = join(tmpdir(), `capture-plan-events-${SESSION_ID}.jsonl`)
    const sessionConfig = (enabled: boolean): Config => ({
      ...config,
      session: { enabled, path: "Claude/Sessions" },
    })

    beforeEach(() => rmSync(eventsFile, { force: true }))
    afterEach(() => rmSync(eventsFile, { force: true }))

    for (const harness of ["claude", "opencode"] as const) {
      it(`writes no session doc and leaves no event buffer when sessions are disabled (${harness})`, async () => {
        const { restore, calls } = installRecorder()
        const result = await writeExecutionCapture(
          makeInput({
            config: sessionConfig(false),
            state: makeState(
              harness === "opencode"
                ? { harness, cc_version: undefined, oc_version: "2.5.1" }
                : { harness },
            ),
          }),
        )
        restore()

        expect(result).not.toBeNull()
        expect(calls.some((c) => c.some((a) => a.includes("Claude/Sessions")))).toBe(false)
        expect(existsSync(eventsFile)).toBe(false)
      })
    }

    it("upserts the session doc when sessions are enabled", async () => {
      const { restore, calls } = installRecorder()
      const result = await writeExecutionCapture(makeInput({ config: sessionConfig(true) }))
      restore()

      expect(result).not.toBeNull()
      const sessionCreates = calls.filter(
        (c) =>
          c.includes("create") &&
          c.some((a) => a.startsWith("path=") && a.includes("Claude/Sessions")),
      )
      expect(sessionCreates.length).toBeGreaterThan(0)
    })
  })
})

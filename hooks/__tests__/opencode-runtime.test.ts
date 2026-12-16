// opencode-runtime.test.ts — OpenCode runtime tool/skill registration (opencode/runtime.ts)
//
// A fake plugin context whose `tool.transform` / `skill.transform` hand a recording editor
// to the callback; tools are then executed directly against a temp project directory.

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type RuntimeContext, registerRuntime } from "../../opencode/runtime.ts"

const ENV_KEYS = ["LOCALAPPDATA", "HOME", "USERPROFILE"] as const

/** A tool definition as recorded from `ToolEditor.add`. */
interface RecordedTool {
  name: string
  description: string
  input: Record<string, unknown>
  execute: (
    input: Record<string, unknown>,
    tctx: { sessionID: string },
  ) => Promise<{ content: string }>
}

/** A skill definition as recorded from `SkillEditor.add`. */
interface RecordedSkill {
  id: string
  name: string
  description?: string
  path: string
  content: string
}

describe("registerRuntime", () => {
  let projectDir: string
  let userHome: string
  const savedEnv: Record<string, string | undefined> = {}
  const tools: RecordedTool[] = []
  const skills: RecordedSkill[] = []

  function makeCtx(): RuntimeContext {
    return {
      app: { version: "9.9.9" },
      location: { directory: "/plugin-dir" },
      session: {
        get: async ({ sessionID }) => {
          if (sessionID !== "ses_x") throw new Error("unknown session")
          return { id: "ses_x", location: { directory: projectDir } }
        },
        context: async () => [],
      },
      tool: {
        transform: async (cb) => {
          cb({ add: (tool: unknown) => tools.push(tool as RecordedTool) })
        },
      },
      skill: {
        transform: async (cb) => {
          cb({ add: (skill: unknown) => skills.push(skill as RecordedSkill) })
        },
      },
    } as unknown as RuntimeContext
  }

  beforeEach(async () => {
    projectDir = mkdtempSync(join(tmpdir(), "oc-runtime-project-"))
    userHome = mkdtempSync(join(tmpdir(), "oc-runtime-home-"))
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k]
      process.env[k] = userHome
    }
    tools.length = 0
    skills.length = 0
    await registerRuntime(makeCtx())
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(userHome, { recursive: true, force: true })
  })

  function tool(name: string): RecordedTool {
    const found = tools.find((t) => t.name === name)
    if (!found) throw new Error(`tool not registered: ${name}`)
    return found
  }

  it("registers the three capture tools", () => {
    expect(tools.map((t) => t.name)).toEqual([
      "capture_config",
      "capture_session_print",
      "capture_session_toggle",
    ])
  })

  it("registers the three prefixed skills with readable bodies", () => {
    expect(skills.map((s) => s.id)).toEqual([
      "capture-plan-config-print",
      "capture-plan-session-print",
      "capture-plan-session",
    ])
    const toolFor: Record<string, string> = {
      "capture-plan-config-print": "capture_config",
      "capture-plan-session-print": "capture_session_print",
      "capture-plan-session": "capture_session_toggle",
    }
    for (const skill of skills) {
      expect(skill.name).toBe(skill.id)
      expect(existsSync(skill.path)).toBe(true)
      expect(skill.content.trim()).not.toBe("")
      expect(skill.content).toContain(toolFor[skill.id] ?? "")
      expect(skill.content).not.toContain("CLAUDE_PLUGIN_ROOT")
    }
  })

  it("capture_config reads the invoking session's project, not the plugin location", async () => {
    const result = await tool("capture_config").execute({}, { sessionID: "ses_x" })
    const report = JSON.parse(result.content)
    expect(report.configPaths.opencode).toBe(join(projectDir, ".opencode", "capture-plan.toml"))
  })

  it("capture_config falls back to the plugin location when the session lookup fails", async () => {
    const result = await tool("capture_config").execute({}, { sessionID: "ses_unknown" })
    const report = JSON.parse(result.content)
    expect(report.configPaths.opencode).toBe(join("/plugin-dir", ".opencode", "capture-plan.toml"))
  })

  it("capture_session_toggle writes the session project's .opencode file", async () => {
    mkdirSync(join(projectDir, ".opencode"), { recursive: true })
    const result = await tool("capture_session_toggle").execute(
      { scope: "project", enabled: true },
      { sessionID: "ses_x" },
    )
    const file = join(projectDir, ".opencode", "capture-plan.toml")
    expect(readFileSync(file, "utf8")).toContain("enabled = true")
    expect(JSON.parse(result.content).path).toBe(file)
  })

  it("capture_session_toggle rejects a non-boolean enabled without writing", async () => {
    mkdirSync(join(projectDir, ".opencode"), { recursive: true })
    await expect(
      tool("capture_session_toggle").execute(
        { scope: "project", enabled: "true" },
        { sessionID: "ses_x" },
      ),
    ).rejects.toThrow("enabled must be a boolean")
    expect(existsSync(join(projectDir, ".opencode", "capture-plan.toml"))).toBe(false)
  })
})

describe("registerRuntime registrations", () => {
  it("returns a handle that disposes the tool and skill registrations", async () => {
    const disposed: string[] = []
    const ctx = {
      app: { version: "9.9.9" },
      location: { directory: "/plugin-dir" },
      session: { get: async () => ({}), context: async () => [] },
      tool: {
        transform: async (cb: (editor: { add(t: unknown): void }) => void) => {
          cb({ add: () => {} })
          return { dispose: async () => void disposed.push("tool") }
        },
      },
      skill: {
        transform: async (cb: (editor: { add(s: unknown): void }) => void) => {
          cb({ add: () => {} })
          return { dispose: async () => void disposed.push("skill") }
        },
      },
    } as unknown as RuntimeContext

    const handle = await registerRuntime(ctx)
    expect(disposed).toEqual([])
    await handle.dispose()
    expect(disposed.sort()).toEqual(["skill", "tool"])
  })

  it("disposes the tool registration when the skill registration fails", async () => {
    const disposed: string[] = []
    const ctx = {
      app: { version: "9.9.9" },
      location: { directory: "/plugin-dir" },
      session: { get: async () => ({}), context: async () => [] },
      tool: {
        transform: async () => ({ dispose: async () => void disposed.push("tool") }),
      },
      skill: {
        transform: async () => {
          throw new Error("skill registry down")
        },
      },
    } as unknown as RuntimeContext

    await expect(registerRuntime(ctx)).rejects.toThrow("skill registry down")
    expect(disposed).toEqual(["tool"])
  })
})

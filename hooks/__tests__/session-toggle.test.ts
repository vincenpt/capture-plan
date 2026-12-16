import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setSessionEnabled } from "../lib/session-toggle.ts"

const ENV_KEYS = ["LOCALAPPDATA", "HOME", "USERPROFILE"] as const

describe("setSessionEnabled", () => {
  let dir: string
  let userHome: string
  const savedEnv: Record<string, string | undefined> = {}

  /** Where the platform's user-global config lives under the isolated env. */
  function expectedUserPath(): string {
    return process.platform === "win32"
      ? join(userHome, "capture-plan", "config.toml")
      : join(userHome, ".config", "capture-plan", "config.toml")
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "session-toggle-project-"))
    userHome = mkdtempSync(join(tmpdir(), "session-toggle-home-"))
    for (const k of ENV_KEYS) {
      savedEnv[k] = process.env[k]
      process.env[k] = userHome
    }
  })

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]
      else process.env[k] = savedEnv[k]
    }
    rmSync(dir, { recursive: true, force: true })
    rmSync(userHome, { recursive: true, force: true })
  })

  it("writes the project scope to <dir>/.opencode/capture-plan.toml", async () => {
    const result = await setSessionEnabled({
      scope: "project",
      enabled: true,
      directory: dir,
      projectDir: ".opencode",
    })

    expect(result.path).toBe(join(dir, ".opencode", "capture-plan.toml"))
    expect(readFileSync(result.path, "utf8")).toContain("enabled = true")
    expect(result.effective).toBe(true)
    expect(result.shadowedBy).toBeUndefined()
  })

  it("writes the user scope to the platform user config path", async () => {
    const result = await setSessionEnabled({
      scope: "user",
      enabled: true,
      directory: dir,
      projectDir: ".opencode",
    })

    expect(result.path).toBe(expectedUserPath())
    expect(readFileSync(result.path, "utf8")).toContain("enabled = true")
  })

  it("reports a project layer that shadows a user-scope write", async () => {
    mkdirSync(join(dir, ".claude"), { recursive: true })
    writeFileSync(join(dir, ".claude", "capture-plan.toml"), "[session]\nenabled = true\n", "utf8")

    const result = await setSessionEnabled({
      scope: "user",
      enabled: false,
      directory: dir,
      projectDir: ".opencode",
    })

    expect(result.enabled).toBe(false)
    expect(result.effective).toBe(true)
    expect(result.shadowedBy).toBe(join(dir, ".claude", "capture-plan.toml"))
  })

  it("set-session-enabled CLI writes the user scope to the same path loadConfig reads", () => {
    const proc = Bun.spawnSync(
      ["bun", join(import.meta.dir, "..", "set-session-enabled.ts"), "user", "true"],
      {
        env: { ...process.env, CLAUDE_CWD: dir },
        stdout: "pipe",
        stderr: "pipe",
      },
    )

    expect(proc.exitCode).toBe(0)
    const out = JSON.parse(proc.stdout.toString()) as { path: string; effective: boolean }
    expect(out.path).toBe(expectedUserPath())
    expect(out.effective).toBe(true)
  })
})

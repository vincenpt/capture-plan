import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildConfigReport } from "../lib/config-report.ts"

const ENV_KEYS = ["LOCALAPPDATA", "HOME", "USERPROFILE"] as const

describe("buildConfigReport", () => {
  let projectDir: string
  let userHome: string
  const savedEnv: Record<string, string | undefined> = {}

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "cfg-report-project-"))
    userHome = mkdtempSync(join(tmpdir(), "cfg-report-home-"))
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
    rmSync(projectDir, { recursive: true, force: true })
    rmSync(userHome, { recursive: true, force: true })
  })

  it("attributes a .opencode project value to the project layer", async () => {
    mkdirSync(join(projectDir, ".opencode"), { recursive: true })
    writeFileSync(
      join(projectDir, ".opencode", "capture-plan.toml"),
      "[session]\nenabled = true\n",
      "utf8",
    )

    const report = await buildConfigReport(projectDir)

    expect(report.options.find((o) => o.key === "session.enabled")).toEqual({
      key: "session.enabled",
      value: true,
      source: "project",
    })
    expect(report.configPaths.opencode).toBe(join(projectDir, ".opencode", "capture-plan.toml"))
  })

  it("reports no project paths without a directory", async () => {
    const report = await buildConfigReport(undefined)

    expect(report.configPaths.project).toBeNull()
    expect(report.configPaths.opencode).toBeNull()
  })
})

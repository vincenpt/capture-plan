// config-cascade-overrides.test.ts — Verifies that each config layer overrides lower layers
// and that source attribution is correct for every option in the matrix.

import { describe, expect, it } from "bun:test"
import { EXPECTED_OPTIONS, findOption, runPrintConfig, tomlFor } from "./_config-cascade-helpers.ts"

describe("plugin layer overrides default", () => {
  it.each(EXPECTED_OPTIONS)("$key", async (spec) => {
    const output = await runPrintConfig({
      pluginToml: tomlFor(spec, spec.pluginSample),
    })
    const option = findOption(output.options, spec.key)
    expect(option.value).toEqual(spec.pluginSample)
    expect(option.source).toBe("plugin")
  })
})

describe("user layer overrides plugin", () => {
  it.each(EXPECTED_OPTIONS)("$key", async (spec) => {
    // session.enabled: plugin=true, user=false — user wins, value is false
    const output = await runPrintConfig({
      pluginToml: tomlFor(spec, spec.pluginSample),
      userToml: tomlFor(spec, spec.userSample),
    })
    const option = findOption(output.options, spec.key)
    expect(option.value).toEqual(spec.userSample)
    expect(option.source).toBe("user")
  })
})

describe("project layer overrides user", () => {
  it.each(EXPECTED_OPTIONS)("$key", async (spec) => {
    const output = await runPrintConfig({
      pluginToml: tomlFor(spec, spec.pluginSample),
      userToml: tomlFor(spec, spec.userSample),
      projectToml: tomlFor(spec, spec.projectSample),
    })
    const option = findOption(output.options, spec.key)
    expect(option.value).toEqual(spec.projectSample)
    expect(option.source).toBe("project")
  })
})

describe("opencode project layer overrides .claude project layer", () => {
  it("reports the .opencode value and project provenance for a conflicting key", async () => {
    const output = await runPrintConfig({
      projectToml: 'vault = "claude-vault"\nproject_name = "claude-project"\n',
      opencodeProjectToml: 'vault = "opencode-vault"\n',
    })
    const vault = findOption(output.options, "vault")
    expect(vault.value).toBe("opencode-vault")
    expect(vault.source).toBe("project")
    const projectName = findOption(output.options, "project_name")
    expect(projectName.value).toBe("claude-project")
  })
})

describe("derived defaults", () => {
  it("session.scan_paths default follows the effective session.path", async () => {
    const output = await runPrintConfig({
      userToml: '[session]\npath = "Claude/Win/Sessions"\n',
    })
    const option = findOption(output.options, "session.scan_paths")
    expect(option.value).toEqual(["Claude/Win/Sessions"])
    expect(option.source).toBe("default")
  })
})

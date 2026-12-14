// harness.test.ts — Harness provenance + injectable identity seam

import { afterEach, describe, expect, it } from "bun:test"
import { formatProvenanceYaml, getHarnessInfo, setHarnessInfoProvider } from "../lib/harness.ts"

afterEach(() => {
  setHarnessInfoProvider(null)
})

describe("formatProvenanceYaml", () => {
  it("emits harness + cc_version for claude and no oc_version", () => {
    const yaml = formatProvenanceYaml({ harness: "claude", version: "v1.0.28" })
    expect(yaml).toContain("harness: claude")
    expect(yaml).toContain('cc_version: "v1.0.28"')
    expect(yaml).not.toContain("oc_version")
  })

  it("emits harness + oc_version for opencode and no cc_version", () => {
    const yaml = formatProvenanceYaml({ harness: "opencode", version: "0.1.0" })
    expect(yaml).toContain("harness: opencode")
    expect(yaml).toContain('oc_version: "0.1.0"')
    expect(yaml).not.toContain("cc_version")
  })

  it("emits only the harness line when version is undefined", () => {
    expect(formatProvenanceYaml({ harness: "opencode" })).toBe("\nharness: opencode")
    expect(formatProvenanceYaml({ harness: "claude" })).toBe("\nharness: claude")
  })
})

describe("harness info seam", () => {
  it("defaults the harness to claude", () => {
    expect(getHarnessInfo().harness).toBe("claude")
  })

  it("injected provider changes getHarnessInfo", () => {
    setHarnessInfoProvider(() => ({ harness: "opencode", version: "x" }))
    expect(getHarnessInfo()).toEqual({ harness: "opencode", version: "x" })
  })

  it("setHarnessInfoProvider(null) restores the default", () => {
    setHarnessInfoProvider(() => ({ harness: "opencode", version: "x" }))
    setHarnessInfoProvider(null)
    expect(getHarnessInfo().harness).toBe("claude")
  })
})

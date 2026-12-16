// opencode-superpowers.test.ts — superpowers plan/spec note writer for the OpenCode plugin
//
// The writer must use only the async Obsidian CLI helpers (the plugin runs in a long-lived
// server), so the obsidian exports are spied and `runCommandSync` is asserted untouched.

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { writeOpenCodeSuperpowersPlan } from "../../opencode/superpowers.ts"
import { setHarnessInfoProvider } from "../lib/harness.ts"
import * as obsidian from "../lib/obsidian.ts"
import * as obsidianAsync from "../lib/obsidian-async.ts"
import * as spawn from "../lib/spawn.ts"
import { setSummarizer } from "../lib/summarizer.ts"
import type { Config } from "../shared.ts"
import type { SuperpowersWrite } from "../transcript.ts"

const config: Config = {
  vault: "TestVault",
  plan: { path: "Claude/Plans", date_scheme: "calendar" },
  journal: { path: "Claude/Journal", date_scheme: "calendar" },
  skills: { path: "Claude/Skills", date_scheme: "calendar" },
  session: { enabled: false, path: "Claude/Sessions" },
  bases: { enabled: true, path: "Claude/Bases" },
}

const PLAN_PATH = "C:\\repo\\docs\\superpowers\\plans\\2026-12-16-cache-ttl.md"
const SPEC_PATH = "C:\\repo\\docs\\superpowers\\specs\\2026-12-16-cache-ttl-design.md"

const planWrite: SuperpowersWrite = {
  index: 4,
  type: "plan",
  filePath: PLAN_PATH,
  title: "Cache TTL Plan",
  content: "# Cache TTL Plan\n\nStep one: add a TTL to the cache layer.\n",
}
const specWrite: SuperpowersWrite = {
  index: 2,
  type: "spec",
  filePath: SPEC_PATH,
  title: "Cache TTL Design",
  content: "# Cache TTL Design\n\nThe cache needs an expiry window per entry.\n",
}

type Spy = ReturnType<typeof spyOn>
let spies: Spy[] = []
let createSpy: Spy
let counterSpy: Spy
let calloutSpy: Spy
let journalSpy: Spy
let syncSpy: Spy

beforeEach(() => {
  setHarnessInfoProvider(() => ({ harness: "opencode", version: "2.5.1" }))
  setSummarizer({
    summarize: async () => ({ summary: "S", tags: "a,b" }),
    summarizeSession: async () => null,
  })
  createSpy = spyOn(obsidian, "createVaultNoteAsync").mockResolvedValue({
    success: true,
    exitCode: 0,
    stdout: "",
    stderr: "",
  })
  counterSpy = spyOn(obsidian, "nextCounterAsync").mockResolvedValue(3)
  const vaultSpy = spyOn(obsidian, "getVaultPathAsync").mockResolvedValue("/vault")
  calloutSpy = spyOn(obsidianAsync, "appendOrCreateCalloutAsync").mockResolvedValue(undefined)
  journalSpy = spyOn(obsidian, "updateJournalFrontmatterAsync").mockResolvedValue(undefined)
  syncSpy = spyOn(spawn, "runCommandSync")
  spies = [createSpy, counterSpy, vaultSpy, calloutSpy, journalSpy, syncSpy]
})

afterEach(() => {
  for (const s of spies) s.mockRestore()
  setHarnessInfoProvider(null)
  setSummarizer(null)
})

describe("writeOpenCodeSuperpowersPlan", () => {
  it("writes plan.md with superpowers source and opencode provenance", async () => {
    const state = await writeOpenCodeSuperpowersPlan({
      sessionId: "ses_abc",
      writes: [specWrite, planWrite],
      config,
      project: "repo",
    })

    const [path, content] = createSpy.mock.calls[0]
    expect(path.endsWith("/003-cache-ttl-plan/plan")).toBe(true)
    expect(content).toContain("source: superpowers")
    expect(content).toContain("harness: opencode")
    expect(content).toContain('oc_version: "2.5.1"')
    expect(content).toContain('spec_file: "C:/repo/docs/superpowers/plans/2026-12-16-cache-ttl.md"')
    expect(content).not.toContain("\\")
    expect(state?.source).toBe("superpowers")
    expect(state?.harness).toBe("opencode")
    expect(state?.oc_version).toBe("2.5.1")
    expect(state?.plan_title).toBe("Cache TTL Plan")
    expect(calloutSpy.mock.calls[0][3]).toBe("superpowers")
    expect(calloutSpy.mock.calls[0][1]).toContain("[[")
  })

  it("writes the spec as a sibling linked to the plan", async () => {
    await writeOpenCodeSuperpowersPlan({
      sessionId: "ses_abc",
      writes: [specWrite, planWrite],
      config,
      project: "repo",
    })

    expect(createSpy.mock.calls.length).toBe(2)
    const [path, content] = createSpy.mock.calls[1]
    expect(path.endsWith("/spec")).toBe(true)
    expect(content).toContain("type: spec")
    expect(content).toContain('plan: "[[')
  })

  it("escapes double quotes in the plan title inside the spec's plan link", async () => {
    const quoted: SuperpowersWrite = {
      ...planWrite,
      content: '# The "Fast" Cache Plan\n\nStep one: add a TTL to the cache layer.\n',
    }
    await writeOpenCodeSuperpowersPlan({
      sessionId: "ses_abc",
      writes: [specWrite, quoted],
      config,
      project: "repo",
    })

    const [, content] = createSpy.mock.calls[1]
    expect(content).toContain('|The \\"Fast\\" Cache Plan]]"')
  })

  it("counts the plan once when fresh and never on reuse", async () => {
    await writeOpenCodeSuperpowersPlan({
      sessionId: "ses_abc",
      writes: [planWrite],
      config,
      project: "repo",
    })
    expect(journalSpy.mock.calls[0][3]).toEqual({ incrementPlans: true })
    expect(counterSpy).toHaveBeenCalledTimes(1)

    createSpy.mockClear()
    counterSpy.mockClear()
    journalSpy.mockClear()
    await writeOpenCodeSuperpowersPlan({
      sessionId: "ses_abc",
      writes: [planWrite],
      config,
      project: "repo",
      reuse: { planDir: "Claude/Plans/x/001-old", title: "Old" },
    })
    expect(journalSpy.mock.calls[0][3]).toEqual({ incrementPlans: false })
    expect(createSpy.mock.calls[0][0].startsWith("Claude/Plans/x/001-old/")).toBe(true)
    expect(counterSpy).not.toHaveBeenCalled()
  })

  it("never uses the blocking CLI", async () => {
    await writeOpenCodeSuperpowersPlan({
      sessionId: "ses_abc",
      writes: [specWrite, planWrite],
      config,
      project: "repo",
    })
    expect(syncSpy).not.toHaveBeenCalled()
  })

  it("returns null for an empty plan", async () => {
    const state = await writeOpenCodeSuperpowersPlan({
      sessionId: "ses_abc",
      writes: [{ ...planWrite, content: "# T" }],
      config,
      project: "repo",
    })
    expect(state).toBeNull()
    expect(createSpy).not.toHaveBeenCalled()
  })
})

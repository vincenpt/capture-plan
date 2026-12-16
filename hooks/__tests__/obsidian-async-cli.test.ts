// obsidian-async-cli.test.ts — Non-blocking Obsidian CLI helpers used by the OpenCode plugin
//
// Covers the `*Async` vault helpers (obsidian.ts), the async Bases reconciliation
// (bases.ts), and the async state-marker write/consume (session-state.ts). The CLI is
// mocked at the `runCommand` spawn seam with a scripted responder, so every argv the
// helpers emit is observable and each call's stdout/exit code is controllable.

import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { buildBaseDefinitions, syncBasesAsync } from "../lib/bases.ts"
import {
  appendToJournalAsync,
  createVaultNoteAsync,
  getVaultPathAsync,
  listVaultFoldersAsync,
  nextCounterAsync,
  readVaultNoteAsync,
  runObsidianAsync,
  updateJournalFrontmatterAsync,
} from "../lib/obsidian.ts"
import {
  deleteVaultStateAsync,
  parseStateFromFrontmatter,
  writeVaultStateAsync,
} from "../lib/session-state.ts"
import * as spawn from "../lib/spawn.ts"
import type { Config, SessionState } from "../shared.ts"

/** Scripted reply for one CLI call. */
interface Reply {
  stdout?: string
  exitCode?: number
}

/** Build a web stream carrying `text`. */
function stream(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (text) controller.enqueue(new TextEncoder().encode(text))
      controller.close()
    },
  })
}

let restoreSpawn: (() => void) | null = null

/** Mock the async spawn seam. `respond` maps each argv (minus the executable) to a reply. */
function mockCli(respond: (args: string[]) => Reply = () => ({})): string[][] {
  const calls: string[][] = []
  const spy = spyOn(spawn, "runCommand").mockImplementation((cmd: string[]) => {
    const args = cmd.slice(1)
    calls.push(args)
    const reply = respond(args)
    return {
      stdout: stream(reply.stdout ?? ""),
      stderr: stream(""),
      exited: Promise.resolve(reply.exitCode ?? 0),
      kill: () => {},
      pid: 1,
    }
  })
  restoreSpawn = () => spy.mockRestore()
  return calls
}

afterEach(() => {
  restoreSpawn?.()
  restoreSpawn = null
})

const has = (args: string[], token: string) => args.includes(token)
const argValue = (args: string[], key: string) =>
  args.find((a) => a.startsWith(`${key}=`))?.slice(key.length + 1)

describe("runObsidianAsync", () => {
  it("scopes the call to a vault and trims output", async () => {
    const calls = mockCli(() => ({ stdout: "  hello \n" }))
    const result = await runObsidianAsync(["read", "path=a.md"], "MyVault")
    expect(calls[0]).toEqual(["vault=MyVault", "read", "path=a.md"])
    expect(result).toEqual({ stdout: "hello", stderr: "", exitCode: 0 })
  })

  it("treats an `Error:` stdout as failure even on exit 0", async () => {
    mockCli(() => ({ stdout: "Error: File not found" }))
    expect((await runObsidianAsync(["read", "path=x.md"])).exitCode).toBe(1)
  })

  it("reports a timeout and kills the process when the CLI hangs", async () => {
    let killed = false
    const spy = spyOn(spawn, "runCommand").mockImplementation(() => ({
      stdout: stream(""),
      stderr: stream(""),
      exited: new Promise<number>(() => {}),
      kill: () => {
        killed = true
      },
      pid: 1,
    }))
    restoreSpawn = () => spy.mockRestore()
    const result = await runObsidianAsync(["read", "path=x.md"], undefined, 20)
    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain("timed out")
    expect(killed).toBe(true)
  })

  it("disarms the watchdog when reading the child's output throws", async () => {
    // Bun throws synchronously from `new Response(stream)` for a child that failed to
    // spawn; simulate with an already-locked stream.
    const locked = stream("")
    locked.getReader()
    let killed = false
    const spy = spyOn(spawn, "runCommand").mockImplementation(() => ({
      stdout: locked,
      stderr: stream(""),
      exited: Promise.resolve(1),
      kill: () => {
        killed = true
      },
      pid: 1,
    }))
    restoreSpawn = () => spy.mockRestore()
    const result = await runObsidianAsync(["read", "path=x.md"], undefined, 30)
    expect(result.exitCode).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(killed).toBe(false)
  })
})

describe("async vault reads", () => {
  it("getVaultPathAsync returns the trimmed path, or null on failure/empty output", async () => {
    mockCli(() => ({ stdout: "/vaults/main\n" }))
    expect(await getVaultPathAsync("main")).toBe("/vaults/main")
    restoreSpawn?.()
    mockCli(() => ({ stdout: "", exitCode: 0 }))
    expect(await getVaultPathAsync("main")).toBeNull()
    restoreSpawn?.()
    mockCli(() => ({ stdout: "/vaults/main", exitCode: 2 }))
    expect(await getVaultPathAsync("main")).toBeNull()
  })

  it("readVaultNoteAsync adds .md and returns null on failure or empty content", async () => {
    const calls = mockCli((args) => (argValue(args, "path") === "a/b.md" ? { stdout: "body" } : {}))
    expect(await readVaultNoteAsync("a/b")).toBe("body")
    expect(argValue(calls[0], "path")).toBe("a/b.md")
    expect(await readVaultNoteAsync("missing")).toBeNull()
  })

  it("listVaultFoldersAsync keeps only immediate children of the folder", async () => {
    mockCli(() => ({
      stdout: [
        "Plans/2026/12-16/001-a",
        "Plans/2026/12-16/002-b",
        "Plans/2026/12-16/002-b/nested",
        "Plans/2026/12-160/003-sibling-prefix",
        "Other/001-x",
      ].join("\n"),
    }))
    expect(await listVaultFoldersAsync("Plans/2026/12-16")).toEqual(["001-a", "002-b"])
  })

  it("listVaultFoldersAsync returns [] when the CLI fails", async () => {
    mockCli(() => ({ exitCode: 1, stdout: "Plans/x/001-a" }))
    expect(await listVaultFoldersAsync("Plans/x")).toEqual([])
  })

  it("nextCounterAsync returns max counter + 1, ignoring non-counter folders", async () => {
    mockCli(() => ({ stdout: "D/003-a\nD/010-b\nD/notes\nD/007-c" }))
    expect(await nextCounterAsync("D")).toBe(11)
  })

  it("nextCounterAsync starts at 1 for an empty or unreadable directory", async () => {
    mockCli(() => ({ exitCode: 1 }))
    expect(await nextCounterAsync("D")).toBe(1)
  })
})

describe("async vault writes", () => {
  it("createVaultNoteAsync uses create+overwrite+silent and reports success", async () => {
    const calls = mockCli()
    const result = await createVaultNoteAsync("P/note", "line1\nline2", "V")
    expect(result.success).toBe(true)
    expect(calls[0]).toEqual([
      "vault=V",
      "create",
      "path=P/note",
      "content=line1\nline2",
      "overwrite",
      "silent",
    ])
  })

  it("appendToJournalAsync escapes wikilink pipes and appends once when the note exists", async () => {
    const calls = mockCli()
    await appendToJournalAsync("- [[a/b|Title]]", "J/2026-12-16", "V")
    expect(calls.length).toBe(1)
    expect(has(calls[0], "append")).toBe(true)
    expect(argValue(calls[0], "path")).toBe("J/2026-12-16.md")
    expect(argValue(calls[0], "content")).toBe("- [[a/b\\|Title]]")
  })

  it("appendToJournalAsync creates the journal and retries when the first append fails", async () => {
    let appends = 0
    const calls = mockCli((args) => {
      if (has(args, "append")) {
        appends++
        return { exitCode: appends === 1 ? 1 : 0 }
      }
      return {}
    })
    await appendToJournalAsync("entry", "J/day")
    expect(calls.map((c) => c[0])).toEqual(["append", "create", "append"])
    expect(argValue(calls[1], "path")).toBe("J/day.md")
  })

  it("updateJournalFrontmatterAsync sets props, increments plans, and merges project/tags", async () => {
    const calls = mockCli((args) => {
      if (has(args, "property:read") && has(args, "name=plans")) return { stdout: "2" }
      if (has(args, "property:read") && has(args, "name=projects")) return { stdout: "alpha" }
      if (has(args, "property:read") && has(args, "name=tags")) return { stdout: "old" }
      return {}
    })
    await updateJournalFrontmatterAsync(
      "J/day",
      { date: "2026-12-16", day: "Wednesday", project: "beta", tags: "new" },
      "V",
    )
    const sets = calls.filter((c) => has(c, "property:set"))
    const setOf = (name: string) => sets.find((c) => has(c, `name=${name}`))
    expect(argValue(setOf("type") ?? [], "value")).toBe("journal")
    expect(argValue(setOf("date") ?? [], "value")).toBe("2026-12-16")
    expect(argValue(setOf("day") ?? [], "value")).toBe("Wednesday")
    expect(argValue(setOf("plans") ?? [], "value")).toBe("3")
    expect(argValue(setOf("projects") ?? [], "value")).toBe("alpha,beta")
    const tagsValue = argValue(setOf("tags") ?? [], "value") ?? ""
    expect(tagsValue.split(",").sort()).toEqual(["new", "old"])
  })

  it("updateJournalFrontmatterAsync skips plans when incrementPlans is false and the project is known", async () => {
    const calls = mockCli((args) =>
      has(args, "property:read") && has(args, "name=projects") ? { stdout: "beta" } : {},
    )
    await updateJournalFrontmatterAsync(
      "J/day",
      { date: "2026-12-16", day: "Wednesday", project: "beta", tags: "" },
      "V",
      { incrementPlans: false },
    )
    expect(calls.some((c) => has(c, "name=plans"))).toBe(false)
    expect(calls.some((c) => has(c, "property:set") && has(c, "name=projects"))).toBe(false)
  })

  it("updateJournalFrontmatterAsync increments sessions only when asked", async () => {
    const calls = mockCli((args) =>
      has(args, "property:read") && has(args, "name=sessions") ? { stdout: "4" } : {},
    )
    await updateJournalFrontmatterAsync(
      "J/day",
      { date: "2026-12-16", day: "Wednesday", project: "", tags: "" },
      undefined,
      { incrementPlans: false, incrementSessions: true },
    )
    const set = calls.find((c) => has(c, "property:set") && has(c, "name=sessions"))
    expect(argValue(set ?? [], "value")).toBe("5")
  })

  it("updateJournalFrontmatterAsync is a no-op without a journal path", async () => {
    const calls = mockCli()
    await updateJournalFrontmatterAsync("", { date: "d", day: "x", project: "", tags: "" })
    expect(calls).toEqual([])
  })
})

describe("async session-state marker", () => {
  const state: SessionState = {
    session_id: "ses_1",
    plan_slug: "add-a-feature",
    plan_title: "Add a feature",
    plan_dir: "Claude/Plans/2026/12-16/008-add-a-feature",
    date_key: "2026-12-16",
    timestamp: "2026-12-16T10:00:00.000Z",
    journal_path: "Claude/Journal/2026/12-16",
    project: "capture-plan",
    harness: "opencode",
    oc_version: "1.2.3",
    source: "opencode",
  }

  it("writeVaultStateAsync writes state.md that round-trips through the parser", async () => {
    const calls = mockCli()
    expect(await writeVaultStateAsync(state, "V")).toBe(true)
    const create = calls.find((c) => has(c, "create"))
    expect(argValue(create ?? [], "path")).toBe(`${state.plan_dir}/state`)
    const parsed = parseStateFromFrontmatter(argValue(create ?? [], "content") ?? "")
    expect(parsed?.plan_dir).toBe(state.plan_dir)
    expect(parsed?.source).toBe("opencode")
    expect(parsed?.harness).toBe("opencode")
    expect(parsed?.oc_version).toBe("1.2.3")
    expect(parsed?.cc_version).toBeUndefined()
  })

  it("writeVaultStateAsync reports failure when the CLI write fails", async () => {
    mockCli(() => ({ exitCode: 1 }))
    expect(await writeVaultStateAsync(state)).toBe(false)
  })

  it("deleteVaultStateAsync permanently deletes the marker", async () => {
    const calls = mockCli()
    await deleteVaultStateAsync(state.plan_dir, "V")
    expect(calls[0]).toEqual(["vault=V", "delete", `path=${state.plan_dir}/state.md`, "permanent"])
  })
})

describe("syncBasesAsync", () => {
  const baseConfig: Config = {
    vault: "V",
    plan: { path: "Claude/Plans", date_scheme: "calendar" },
    journal: { path: "Claude/Journal", date_scheme: "calendar" },
    skills: { path: "Claude/Skills", date_scheme: "calendar" },
    session: { enabled: false, path: "Claude/Sessions" },
    bases: { enabled: true, path: "Claude/Bases" },
  }
  const defs = buildBaseDefinitions(baseConfig)

  it("does nothing and reports not-synced when bases are disabled", async () => {
    const calls = mockCli()
    const result = await syncBasesAsync({ ...baseConfig, bases: { enabled: false, path: "B" } })
    expect(result).toEqual({ synced: false, written: [], created: [] })
    expect(calls).toEqual([])
  })

  it("creates every base on a fresh vault and records them as created", async () => {
    mockCli((args) => (has(args, "read") ? { exitCode: 1 } : {}))
    const result = await syncBasesAsync(baseConfig)
    expect(result.synced).toBe(true)
    expect(result.created).toEqual(defs.map((d) => d.path))
    expect(result.written).toEqual(defs.map((d) => d.path))
  })

  it("skips bases whose content already matches and overwrites drifted ones", async () => {
    const drifted = defs[0]?.path
    const calls = mockCli((args) => {
      if (!has(args, "read")) return {}
      const path = argValue(args, "path")
      const def = defs.find((d) => d.path === path)
      return { stdout: path === drifted ? "stale" : (def?.content ?? "") }
    })
    const result = await syncBasesAsync(baseConfig)
    expect(result.synced).toBe(true)
    expect(result.written).toEqual([drifted])
    expect(result.created).toEqual([])
    expect(calls.filter((c) => has(c, "create")).length).toBe(1)
  })

  it("stops and reports not-synced on the first failed write, so the caller can retry", async () => {
    const calls = mockCli((args) =>
      has(args, "read") || has(args, "create") ? { exitCode: 1 } : {},
    )
    const result = await syncBasesAsync(baseConfig)
    expect(result.synced).toBe(false)
    expect(result.written).toEqual([])
    expect(calls.filter((c) => has(c, "create")).length).toBe(1)
  })
})

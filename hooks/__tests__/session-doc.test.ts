import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as obsidian from "../lib/obsidian.ts"
import {
  createSessionDoc,
  createSessionDocAsync,
  parseSessionJournalFields,
  relocateSessionDoc,
  type SessionJournalFields,
  upsertSessionDoc,
  upsertSessionDocAsync,
} from "../lib/session-doc.ts"
import * as spawn from "../lib/spawn.ts"
import type { SessionConfig } from "../lib/types.ts"

let tempDir: string
let spy: ReturnType<typeof spyOn>

const SESSION_PATH = "Claude/Sessions"

function defaultSession(overrides?: Partial<SessionConfig>): SessionConfig {
  return { enabled: true, path: SESSION_PATH, ...overrides }
}

/**
 * Mock runCommandSync to simulate the Obsidian CLI using a real temp filesystem.
 * Handles: vault info=path, read, create, move, delete, file (exists check).
 */
function mockObsidianCli(): ReturnType<typeof spyOn> {
  return mockObsidianCliSync()
}

/** Handle Obsidian CLI arguments using the same temp vault for sync and async tests. */
function handleObsidianCli(cmd: string[]): { stdout: string; exitCode: number } {
  const findArg = (prefix: string) =>
    cmd.find((a: string) => a.startsWith(prefix))?.slice(prefix.length)
  const command = cmd.find((a: string, i: number) => i > 0 && !a.startsWith("vault="))
  if (command === "vault") return { stdout: tempDir, exitCode: 0 }
  if (command === "read") {
    try {
      return { stdout: readFileSync(join(tempDir, findArg("path=") ?? ""), "utf8"), exitCode: 0 }
    } catch {
      return { stdout: "not found", exitCode: 1 }
    }
  }
  if (command === "create") {
    const pathArg = findArg("path=")
    if (pathArg) {
      const absPath = join(tempDir, pathArg.endsWith(".md") ? pathArg : `${pathArg}.md`)
      mkdirSync(join(absPath, ".."), { recursive: true })
      writeFileSync(absPath, (findArg("content=") ?? "").replace(/\\n/g, "\n"))
    }
    return { stdout: "", exitCode: 0 }
  }
  return { stdout: "", exitCode: 0 }
}

function mockObsidianCliSync(): ReturnType<typeof spyOn> {
  return spyOn(spawn, "runCommandSync").mockImplementation(((cmd: string[]) => {
    const ok = (stdout = "") => ({
      exitCode: 0,
      success: true,
      stdout,
      stderr: "",
    })
    const err = (msg = "not found") => ({
      exitCode: 1,
      success: false,
      stdout: msg,
      stderr: "",
    })

    const findArg = (prefix: string) =>
      cmd.find((a: string) => a.startsWith(prefix))?.slice(prefix.length)
    const command = cmd.find((a: string, i: number) => i > 0 && !a.startsWith("vault="))

    if (command === "vault") {
      const info = findArg("info=")
      if (info === "path") return ok(tempDir)
      return ok()
    }

    if (command === "read") {
      const pathArg = findArg("path=")
      if (!pathArg) return err()
      try {
        const content = readFileSync(join(tempDir, pathArg), "utf8")
        return ok(content)
      } catch {
        return err()
      }
    }

    if (command === "create") {
      const pathArg = findArg("path=")
      if (pathArg) {
        const absPath = join(tempDir, pathArg.endsWith(".md") ? pathArg : `${pathArg}.md`)
        mkdirSync(join(absPath, ".."), { recursive: true })
        const content = (findArg("content=") ?? "").replace(/\\n/g, "\n")
        writeFileSync(absPath, content)
      }
      return ok()
    }

    if (command === "move") {
      const pathArg = findArg("path=")
      const toArg = findArg("to=")
      if (pathArg && toArg) {
        const absFrom = join(tempDir, pathArg)
        const absTo = join(tempDir, toArg)
        mkdirSync(join(absTo, ".."), { recursive: true })
        try {
          renameSync(absFrom, absTo)
        } catch {
          /* ignore */
        }
      }
      return ok()
    }

    if (command === "delete") {
      const pathArg = findArg("path=")
      if (pathArg) {
        try {
          rmSync(join(tempDir, pathArg), { recursive: true })
        } catch {
          /* ignore */
        }
      }
      return ok()
    }

    if (command === "file") {
      const pathArg = findArg("path=")
      if (!pathArg) return err()
      try {
        statSync(join(tempDir, pathArg))
        return ok(`path\t${pathArg}`)
      } catch {
        return err()
      }
    }

    return ok()
  }) as typeof spawn.runCommandSync)
}

beforeEach(() => {
  tempDir = join(tmpdir(), `session-doc-test-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(tempDir, { recursive: true })
  spy = mockObsidianCli()
})

afterEach(() => {
  spy.mockRestore()
  rmSync(tempDir, { recursive: true, force: true })
})

describe("createSessionDoc", () => {
  it("creates a doc with 001 counter prefix in an empty project dir", () => {
    const result = createSessionDoc({
      sessionId: "aabb1122-0000-0000-0000-000000000000",
      session: defaultSession(),
      project: "my-app",
      started: "2026-04-05T10:00:00Z",
    })
    expect(result).toBe(`${SESSION_PATH}/my-app/001-aabb1122`)
  })

  it("increments counter based on existing entries", () => {
    // Pre-create directories that look like existing session docs
    const projectDir = join(tempDir, SESSION_PATH, "my-app")
    mkdirSync(join(projectDir, "001-deadbeef"), { recursive: true })
    mkdirSync(join(projectDir, "002-cafebabe"), { recursive: true })

    const result = createSessionDoc({
      sessionId: "ff001122-0000-0000-0000-000000000000",
      session: defaultSession(),
      project: "my-app",
      started: "2026-04-05T10:00:00Z",
    })
    expect(result).toBe(`${SESSION_PATH}/my-app/003-ff001122`)
  })

  it("uses 'no-project' when project is empty", () => {
    const result = createSessionDoc({
      sessionId: "aabb1122-0000-0000-0000-000000000000",
      session: defaultSession(),
      project: "",
      started: "2026-04-05T10:00:00Z",
    })
    expect(result).toBe(`${SESSION_PATH}/no-project/001-aabb1122`)
  })

  it("returns null if doc already exists at the resolved path", () => {
    // Pre-create a directory and .md file matching the session prefix
    const projectDir = join(tempDir, SESSION_PATH, "my-app")
    mkdirSync(join(projectDir, "001-aabb1122"), { recursive: true })
    writeFileSync(join(projectDir, "001-aabb1122.md"), "---\nsession_id: aabb1122\n---\n")

    const result = createSessionDoc({
      sessionId: "aabb1122-0000-0000-0000-000000000000",
      session: defaultSession(),
      project: "my-app",
      started: "2026-04-05T10:00:00Z",
    })
    // resolveSessionDocPath finds the existing 001-aabb1122 entry, readVaultNote finds the doc → null
    expect(result).toBeNull()
  })

  it("finds existing doc when only .md file exists (no directory)", () => {
    // Simulate production: only .md files exist, no matching directories
    const projectDir = join(tempDir, SESSION_PATH, "my-app")
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(projectDir, "001-aabb1122.md"), "---\nsession_id: aabb1122\n---\n")

    const result = createSessionDoc({
      sessionId: "aabb1122-0000-0000-0000-000000000000",
      session: defaultSession(),
      project: "my-app",
      started: "2026-04-05T10:00:00Z",
    })
    // resolveSessionDocPath strips .md, matches 001-aabb1122 → returns existing path → null
    expect(result).toBeNull()
  })
})

describe("upsertSessionDoc", () => {
  it("uses cached sessionDocPath when provided", () => {
    const cachedPath = `${SESSION_PATH}/my-app/005-aabb1122`
    const result = upsertSessionDoc({
      sessionId: "aabb1122-0000-0000-0000-000000000000",
      session: defaultSession(),
      project: "my-app",
      sessionDocPath: cachedPath,
    })
    expect(result).toBe(true)
  })

  it("resolves counter-prefixed path when no cached path and doc exists", () => {
    // First create a session doc with a counter
    const docPath = createSessionDoc({
      sessionId: "aabb1122-0000-0000-0000-000000000000",
      session: defaultSession(),
      project: "my-app",
      started: "2026-04-05T10:00:00Z",
    })
    expect(docPath).toBe(`${SESSION_PATH}/my-app/001-aabb1122`)

    // Upsert without cached path — should find the existing doc
    const result = upsertSessionDoc({
      sessionId: "aabb1122-0000-0000-0000-000000000000",
      session: defaultSession(),
      project: "my-app",
      // no sessionDocPath — forces fallback resolution
      mode: "plan",
    })
    expect(result).toBe(true)
  })

  it("creates counter-prefixed doc when no cached path and no existing doc", () => {
    // Pre-create some existing entries in the project dir
    const projectDir = join(tempDir, SESSION_PATH, "my-app")
    mkdirSync(join(projectDir, "001-deadbeef"), { recursive: true })

    const result = upsertSessionDoc({
      sessionId: "ff001122-0000-0000-0000-000000000000",
      session: defaultSession(),
      project: "my-app",
      // no sessionDocPath — forces fallback resolution
      events: [{ ts: "2026-04-05T10:00:00Z", type: "stop" }],
    })
    expect(result).toBe(true)

    // Verify the file was created with counter prefix 002

    expect(existsSync(join(projectDir, "002-ff001122.md"))).toBe(true)
  })

  it("never creates a counter-less doc path", () => {
    const result = upsertSessionDoc({
      sessionId: "aabb1122-0000-0000-0000-000000000000",
      session: defaultSession(),
      project: "test-proj",
    })
    expect(result).toBe(true)

    // The doc should be at 001-aabb1122.md, NOT aabb1122.md

    const projectDir = join(tempDir, SESSION_PATH, "test-proj")
    expect(existsSync(join(projectDir, "aabb1122.md"))).toBe(false)
    expect(existsSync(join(projectDir, "001-aabb1122.md"))).toBe(true)
  })
})

describe("upsertSessionDocAsync", () => {
  it("preserves links and events across cached-path upserts", async () => {
    const asyncSpy = spyOn(spawn, "runCommand").mockImplementation((cmd: string[]) => {
      const result = handleObsidianCli(cmd)
      const stream = (text: string) =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(text))
            controller.close()
          },
        })
      return {
        stdout: stream(result.stdout),
        stderr: stream(""),
        exited: Promise.resolve(result.exitCode),
        kill: () => {},
        pid: 1,
      }
    })
    const docPath = `${SESSION_PATH}/my-app/001-aabb1122`
    try {
      const first = await upsertSessionDocAsync({
        sessionId: "aabb1122-0000-0000-0000-000000000000",
        session: defaultSession(),
        project: "my-app",
        sessionDocPath: docPath,
        summaries: [{ path: "Plans/001/summary", title: "Summary" }],
        events: [{ ts: "2026-04-05T10:00:00Z", type: "stop" }],
      })
      const second = await upsertSessionDocAsync({
        sessionId: "aabb1122-0000-0000-0000-000000000000",
        session: defaultSession(),
        project: "my-app",
        sessionDocPath: `${docPath}.md`,
        toolsStats: [{ path: "Plans/001/tools-stats", title: "Tools" }],
      })
      expect(first).toBe(true)
      expect(second).toBe(true)
    } finally {
      asyncSpy.mockRestore()
    }

    const content = readFileSync(join(tempDir, `${docPath}.md`), "utf8")
    expect(content).toContain("[[Plans/001/summary|Summary]]")
    expect(content).toContain("[[Plans/001/tools-stats|Tools]]")
    expect(content).toContain("`stop` — Turn completed")
    expect(existsSync(join(tempDir, `${docPath}.md.md`))).toBe(false)
  })
})

describe("relocateSessionDoc", () => {
  it("moves doc from no-project to correct project folder", () => {
    // Create a session doc under no-project
    const oldPath = createSessionDoc({
      sessionId: "aabb1122-0000-0000-0000-000000000000",
      session: defaultSession(),
      project: "",
      started: "2026-04-05T10:00:00Z",
    })
    expect(oldPath).toBe(`${SESSION_PATH}/no-project/001-aabb1122`)
    if (!oldPath) throw new Error("expected oldPath")

    // Relocate to "my-app"
    const newPath = relocateSessionDoc({
      oldDocPath: oldPath,
      newProject: "my-app",
      session: defaultSession(),
    })
    expect(newPath).toBe(`${SESSION_PATH}/my-app/001-aabb1122`)

    // New doc exists, old doc deleted
    expect(existsSync(join(tempDir, `${SESSION_PATH}/my-app/001-aabb1122.md`))).toBe(true)
    expect(existsSync(join(tempDir, `${SESSION_PATH}/no-project/001-aabb1122.md`))).toBe(false)
  })

  it("updates project field in frontmatter", () => {
    const oldPath = createSessionDoc({
      sessionId: "aabb1122-0000-0000-0000-000000000000",
      session: defaultSession(),
      project: "",
      started: "2026-04-05T10:00:00Z",
    })
    if (!oldPath) throw new Error("expected oldPath")

    const newPath = relocateSessionDoc({
      oldDocPath: oldPath,
      newProject: "my-app",
      session: defaultSession(),
    })
    if (!newPath) throw new Error("expected newPath")

    const content = readFileSync(join(tempDir, `${newPath}.md`), "utf8")
    expect(content).toContain('project: "my-app"')
  })

  it("assigns correct counter when target folder has existing docs", () => {
    // Pre-create existing entries in target project folder
    const projectDir = join(tempDir, SESSION_PATH, "my-app")
    mkdirSync(join(projectDir, "001-deadbeef"), { recursive: true })
    mkdirSync(join(projectDir, "002-cafebabe"), { recursive: true })

    // Create a doc under no-project
    const oldPath = createSessionDoc({
      sessionId: "aabb1122-0000-0000-0000-000000000000",
      session: defaultSession(),
      project: "",
      started: "2026-04-05T10:00:00Z",
    })
    if (!oldPath) throw new Error("expected oldPath")

    const newPath = relocateSessionDoc({
      oldDocPath: oldPath,
      newProject: "my-app",
      session: defaultSession(),
    })
    expect(newPath).toBe(`${SESSION_PATH}/my-app/003-aabb1122`)
  })

  it("merges content when target doc already exists", () => {
    // Create a doc under no-project with a start event
    const oldPath = createSessionDoc({
      sessionId: "aabb1122-0000-0000-0000-000000000000",
      session: defaultSession(),
      project: "",
      started: "2026-04-05T10:00:00Z",
    })
    if (!oldPath) throw new Error("expected oldPath")

    // Simulate another hook already creating a doc at the target with different content
    const targetPath = `${SESSION_PATH}/my-app/001-aabb1122`
    const targetContent = [
      "---",
      'session_id: "aabb1122-0000-0000-0000-000000000000"',
      'project: "my-app"',
      'started: "2026-04-05T10:00:00Z"',
      "mode: normal",
      "summaries:",
      '  - "[[some/summary|Summary]]"',
      "---",
      "# Session Log",
      "",
      "## Events",
      "",
      "### 10:11 PM `stop` — Turn completed",
      "",
    ].join("\n")

    // Write the target file directly to simulate pre-existing doc
    mkdirSync(join(tempDir, SESSION_PATH, "my-app"), { recursive: true })
    writeFileSync(join(tempDir, `${targetPath}.md`), targetContent)

    const newPath = relocateSessionDoc({
      oldDocPath: oldPath,
      newProject: "my-app",
      session: defaultSession(),
    })
    expect(newPath).toBe(targetPath)

    // Verify merged content
    const merged = readFileSync(join(tempDir, `${targetPath}.md`), "utf8")
    expect(merged).toContain('project: "my-app"')
    expect(merged).toContain("summaries:")
    expect(merged).toContain("stop")
    expect(merged).toContain("start")

    // Old doc should be deleted
    expect(existsSync(join(tempDir, `${SESSION_PATH}/no-project/001-aabb1122.md`))).toBe(false)
  })

  it("returns null when old doc does not exist", () => {
    const result = relocateSessionDoc({
      oldDocPath: `${SESSION_PATH}/no-project/001-nonexistent`,
      newProject: "my-app",
      session: defaultSession(),
    })
    expect(result).toBeNull()
  })
})

describe("session journal fields", () => {
  const SID = "aabb1122-0000-0000-0000-000000000000"
  const fields: SessionJournalFields = {
    journal_entry: "Claude/Journal/2026/11/19-Thursday",
    journal_title: "Fix duplicate capture dirs",
    journal_summary: "Tightened the guard.",
    journal_tags: "capture-dirs",
    host: "host-a",
    first_prompt_at: "2026-11-19T09:14:00.000Z",
  }
  const docFile = (project: string) => join(tempDir, SESSION_PATH, project, "001-aabb1122.md")
  const readDoc = (project = "my-app") => readFileSync(docFile(project), "utf8")
  const base = { sessionId: SID, session: defaultSession(), project: "my-app" }

  it("upsert writes journal fields and parse reads them back", () => {
    upsertSessionDoc({ ...base, journal: fields })
    const doc = readDoc()
    expect(doc).toContain(
      [
        "mode: normal",
        'journal_entry: "[[Claude/Journal/2026/11/19-Thursday|19-Thursday]]"',
        'journal_title: "Fix duplicate capture dirs"',
        'journal_summary: "Tightened the guard."',
        'journal_tags: "capture-dirs"',
        'host: "host-a"',
        'first_prompt_at: "2026-11-19T09:14:00.000Z"',
      ].join("\n"),
    )
    expect(parseSessionJournalFields(doc)).toEqual(fields)
  })

  it("round-trips empty journal_tags", () => {
    upsertSessionDoc({ ...base, journal: { ...fields, journal_tags: "" } })
    expect(parseSessionJournalFields(readDoc())).toEqual({ ...fields, journal_tags: "" })
  })

  it("later upsert without journal keeps existing fields", () => {
    upsertSessionDoc({ ...base, journal: fields })
    upsertSessionDoc({ ...base, events: [{ ts: "2026-11-19T10:00:00Z", type: "stop" }] })
    upsertSessionDoc({ ...base, mode: "plan" })
    expect(parseSessionJournalFields(readDoc())).toEqual(fields)
  })

  it("relocate keeps journal fields", () => {
    upsertSessionDoc({ ...base, project: "", journal: fields })
    const newPath = relocateSessionDoc({
      oldDocPath: `${SESSION_PATH}/no-project/001-aabb1122`,
      newProject: "my-app",
      session: defaultSession(),
    })
    expect(newPath).toBe(`${SESSION_PATH}/my-app/001-aabb1122`)
    expect(parseSessionJournalFields(readDoc())).toEqual(fields)
  })

  it("parse returns null when journal_entry absent", () => {
    upsertSessionDoc(base)
    expect(parseSessionJournalFields(readDoc())).toBeNull()
  })

  it("quotes in summary are neutralised", () => {
    upsertSessionDoc({ ...base, journal: { ...fields, journal_summary: 'Fixed the "guard" bug' } })
    const doc = readDoc()
    expect(doc).toContain(`journal_summary: "Fixed the 'guard' bug"`)
    expect(parseSessionJournalFields(doc)?.journal_summary).toBe("Fixed the 'guard' bug")
  })

  it("escapes backslashes so values round-trip exactly", () => {
    const summary = String.raw`Moved C:\dev and fixed \d+ regex`
    upsertSessionDoc({ ...base, journal: { ...fields, journal_summary: summary } })
    const doc = readDoc()
    expect(doc).toContain(String.raw`journal_summary: "Moved C:\\dev and fixed \\d+ regex"`)
    expect(parseSessionJournalFields(doc)?.journal_summary).toBe(summary)
  })

  it("parses journal fields from a CRLF doc", () => {
    upsertSessionDoc({ ...base, journal: fields })
    const crlf = readDoc().replace(/\n/g, "\r\n")
    expect(parseSessionJournalFields(crlf)).toEqual(fields)
  })

  it("upsert of a CRLF doc keeps its journal fields", () => {
    upsertSessionDoc({ ...base, journal: fields })
    writeFileSync(docFile("my-app"), readDoc().replace(/\n/g, "\r\n"))
    upsertSessionDoc({ ...base, events: [{ ts: "2026-11-19T10:00:00Z", type: "stop" }] })
    expect(parseSessionJournalFields(readDoc())).toEqual(fields)
  })

  it("reads plain-scalar values written back by Obsidian (property:set / UI edit)", () => {
    const doc = [
      "---",
      "type: session",
      'journal_entry: "[[Claude/Journal/2026/11/19-Thursday|19-Thursday]]"',
      "journal_title: Fix duplicate capture dirs",
      "journal_summary: Moved C:\\dev and fixed it.",
      "journal_tags: capture-dirs",
      "host: 'host-a'",
      "first_prompt_at: 2026-11-19T09:14:00.000Z",
      "---",
    ].join("\n")
    expect(parseSessionJournalFields(doc)).toEqual({
      ...fields,
      // Plain scalars carry no escapes: backslashes are kept as-is
      journal_summary: "Moved C:\\dev and fixed it.",
    })
  })

  it("keeps plain-scalar journal fields across a later upsert", () => {
    upsertSessionDoc({ ...base, journal: fields })
    const unquoted = readDoc()
      .replace('journal_title: "Fix duplicate capture dirs"', "journal_title: Edited title")
      .replace('host: "host-a"', "host: host-a")
    writeFileSync(docFile("my-app"), unquoted)
    upsertSessionDoc({ ...base, events: [{ ts: "2026-11-19T10:00:00Z", type: "stop" }] })
    expect(parseSessionJournalFields(readDoc())).toEqual({
      ...fields,
      journal_title: "Edited title",
    })
  })

  it("parses a partial doc with only journal_entry", () => {
    const doc = [
      "---",
      "type: session",
      'journal_entry: "[[Claude/Journal/2026/11/19-Thursday|19-Thursday]]"',
      "---",
    ].join("\n")
    expect(parseSessionJournalFields(doc)).toEqual({
      journal_entry: "Claude/Journal/2026/11/19-Thursday",
      journal_title: "",
      journal_summary: "",
      journal_tags: "",
      host: "",
      first_prompt_at: "",
    })
  })
})

describe("session doc harness provenance", () => {
  const OC_OPTS = {
    sessionId: "ses_abc",
    session: defaultSession(),
    project: "my-app",
    started: "2026-12-16T21:14:17.000Z",
    model: "openrouter/anthropic/claude-opus-4-6",
    harness: "opencode" as const,
    ocVersion: "2.5.1",
  }
  const DOC_PATH = `${SESSION_PATH}/my-app/001-ses_abc`

  /** Spy the async obsidian exports; `store` holds the note the fake vault serves and receives creates. */
  function spyAsyncVault(store: { existing: string | null; created: string[] }) {
    const spies = [
      spyOn(obsidian, "getVaultPathAsync").mockResolvedValue(null),
      spyOn(obsidian, "readVaultNoteAsync").mockImplementation(async () => store.existing),
      spyOn(obsidian, "createVaultNoteAsync").mockImplementation(async (_p, content) => {
        store.created.push(content)
        store.existing = content
        return { success: true, exitCode: 0, stdout: "", stderr: "" }
      }),
    ]
    return () => {
      for (const s of spies) s.mockRestore()
    }
  }

  it("creates an OpenCode session doc with harness, oc_version and a start event", async () => {
    const store = { existing: null as string | null, created: [] as string[] }
    const restore = spyAsyncVault(store)
    try {
      const result = await createSessionDocAsync(OC_OPTS)
      expect(result).toBe(DOC_PATH)
    } finally {
      restore()
    }
    const content = store.created[0]
    expect(content).toContain('harness: opencode\noc_version: "2.5.1"')
    expect(content).not.toContain("cc_version")
    expect(content).toContain('started: "2026-12-16T21:14:17.000Z"')
    expect(content).toContain("`start` —")
  })

  it("returns the existing path without writing when the doc already exists", async () => {
    const store = {
      existing: "---\nsession_id: ses_abc\n---\n" as string | null,
      created: [] as string[],
    }
    const restore = spyAsyncVault(store)
    try {
      expect(await createSessionDocAsync(OC_OPTS)).toBe(DOC_PATH)
    } finally {
      restore()
    }
    expect(store.created).toHaveLength(0)
  })

  it("keeps oc_version and harness through an async upsert", async () => {
    const store = { existing: null as string | null, created: [] as string[] }
    const restore = spyAsyncVault(store)
    try {
      await createSessionDocAsync(OC_OPTS)
      const ok = await upsertSessionDocAsync({
        sessionId: "ses_abc",
        session: defaultSession(),
        project: "my-app",
        sessionDocPath: DOC_PATH,
        events: [{ ts: "2026-12-16T21:15:00.000Z", type: "stop" }],
      })
      expect(ok).toBe(true)
    } finally {
      restore()
    }
    const content = store.created[1]
    expect(content).toContain("harness: opencode")
    expect(content).toContain('oc_version: "2.5.1"')
    expect(content).not.toContain("cc_version")
  })

  it("leaves Claude session docs byte-identical", () => {
    createSessionDoc({
      sessionId: "aabb1122-0000-0000-0000-000000000000",
      session: defaultSession(),
      project: "my-app",
      started: "2026-04-05T10:00:00Z",
      ccVersion: "2.1.0",
    })
    const content = readFileSync(join(tempDir, `${SESSION_PATH}/my-app/001-aabb1122.md`), "utf8")
    expect(content).not.toContain("harness:")
    expect(content).toContain('cc_version: "2.1.0"')
  })

  it("carries harness and oc_version through relocation", () => {
    const oldPath = `${SESSION_PATH}/no-project/001-ses_abc`
    const oldFile = join(tempDir, `${oldPath}.md`)
    mkdirSync(join(oldFile, ".."), { recursive: true })
    writeFileSync(
      oldFile,
      '---\ntype: session\nsession_id: "ses_abc"\nstarted: "2026-12-16T21:14:17.000Z"\nharness: opencode\noc_version: "2.5.1"\nmode: normal\n---\n# Session Log\n\n## Events\n\n',
    )
    const newPath = relocateSessionDoc({
      oldDocPath: oldPath,
      newProject: "my-app",
      session: defaultSession(),
    })
    expect(newPath).not.toBeNull()
    const content = readFileSync(join(tempDir, `${newPath}.md`), "utf8")
    expect(content).toContain('harness: opencode\noc_version: "2.5.1"')
    expect(content).not.toContain("cc_version")
  })
})

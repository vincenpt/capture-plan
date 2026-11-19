import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { collectSessionEntriesForDay, rewriteJournal } from "../rewrite-journal.ts"
import { type Config, getJournalPathForDate } from "../shared.ts"

// ---- Test vault + Obsidian CLI mock ----

let vault: string
let spy: ReturnType<typeof spyOn>
/** Every CLI invocation, minus the leading `obsidian` / `vault=` args. */
let calls: string[][]

const DAY = "2026-11-19"
const WIN = "Claude/Win/Sessions"
const WSL = "Claude/WSL/Sessions"
const PLAN_DAY_DIR = "Claude/Plans/2026/11-November/19-Thursday"

function makeConfig(session?: Partial<Config["session"]>): Config {
  return {
    vault: "TestVault",
    plan: { path: "Claude/Plans", date_scheme: "calendar" },
    journal: { path: "Claude/Journal", date_scheme: "calendar" },
    skills: { path: "Claude/Skills", date_scheme: "calendar" },
    session: { enabled: true, journal: true, path: WIN, scan_paths: [WSL], ...session },
    bases: { enabled: false, path: "Claude/Bases" },
  }
}

const J = getJournalPathForDate(makeConfig(), new Date(`${DAY}T12:00:00`))
const J_PREV = getJournalPathForDate(makeConfig(), new Date("2026-11-18T12:00:00"))

/**
 * Mock Bun.spawnSync as the Obsidian CLI over the temp vault (same approach as
 * session-doc.test.ts `mockObsidianCli`), plus `append` (fails when the file is
 * missing, unescapes wikilink pipes like the real CLI) and `property:*`
 * (recorded; reads report "no such property").
 */
function mockObsidianCli(): ReturnType<typeof spyOn> {
  return spyOn(Bun, "spawnSync").mockImplementation(((cmd: string[]) => {
    const ok = (stdout = "") => ({
      exitCode: 0,
      success: true,
      stdout: Buffer.from(stdout),
      stderr: Buffer.from(""),
    })
    const err = (msg = "Error: not found") => ({
      exitCode: 1,
      success: false,
      stdout: Buffer.from(msg),
      stderr: Buffer.from(""),
    })
    const args = cmd.filter((a) => a !== "obsidian" && !a.startsWith("vault="))
    calls.push(args)
    const findArg = (prefix: string) => args.find((a) => a.startsWith(prefix))?.slice(prefix.length)
    const command = args[0]
    const abs = (p: string) => join(vault, p)

    if (command === "read") {
      const p = findArg("path=")
      if (!p || !existsSync(abs(p))) return err()
      return ok(readFileSync(abs(p), "utf8"))
    }
    if (command === "create") {
      const p = findArg("path=")
      if (p) {
        mkdirSync(join(abs(p), ".."), { recursive: true })
        writeFileSync(abs(p), findArg("content=") ?? "")
      }
      return ok()
    }
    if (command === "append") {
      const p = findArg("path=")
      if (!p || !existsSync(abs(p))) return err()
      appendFileSync(abs(p), (findArg("content=") ?? "").replace(/\\\|/g, "|"))
      return ok()
    }
    if (command === "move") {
      const from = findArg("path=")
      const to = findArg("to=")
      if (from && to) {
        mkdirSync(join(abs(to), ".."), { recursive: true })
        renameSync(abs(from), abs(to))
      }
      return ok()
    }
    if (command === "delete") {
      const p = findArg("path=")
      if (p) rmSync(abs(p), { force: true })
      return ok()
    }
    if (command === "property:read") return err()
    return ok()
  }) as typeof Bun.spawnSync)
}

beforeEach(() => {
  vault = join(tmpdir(), `rj-sessions-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  mkdirSync(vault, { recursive: true })
  calls = []
  spy = mockObsidianCli()
})

afterEach(() => {
  spy.mockRestore()
  rmSync(vault, { recursive: true, force: true })
})

// ---- Fixtures ----

interface DocFixture {
  root: string
  project: string
  file: string
  sessionId: string
  journalEntry?: string
  title?: string
  summary?: string
  tags?: string
  host?: string
  firstPromptAt?: string
  model?: string
  contextWindow?: number
}

/** Write a session doc in the shape `formatSessionFmLines` produces. */
function writeSessionDoc(d: DocFixture): void {
  const fm = [
    "type: session",
    `session_id: "${d.sessionId}"`,
    `project: "${d.project}"`,
    `started: "${DAY}T09:00:00"`,
    `date: ${DAY}`,
  ]
  if (d.model) fm.push(`model: "${d.model}"`)
  if (d.contextWindow) fm.push(`context_window: ${d.contextWindow}`)
  fm.push("mode: normal")
  if (d.journalEntry) {
    const alias = d.journalEntry.split("/").pop()
    fm.push(
      `journal_entry: "[[${d.journalEntry}|${alias}]]"`,
      `journal_title: "${d.title ?? "Untitled"}"`,
      `journal_summary: "${d.summary ?? "Summary."}"`,
      `journal_tags: "${d.tags ?? ""}"`,
      `host: "${d.host ?? "host"}"`,
      `first_prompt_at: "${d.firstPromptAt ?? `${DAY}T09:00:00`}"`,
    )
  }
  const dir = join(vault, d.root, d.project)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, d.file), `---\n${fm.join("\n")}\n---\n# Session Log\n\n## Events\n\n`)
}

const SID_A = "aaaaaaaa-1111-4111-8111-111111111111"
const SID_B = "bbbbbbbb-2222-4222-8222-222222222222"

/** Session A (WSL root, 9:14:30) and session B (Win root, 10:05). */
function writeTwoSessions(): void {
  writeSessionDoc({
    root: WSL,
    project: "capture-plan",
    file: "001-aaaaaaaa.md",
    sessionId: SID_A,
    journalEntry: J,
    title: "Fix duplicate dirs",
    summary: "Tightened the capture-done guard.",
    tags: "capture-dirs",
    host: "wsl-box",
    firstPromptAt: `${DAY}T09:14:30`,
    model: "claude-opus-4-6",
    contextWindow: 1000000,
  })
  writeSessionDoc({
    root: WIN,
    project: "other-proj",
    file: "004-bbbbbbbb.md",
    sessionId: SID_B,
    journalEntry: J,
    title: "Tidy README",
    summary: "Reworded the install section.",
    tags: "docs,readme",
    host: "win-box",
    firstPromptAt: `${DAY}T10:05:00`,
    model: "claude-sonnet-4-6",
  })
}

interface PlanFixture {
  dir: string
  title: string
  datetime?: string
  sessionLink?: string
  project?: string
  summaryDatetime?: string
}

/** Write `<plan day dir>/<dir>/plan.md` (+ optional summary.md) like capture-plan does. */
function writePlan(p: PlanFixture): void {
  const dir = join(vault, PLAN_DAY_DIR, p.dir)
  mkdirSync(dir, { recursive: true })
  const fm = [
    p.datetime ? `created: "[[${J}|${p.datetime}]]"` : `created: "[[${J}]]"`,
    `project: ${p.project ?? "capture-plan"}`,
    "tags:",
    "  - plan-tag",
  ]
  if (p.sessionLink) fm.push(`session: "${p.sessionLink}"`)
  fm.push("model: claude-opus-4-6(1M)", "source: plan-mode")
  writeFileSync(
    join(dir, "plan.md"),
    `---\n${fm.join("\n")}\n---\n# ${p.title}\n\nPlan body for ${p.title}.\n`,
  )
  if (p.summaryDatetime) {
    writeFileSync(
      join(dir, "summary.md"),
      `---\ncreated: "[[${J}|${p.summaryDatetime}]]"\nmodel: claude-opus-4-6(1M)\n---\n# Done\n\n## Summary\n\nShipped ${p.title}.\n`,
    )
  }
}

function readJournal(): string {
  return readFileSync(join(vault, `${J}.md`), "utf8")
}

function propertySets(): string[][] {
  return calls.filter((c) => c[0] === "property:set")
}

// ---- collectSessionEntriesForDay ----

describe("collectSessionEntriesForDay", () => {
  it("collects entries from all scan roots, sorted by first prompt", () => {
    writeTwoSessions()
    const entries = collectSessionEntriesForDay(vault, makeConfig(), J)
    expect(entries.map((e) => e.shortId)).toEqual(["aaaaaaaa", "bbbbbbbb"])
    expect(entries[0]).toEqual({
      sessionDocPath: `${WSL}/capture-plan/001-aaaaaaaa`,
      shortId: "aaaaaaaa",
      project: "capture-plan",
      modelLabel: "claude-opus-4-6(1M)",
      journal_entry: J,
      journal_title: "Fix duplicate dirs",
      journal_summary: "Tightened the capture-done guard.",
      journal_tags: "capture-dirs",
      host: "wsl-box",
      first_prompt_at: `${DAY}T09:14:30`,
    })
    expect(entries[1].sessionDocPath).toBe(`${WIN}/other-proj/004-bbbbbbbb`)
    expect(entries[1].modelLabel).toBe("claude-sonnet-4-6")
  })

  it("missing root and duplicate root are harmless", () => {
    writeTwoSessions()
    // The same session doc synced into a second root must not produce a second entry.
    writeSessionDoc({
      root: "Claude/Mac/Sessions",
      project: "capture-plan",
      file: "007-aaaaaaaa.md",
      sessionId: SID_A,
      journalEntry: J,
      title: "Fix duplicate dirs",
      firstPromptAt: `${DAY}T09:14:30`,
    })
    // A stray doc directly under the vault root: an empty scan path must never reach it.
    writeSessionDoc({
      root: "",
      project: "stray",
      file: "001-cccccccc.md",
      sessionId: "cccccccc-3333-4333-8333-333333333333",
      journalEntry: J,
      firstPromptAt: `${DAY}T08:00:00`,
    })
    const cfg = makeConfig({
      scan_paths: [
        "Claude/Missing/Sessions", // not present on this host
        `${WIN}/`, // this host's path again, trailing slash
        WIN.replace(/\//g, "\\"), // this host's path again, Windows separators
        WSL,
        "Claude/Mac/Sessions",
        "", // empty entry
      ],
    })
    const entries = collectSessionEntriesForDay(vault, cfg, J)
    expect(entries.map((e) => e.shortId)).toEqual(["aaaaaaaa", "bbbbbbbb"])
  })

  it("reads CRLF session docs", () => {
    writeTwoSessions()
    const file = join(vault, WSL, "capture-plan", "001-aaaaaaaa.md")
    writeFileSync(file, readFileSync(file, "utf8").replace(/\n/g, "\r\n"))
    const entries = collectSessionEntriesForDay(vault, makeConfig(), J)
    expect(entries.map((e) => e.shortId)).toEqual(["aaaaaaaa", "bbbbbbbb"])
    expect(entries[0]).toMatchObject({
      project: "capture-plan",
      modelLabel: "claude-opus-4-6(1M)",
      journal_title: "Fix duplicate dirs",
      host: "wsl-box",
      first_prompt_at: `${DAY}T09:14:30`,
    })
  })

  it("ignores docs whose journal_entry points at another day", () => {
    writeTwoSessions()
    writeSessionDoc({
      root: WIN,
      project: "capture-plan",
      file: "002-dddddddd.md",
      sessionId: "dddddddd-4444-4444-8444-444444444444",
      journalEntry: J_PREV,
      firstPromptAt: `${DAY}T09:00:00`,
    })
    // No journal fields at all (feature was off for this session).
    writeSessionDoc({
      root: WIN,
      project: "capture-plan",
      file: "003-eeeeeeee.md",
      sessionId: "eeeeeeee-5555-4555-8555-555555555555",
    })
    // Non-markdown files and nested folders are not session docs.
    writeFileSync(join(vault, WIN, "capture-plan", "notes.txt"), "journal_entry")
    mkdirSync(join(vault, WIN, "capture-plan", "001-subdir.md"), { recursive: true })
    // Matching with or without the .md extension on the day's journal path.
    expect(
      collectSessionEntriesForDay(vault, makeConfig(), `${J}.md`).map((e) => e.shortId),
    ).toEqual(["aaaaaaaa", "bbbbbbbb"])
    expect(collectSessionEntriesForDay(vault, makeConfig(), J_PREV).map((e) => e.shortId)).toEqual([
      "dddddddd",
    ])
  })
})

// ---- rewriteJournal with the session timeline ----

describe("rewriteJournal session timeline", () => {
  it("rewrite emits session callouts and nests the matching plan inside", async () => {
    writeTwoSessions()
    // Plan captured within the first prompt's minute (09:14 < 09:14:30): it must still
    // land inside session A's callout, never before it.
    writePlan({
      dir: "001-fix-dirs",
      title: "Fix duplicate dirs plan",
      datetime: `${DAY}T09:14`,
      sessionLink: `[[${WSL}/capture-plan/001-aaaaaaaa|aaaaaaaa]]`,
      summaryDatetime: `${DAY}T09:40`,
    })
    const res = await rewriteJournal(DAY, vault, makeConfig(), {
      dryRun: false,
      skipSummarize: true,
    })
    expect(res.errors).toEqual([])
    const j = readJournal()
    const planLink = `[[${PLAN_DAY_DIR}/001-fix-dirs/plan|plan]]`
    expect(j.indexOf("%%session:aaaaaaaa%%")).toBeGreaterThan(-1)
    expect(j.indexOf("%%session:aaaaaaaa%%")).toBeLessThan(j.indexOf(planLink))
    expect(j.indexOf(planLink)).toBeLessThan(j.indexOf("%%session:bbbbbbbb%%"))
    expect(j.match(/\[!/g)?.length).toBe(2) // two sessions, plan merged
    expect(j).toBe(
      [
        " ",
        "",
        "> [!session]+ 9:14 AM · Fix duplicate dirs",
        "> `capture-plan` · `wsl-box` · `claude-opus-4-6(1M)` %%session:aaaaaaaa%%",
        `> [[${WSL}/capture-plan/001-aaaaaaaa|session]]`,
        "> Tightened the capture-done guard.",
        "> #capture-dirs",
        `> - **9:14 AM** ${planLink} \`claude-opus-4-6(1M)\``,
        ">   Fix duplicate dirs plan Plan body for Fix duplicate dirs plan.",
        ">   #plan-tag",
        `> - **9:40 AM** [[${PLAN_DAY_DIR}/001-fix-dirs/summary|done]] \`claude-opus-4-6(1M)\``,
        ">   Shipped Fix duplicate dirs plan.",
        ">   #plan-tag",
        "",
        "> [!session]+ 10:05 AM · Tidy README",
        "> `other-proj` · `win-box` · `claude-sonnet-4-6` %%session:bbbbbbbb%%",
        `> [[${WIN}/other-proj/004-bbbbbbbb|session]]`,
        "> Reworded the install section.",
        "> #docs #readme",
      ].join("\n"),
    )
    expect(res).toEqual({
      backedUp: false,
      plansProcessed: 1,
      calloutsCreated: 2,
      revisionsWritten: 2,
      sessionsWritten: 2,
      errors: [],
    })
  })

  it("interleaves unmatched plans by time as legacy [!plan] callouts", async () => {
    writeTwoSessions()
    // 001: before any session. 002: between sessions, links a session that is not on
    // this day (no marker). 003: no datetime ⇒ stays right after 002.
    writePlan({ dir: "001-early", title: "Early plan", datetime: `${DAY}T08:30` })
    writePlan({
      dir: "002-mid",
      title: "Mid plan",
      datetime: `${DAY}T09:50`,
      sessionLink: `[[${WIN}/capture-plan/009-ffffffff|ffffffff]]`,
    })
    writePlan({ dir: "003-undated", title: "Undated plan" })
    const res = await rewriteJournal(DAY, vault, makeConfig(), {
      dryRun: false,
      skipSummarize: true,
    })
    expect(res.errors).toEqual([])
    const j = readJournal()
    const headers = j.split("\n").filter((l) => l.startsWith("> [!"))
    expect(headers).toEqual([
      "> [!plan]+ Early plan",
      "> [!session]+ 9:14 AM · Fix duplicate dirs",
      "> [!plan]+ Mid plan",
      "> [!plan]+ Undated plan",
      "> [!session]+ 10:05 AM · Tidy README",
    ])
    // Legacy plan callouts carry no session marker.
    expect(j.match(/%%session:/g)?.length).toBe(2)
    expect(j).toContain("> [!plan]+ Mid plan\n> `capture-plan` · `plan-mode`\n>\n")
  })

  it("sets the sessions counter once and merges session projects and tags", async () => {
    writeTwoSessions()
    writePlan({
      dir: "001-fix-dirs",
      title: "Fix duplicate dirs plan",
      datetime: `${DAY}T09:20`,
      sessionLink: `[[${WSL}/capture-plan/001-aaaaaaaa|aaaaaaaa]]`,
    })
    await rewriteJournal(DAY, vault, makeConfig(), { dryRun: false, skipSummarize: true })
    const sets = propertySets()
    expect(sets.filter((c) => c[1] === "name=sessions")).toEqual([
      ["property:set", "name=sessions", "value=2", "type=number", `path=${J}.md`],
    ])
    // Plans counter is still driven by plan notes only (one plan ⇒ one increment).
    expect(sets.filter((c) => c[1] === "name=plans")).toHaveLength(1)
    expect(sets).toContainEqual([
      "property:set",
      "name=projects",
      "value=other-proj",
      "type=list",
      `path=${J}.md`,
    ])
    expect(sets).toContainEqual([
      "property:set",
      "name=tags",
      "value=docs,readme",
      "type=list",
      `path=${J}.md`,
    ])
  })

  it("session-only day is rewritten instead of erroring", async () => {
    writeTwoSessions()
    // Existing journal is backed up first.
    mkdirSync(join(vault, J, ".."), { recursive: true })
    writeFileSync(join(vault, `${J}.md`), "old journal")
    const res = await rewriteJournal(DAY, vault, makeConfig(), {
      dryRun: false,
      skipSummarize: true,
    })
    expect(res).toEqual({
      backedUp: true,
      plansProcessed: 0,
      calloutsCreated: 2,
      revisionsWritten: 0,
      sessionsWritten: 2,
      errors: [],
    })
    expect(readFileSync(join(vault, `${J}.bak.md`), "utf8")).toBe("old journal")
    const j = readJournal()
    expect(j.match(/> \[!session\]\+ /g)?.length).toBe(2)
    expect(j).not.toContain("old journal")
    expect(propertySets()).toContainEqual([
      "property:set",
      "name=type",
      "value=journal",
      "type=text",
      `path=${J}.md`,
    ])
  })

  it("dry run with sessions writes nothing", async () => {
    writeTwoSessions()
    const res = await rewriteJournal(DAY, vault, makeConfig(), {
      dryRun: true,
      skipSummarize: true,
    })
    expect(res.sessionsWritten).toBe(2)
    expect(res.errors).toEqual([])
    expect(existsSync(join(vault, `${J}.md`))).toBe(false)
    expect(calls).toEqual([])
  })

  it("day with neither plans nor sessions still reports the legacy error", async () => {
    const res = await rewriteJournal(DAY, vault, makeConfig(), {
      dryRun: false,
      skipSummarize: true,
    })
    expect(res.errors).toEqual(["No plan directories found in 2026/11-November/19-Thursday"])
    expect(res.sessionsWritten).toBeUndefined()
  })

  it("late entry from an earlier prompt day shows the date in its header", async () => {
    writeSessionDoc({
      root: WIN,
      project: "capture-plan",
      file: "010-abcdef12.md",
      sessionId: "abcdef12-6666-4666-8666-666666666666",
      journalEntry: J,
      title: "Resumed work",
      firstPromptAt: "2026-11-17T16:45:00",
    })
    await rewriteJournal(DAY, vault, makeConfig(), { dryRun: false, skipSummarize: true })
    expect(readJournal()).toContain("> [!session]+ 2026-11-17 4:45 PM · Resumed work\n")
  })
})

// ---- Feature off: byte-for-byte legacy output ----

describe("rewriteJournal with session journal off", () => {
  /** Golden journal produced by the pre-feature rewrite-journal.ts for the fixture below. */
  const LEGACY_JOURNAL = [
    " ",
    "",
    "> [!plan]+ Fix duplicate dirs plan",
    "> `capture-plan` · `plan-mode`",
    ">",
    `> - **9:20 AM** [[${PLAN_DAY_DIR}/001-fix-dirs/plan|plan]] \`claude-opus-4-6(1M)\``,
    ">   Fix duplicate dirs plan Plan body for Fix duplicate dirs plan.",
    ">   #plan-tag",
    `> - **9:40 AM** [[${PLAN_DAY_DIR}/001-fix-dirs/summary|done]] \`claude-opus-4-6(1M)\``,
    ">   Shipped Fix duplicate dirs plan.",
    ">   #plan-tag",
    "",
    "> [!plan]+ Mid plan",
    "> `capture-plan` · `plan-mode`",
    ">",
    `> - **9:50 AM** [[${PLAN_DAY_DIR}/002-mid/plan|plan]] \`claude-opus-4-6(1M)\``,
    ">   Mid plan Plan body for Mid plan.",
    ">   #plan-tag",
  ].join("\n")

  const P = `path=${J}.md`
  const setProp = (name: string, value: string, type: string) => [
    "property:set",
    `name=${name}`,
    `value=${value}`,
    `type=${type}`,
    P,
  ]
  /** Golden CLI call sequence produced by the pre-feature rewrite-journal.ts. */
  const LEGACY_CALLS = [
    ["append", P, "content=…"],
    ["create", P, "content=…"],
    ["append", P, "content=…"],
    ["create", P, "content=…", "overwrite", "silent"],
    ["append", P, "content=…"],
    setProp("type", "journal", "text"),
    setProp("date", DAY, "date"),
    setProp("day", "Thursday", "text"),
    ["property:read", "name=plans", P],
    setProp("plans", "1", "number"),
    ["property:read", "name=projects", P],
    setProp("projects", "capture-plan", "list"),
    ["property:read", "name=tags", P],
    setProp("tags", "plan-tag", "list"),
    setProp("type", "journal", "text"),
    setProp("date", DAY, "date"),
    setProp("day", "Thursday", "text"),
    ["property:read", "name=plans", P],
    setProp("plans", "1", "number"),
    ["property:read", "name=projects", P],
    setProp("projects", "capture-plan", "list"),
    ["property:read", "name=tags", P],
  ]

  function writeLegacyFixture(): void {
    writeTwoSessions() // session docs with journal fields exist but must be ignored
    writePlan({
      dir: "001-fix-dirs",
      title: "Fix duplicate dirs plan",
      datetime: `${DAY}T09:20`,
      sessionLink: `[[${WSL}/capture-plan/001-aaaaaaaa|aaaaaaaa]]`,
      summaryDatetime: `${DAY}T09:40`,
    })
    writePlan({ dir: "002-mid", title: "Mid plan", datetime: `${DAY}T09:50` })
  }

  for (const [label, session] of [
    ["journal = false", { journal: false }],
    ["enabled = false", { enabled: false }],
  ] as const) {
    it(`feature off (${label}): rewrite output unchanged`, async () => {
      writeLegacyFixture()
      const res = await rewriteJournal(DAY, vault, makeConfig(session), {
        dryRun: false,
        skipSummarize: true,
      })
      expect(readJournal()).toBe(LEGACY_JOURNAL)
      expect(res).toEqual({
        backedUp: false,
        plansProcessed: 2,
        calloutsCreated: 2,
        revisionsWritten: 3,
        errors: [],
      })
      // Exact CLI call sequence of the pre-feature code (content args masked; the
      // resulting journal text is asserted above).
      const masked = calls.map((c) => c.map((a) => (a.startsWith("content=") ? "content=…" : a)))
      expect(masked).toEqual(LEGACY_CALLS)
    })
  }

  it("feature off: session-only day keeps the legacy error", async () => {
    writeTwoSessions()
    const res = await rewriteJournal(DAY, vault, makeConfig({ journal: false }), {
      dryRun: false,
      skipSummarize: true,
    })
    expect(res).toEqual({
      backedUp: false,
      plansProcessed: 0,
      calloutsCreated: 0,
      revisionsWritten: 0,
      errors: ["No plan directories found in 2026/11-November/19-Thursday"],
    })
    expect(calls).toEqual([])
  })
})

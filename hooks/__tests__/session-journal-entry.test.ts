// session-journal-entry.test.ts — Stop-hook orchestrator for the per-session journal timeline entry
//
// Runs writeSessionJournalEntry against a fake vault: Bun.spawnSync is mocked to emulate the
// Obsidian CLI (read/create/append/property:read/property:set) over a temp directory, and
// CAPTURE_PLAN_MOCK_SUMMARIZE=1 stands in for Haiku.

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import * as cfg from "../lib/config.ts"
import { contextHintPath, readContextHintFull } from "../lib/config.ts"
import { appendOrCreateCallout, getJournalPathForDate } from "../lib/obsidian.ts"
import { parseSessionJournalFields } from "../lib/session-doc.ts"
import {
  type WriteSessionJournalEntryOpts,
  writeSessionJournalEntry,
} from "../lib/session-journal-entry.ts"
import { formatJournalRevision } from "../lib/text.ts"
import type { Config, SessionConfig } from "../lib/types.ts"

type SpawnSyncResult = ReturnType<typeof Bun.spawnSync>

/** Type-safe Bun.spawnSync result (same shape as the helper in shared.external.test.ts). */
function spawnSyncResult(overrides: {
  stdout?: string
  stderr?: string
  exitCode?: number
  success?: boolean
}): SpawnSyncResult {
  return {
    stdout: Buffer.from(overrides.stdout ?? ""),
    stderr: Buffer.from(overrides.stderr ?? ""),
    exitCode: overrides.exitCode ?? 0,
    success: overrides.success ?? true,
  } as SpawnSyncResult
}

// Thursday 19 Nov 2026, 10:00 local; first prompt at 9:14 local the same day.
const NOW = new Date(2026, 10, 19, 10, 0)
const PROMPT_AT = new Date(2026, 10, 19, 9, 14)
const JOURNAL = "Journal/2026/11-November/19-Thursday"
const PROMPT = "Fix duplicate capture dirs"
const REPLY = "Tightened the guard in capture-done."
const MODEL = "claude-opus-4-6"

let tempDir: string
let vaultDir: string
let spawnSpy: ReturnType<typeof spyOn>
let calls: string[][]
let props: Map<string, Map<string, string>>
/** When true, every fake `append` fails with an `Error:` stdout (both tries in appendToJournal). */
let failAppend = false
/** Vault path (no .md) whose next fake `create` fails once with an `Error:` stdout. */
let failCreateOnce: string | undefined
const usedSessionIds: string[] = []
let sessionCounter = 0

/** Unique session id per test; the first 8 chars become the short id / marker. */
function newSessionId(): string {
  sessionCounter++
  const id = `${(0xa0000000 + sessionCounter).toString(16)}-0000-4000-8000-${process.pid}`
  usedSessionIds.push(id)
  return id
}

/** Emulate the Obsidian CLI over `vaultDir`. Records every call. */
function installFakeVault(): void {
  calls = []
  props = new Map()
  spawnSpy = spyOn(Bun, "spawnSync").mockImplementation(((cmd: string[]) => {
    calls.push([...cmd])
    const arg = (prefix: string) =>
      cmd.find((a) => a.startsWith(prefix))?.slice(prefix.length) ?? undefined
    const command = cmd.find((a) => a !== "obsidian" && !a.startsWith("vault="))
    const fileOf = (p: string) => join(vaultDir, p.endsWith(".md") ? p : `${p}.md`)
    const notFound = (p: string) => spawnSyncResult({ stdout: `Error: File "${p}" not found.` })

    if (command === "vault") return spawnSyncResult({ stdout: vaultDir })
    if (command === "read") {
      const p = arg("path=") ?? ""
      if (!existsSync(fileOf(p))) return notFound(p)
      return spawnSyncResult({ stdout: readFileSync(fileOf(p), "utf8") })
    }
    if (command === "create") {
      const p = arg("path=") ?? ""
      if (failCreateOnce !== undefined && p.replace(/\.md$/, "") === failCreateOnce) {
        failCreateOnce = undefined
        return spawnSyncResult({ stdout: "Error: create failed" })
      }
      mkdirSync(dirname(fileOf(p)), { recursive: true })
      writeFileSync(fileOf(p), arg("content=") ?? "")
      return spawnSyncResult({})
    }
    if (command === "append") {
      const p = arg("path=") ?? ""
      if (failAppend) return spawnSyncResult({ stdout: "Error: append failed" })
      if (!existsSync(fileOf(p))) return notFound(p)
      // The CLI unescapes `\|` inside wikilinks (escapeForObsidianAppend)
      const content = (arg("content=") ?? "").replace(/\\\|/g, "|")
      writeFileSync(fileOf(p), readFileSync(fileOf(p), "utf8") + content)
      return spawnSyncResult({})
    }
    if (command === "property:read") {
      const value = props.get(arg("path=") ?? "")?.get(arg("name=") ?? "")
      return value === undefined
        ? spawnSyncResult({ stdout: "Error: property not found" })
        : spawnSyncResult({ stdout: value })
    }
    if (command === "property:set") {
      const p = arg("path=") ?? ""
      const m = props.get(p) ?? new Map<string, string>()
      m.set(arg("name=") ?? "", arg("value=") ?? "")
      props.set(p, m)
      return spawnSyncResult({})
    }
    return spawnSyncResult({})
  }) as typeof Bun.spawnSync)
}

function makeConfig(session: Partial<SessionConfig> = {}): Config {
  return {
    plan: { path: "Claude/Plans", date_scheme: "calendar" },
    journal: { path: "Journal", date_scheme: "calendar" },
    skills: { path: "Claude/Skills", date_scheme: "calendar" },
    session: {
      path: "Claude/Sessions",
      enabled: true,
      journal: true,
      host_label: "test-host",
      ...session,
    },
    bases: { enabled: false, path: "Claude/Bases" },
  }
}

function docPathFor(sessionId: string): string {
  return `Claude/Sessions/proj/001-${sessionId.slice(0, 8)}`
}

/** Seed a minimal session document in the fake vault. */
function seedDoc(sessionId: string): string {
  const docPath = docPathFor(sessionId)
  const file = join(vaultDir, `${docPath}.md`)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(
    file,
    `---\ntype: session\nsession_id: "${sessionId}"\nproject: "proj"\nstarted: "2026-11-19T09:00:00.000Z"\ndate: 2026-11-19\nmode: normal\n---\n# Session Log\n\n## Events\n\n### 9:00 AM — start\n`,
  )
  return docPath
}

interface Turn {
  role: "user" | "assistant"
  text?: string
  at?: Date
  toolOnly?: boolean
}

/** Write a JSONL transcript to the temp dir and return its path. */
function writeTranscript(turns: Turn[], name = "transcript.jsonl"): string {
  const lines = turns.map((t) => {
    const timestamp = (t.at ?? PROMPT_AT).toISOString()
    if (t.role === "user") {
      return JSON.stringify({ type: "user", timestamp, message: { role: "user", content: t.text } })
    }
    const content = t.toolOnly
      ? [{ type: "tool_use", name: "Read", id: "t1", input: {} }]
      : [{ type: "text", text: t.text }]
    return JSON.stringify({
      type: "assistant",
      timestamp,
      message: { role: "assistant", model: `${MODEL}-20250624`, content },
    })
  })
  const file = join(tempDir, name)
  writeFileSync(file, `${lines.join("\n")}\n`)
  return file
}

function readJournal(path = JOURNAL): string {
  const file = join(vaultDir, `${path}.md`)
  return existsSync(file) ? readFileSync(file, "utf8") : ""
}

function readDoc(sessionId: string): string {
  return readFileSync(join(vaultDir, `${docPathFor(sessionId)}.md`), "utf8")
}

function countCallouts(): number {
  return readJournal()
    .split("\n")
    .filter((l) => l.startsWith("> [!session]+ ")).length
}

/** Build default opts for a session with a seeded doc and a complete first turn. */
function setup(over: Partial<WriteSessionJournalEntryOpts> = {}): WriteSessionJournalEntryOpts {
  const sessionId = over.sessionId ?? newSessionId()
  return {
    sessionId,
    config: makeConfig(),
    project: "proj",
    cwd: tempDir,
    sessionDocPath: seedDoc(sessionId),
    // Only write the default transcript when the caller didn't supply one (same file name).
    transcriptPath:
      over.transcriptPath !== undefined
        ? over.transcriptPath
        : writeTranscript([
            { role: "user", text: PROMPT },
            { role: "assistant", text: REPLY },
          ]),
    vaultPath: vaultDir,
    now: NOW,
    ...over,
  }
}

beforeEach(() => {
  process.env.CAPTURE_PLAN_MOCK_SUMMARIZE = "1"
  tempDir = mkdtempSync(join(tmpdir(), "session-journal-entry-"))
  vaultDir = join(tempDir, "vault")
  mkdirSync(vaultDir, { recursive: true })
  installFakeVault()
})

afterEach(() => {
  failAppend = false
  failCreateOnce = undefined
  spawnSpy.mockRestore()
  delete process.env.CAPTURE_PLAN_MOCK_SUMMARIZE
  for (const id of usedSessionIds.splice(0)) rmSync(contextHintPath(id), { force: true })
  rmSync(tempDir, { recursive: true, force: true })
})

describe("writeSessionJournalEntry", () => {
  it("first Stop writes a [!session] callout and marks the doc", async () => {
    const opts = setup()
    const short = opts.sessionId.slice(0, 8)
    expect(getJournalPathForDate(opts.config, NOW)).toBe(JOURNAL)

    expect(await writeSessionJournalEntry(opts)).toBe("written")

    expect(readJournal()).toContain(
      [
        `> [!session]+ 9:14 AM · ${PROMPT}`,
        `> \`proj\` · \`test-host\` · \`${MODEL}\` %%session:${short}%%`,
        `> [[${opts.sessionDocPath}|session]]`,
        `> ${REPLY}`,
        "> #e2e-test",
      ].join("\n"),
    )
    const fields = parseSessionJournalFields(readDoc(opts.sessionId))
    expect(fields).toEqual({
      journal_entry: JOURNAL,
      journal_title: PROMPT,
      journal_summary: REPLY,
      journal_tags: "e2e-test",
      host: "test-host",
      first_prompt_at: PROMPT_AT.toISOString(),
    })
    // Doc body (events) preserved
    expect(readDoc(opts.sessionId)).toContain("### 9:00 AM — start")
    expect(readContextHintFull(opts.sessionId)?.journal_entry_written).toBe(true)
  })

  it("second Stop is a no-op (hint fast path, no CLI calls)", async () => {
    const opts = setup()
    expect(await writeSessionJournalEntry(opts)).toBe("written")
    calls.length = 0
    expect(await writeSessionJournalEntry(opts)).toBe("already-written")
    expect(calls).toEqual([])
    expect(countCallouts()).toBe(1)
  })

  it("survives lost hint: doc marker still prevents a duplicate", async () => {
    const opts = setup()
    expect(await writeSessionJournalEntry(opts)).toBe("written")
    rmSync(contextHintPath(opts.sessionId), { force: true })

    expect(await writeSessionJournalEntry(opts)).toBe("already-written")
    expect(countCallouts()).toBe(1)
    // The hint flag is restored so later Stops skip the vault read again
    expect(readContextHintFull(opts.sessionId)?.journal_entry_written).toBe(true)
  })

  it("merges into an existing [!plan] callout carrying the marker", async () => {
    const opts = setup()
    const short = opts.sessionId.slice(0, 8)
    const file = join(vaultDir, `${JOURNAL}.md`)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      [
        "# Thursday",
        "",
        "> [!plan]+ Fix capture dirs",
        `> \`proj\` · \`plan-mode\` %%session:${short}%%`,
        "> - **9:20 AM** [[Claude/Plans/x/plan|plan]] `opus`",
        ">   plan summary",
        "",
      ].join("\n"),
    )

    expect(await writeSessionJournalEntry(opts)).toBe("written")

    const journal = readJournal()
    expect(journal).toMatch(/plan-mode` · `test-host`.*%%session:/)
    expect(journal).not.toContain("[!session]")
    expect(journal).toBe(
      [
        "# Thursday",
        "",
        "> [!plan]+ Fix capture dirs",
        `> \`proj\` · \`plan-mode\` · \`test-host\` · \`${MODEL}\` %%session:${short}%%`,
        `> [[${opts.sessionDocPath}|session]] · 9:14 AM`,
        `> ${REPLY}`,
        "> #e2e-test",
        "> - **9:20 AM** [[Claude/Plans/x/plan|plan]] `opus`",
        ">   plan summary",
        "",
      ].join("\n"),
    )
    expect(calls.some((c) => c.includes("create") && c.includes("overwrite"))).toBe(true)
    expect(calls.some((c) => c.includes("append"))).toBe(false)
  })

  it("merges into a marked [!plan] callout of a CRLF journal", async () => {
    const opts = setup()
    const short = opts.sessionId.slice(0, 8)
    const file = join(vaultDir, `${JOURNAL}.md`)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(
      file,
      [
        "# Thursday",
        "",
        "> [!plan]+ Fix capture dirs",
        `> \`proj\` · \`plan-mode\` %%session:${short}%%`,
        "> - **9:20 AM** [[Claude/Plans/x/plan|plan]] `opus`",
        ">   plan summary",
        "",
      ].join("\r\n"),
    )

    expect(await writeSessionJournalEntry(opts)).toBe("written")

    const journal = readJournal()
    expect(journal).not.toContain("[!session]")
    expect(journal).toContain(`> [[${opts.sessionDocPath}|session]] · 9:14 AM`)
    expect(journal.split(`%%session:${short}%%`)).toHaveLength(2)
    expect(calls.some((c) => c.includes("append"))).toBe(false)
  })

  it("appends a fresh callout when the marker sits on a header-only block", async () => {
    const opts = setup()
    const short = opts.sessionId.slice(0, 8)
    const file = join(vaultDir, `${JOURNAL}.md`)
    mkdirSync(dirname(file), { recursive: true })
    const header = `> [!plan]+ Moved marker %%session:${short}%%`
    writeFileSync(file, `${header}\n\nplain text\n`)

    expect(await writeSessionJournalEntry(opts)).toBe("written")

    const journal = readJournal()
    expect(journal.startsWith(`${header}\n\nplain text\n`)).toBe(true)
    expect(countCallouts()).toBe(1)
  })

  it("interrupted first turn returns pending, later Stop writes", async () => {
    const opts = setup()
    // Turn 1 so far: prompt + a tool call, no text reply yet
    opts.transcriptPath = writeTranscript([
      { role: "user", text: PROMPT },
      { role: "assistant", toolOnly: true },
    ])
    expect(await writeSessionJournalEntry(opts)).toBe("pending")
    expect(readJournal()).toBe("")
    expect(parseSessionJournalFields(readDoc(opts.sessionId))).toBeNull()
    expect(readContextHintFull(opts.sessionId)?.journal_entry_written).toBeUndefined()

    opts.transcriptPath = writeTranscript([
      { role: "user", text: PROMPT },
      { role: "assistant", toolOnly: true },
      { role: "assistant", text: REPLY },
    ])
    expect(await writeSessionJournalEntry(opts)).toBe("written")
    expect(countCallouts()).toBe(1)
  })

  it("falls back to last_assistant_message when turn 1 has no reply in the transcript", async () => {
    const opts = setup({
      transcriptPath: writeTranscript([{ role: "user", text: PROMPT }]),
      lastAssistantMessage: "Reply from the Stop payload.",
    })
    expect(await writeSessionJournalEntry(opts)).toBe("written")
    expect(readJournal()).toContain("> Reply from the Stop payload.")
  })

  it("turn 1 prefers last_assistant_message over a lagging transcript reply", async () => {
    const opts = setup({
      transcriptPath: writeTranscript([
        { role: "user", text: PROMPT },
        { role: "assistant", text: "Let me look at the guard first." },
      ]),
      lastAssistantMessage: "  Final reply from the Stop payload.  ",
    })
    expect(await writeSessionJournalEntry(opts)).toBe("written")
    const journal = readJournal()
    expect(journal).toContain("> Final reply from the Stop payload.")
    expect(journal).not.toContain("Let me look at the guard first.")
  })

  it("after turn 1 keeps the transcript's turn-1 reply over the payload", async () => {
    const opts = setup({
      transcriptPath: writeTranscript([
        { role: "user", text: PROMPT },
        { role: "assistant", text: REPLY },
        { role: "user", text: "second prompt" },
        { role: "assistant", text: "Reply to the second prompt." },
      ]),
      lastAssistantMessage: "Reply to the second prompt.",
    })
    expect(await writeSessionJournalEntry(opts)).toBe("written")
    const journal = readJournal()
    expect(journal).toContain(`> ${REPLY}`)
    expect(journal).not.toContain("Reply to the second prompt.")
  })

  it("ignores last_assistant_message once a second prompt exists", async () => {
    const opts = setup({
      transcriptPath: writeTranscript([
        { role: "user", text: PROMPT },
        { role: "user", text: "second prompt" },
      ]),
      lastAssistantMessage: "Reply to the second prompt.",
    })
    expect(await writeSessionJournalEntry(opts)).toBe("pending")
    expect(readJournal()).toBe("")
  })

  it("interrupted turn 1 then a completed turn 2 → written with the initial prompt and turn 2's reply", async () => {
    const opts = setup({
      transcriptPath: writeTranscript([
        { role: "user", text: PROMPT },
        { role: "assistant", toolOnly: true },
        { role: "user", text: "[Request interrupted by user]" },
        { role: "user", text: "try again please" },
        { role: "assistant", text: "Working on it." },
        { role: "assistant", text: "Turn two final reply." },
      ]),
    })
    expect(await writeSessionJournalEntry(opts)).toBe("written")
    const journal = readJournal()
    expect(journal).toContain(`> [!session]+ 9:14 AM · ${PROMPT}`)
    expect(journal).toContain("> Turn two final reply.")
    expect(journal).not.toContain("Working on it.")
    expect(parseSessionJournalFields(readDoc(opts.sessionId))?.journal_title).toBe(PROMPT)
  })

  it("interrupted turn 1 and turn 2 still without a reply → pending", async () => {
    const opts = setup({
      transcriptPath: writeTranscript([
        { role: "user", text: PROMPT },
        { role: "assistant", toolOnly: true },
        { role: "user", text: "try again please" },
        { role: "assistant", toolOnly: true },
      ]),
    })
    expect(await writeSessionJournalEntry(opts)).toBe("pending")
    expect(readJournal()).toBe("")
    expect(parseSessionJournalFields(readDoc(opts.sessionId))).toBeNull()
  })

  it("failed journal append → failed, doc not marked, no hint", async () => {
    const opts = setup()
    failAppend = true
    expect(await writeSessionJournalEntry(opts)).toBe("failed")
    expect(calls.filter((c) => c.includes("append")).length).toBe(2)
    expect(readJournal()).not.toContain("[!session]")
    expect(parseSessionJournalFields(readDoc(opts.sessionId))).toBeNull()
    expect(readContextHintFull(opts.sessionId)?.journal_entry_written).toBeUndefined()
    expect(calls.some((c) => c.includes("property:set"))).toBe(false)

    // CLI recovers → next Stop writes the entry
    failAppend = false
    expect(await writeSessionJournalEntry(opts)).toBe("written")
    expect(countCallouts()).toBe(1)
  })

  it("no transcript yet → pending", async () => {
    expect(await writeSessionJournalEntry(setup({ transcriptPath: null }))).toBe("pending")
    expect(
      await writeSessionJournalEntry(setup({ transcriptPath: join(tempDir, "missing.jsonl") })),
    ).toBe("pending")
    expect(readJournal()).toBe("")
  })

  it("late entry carries the prompt date in the header", async () => {
    const lateAt = new Date(2026, 10, 17, 9, 14)
    const opts = setup({
      transcriptPath: writeTranscript([
        { role: "user", text: PROMPT, at: lateAt },
        { role: "assistant", text: REPLY, at: lateAt },
      ]),
    })
    expect(await writeSessionJournalEntry(opts)).toBe("written")
    // Lands in today's journal, header shows the prompt's date
    expect(readJournal()).toContain(`[!session]+ 2026-11-17 9:14 AM · ${PROMPT}`)
    const fields = parseSessionJournalFields(readDoc(opts.sessionId))
    expect(fields?.journal_entry).toBe(JOURNAL)
    expect(fields?.first_prompt_at).toBe(lateAt.toISOString())
  })

  it("no session doc → no-doc, journal untouched, retried next Stop", async () => {
    const sessionId = newSessionId()
    const base = setup({ sessionId })
    rmSync(join(vaultDir, `${base.sessionDocPath}.md`))

    // SessionStart never produced a path at all
    expect(await writeSessionJournalEntry({ ...base, sessionDocPath: undefined })).toBe("no-doc")
    // Path pre-computed, but the doc was never created
    expect(await writeSessionJournalEntry(base)).toBe("no-doc")
    expect(readJournal()).toBe("")
    expect(calls.some((c) => c.includes("append") || c.includes("property:set"))).toBe(false)
    expect(readContextHintFull(sessionId)?.journal_entry_written).toBeUndefined()

    // Doc appears later → the next Stop writes the entry
    seedDoc(sessionId)
    expect(await writeSessionJournalEntry(base)).toBe("written")
    expect(countCallouts()).toBe(1)
  })

  it("summariser failure → failed, doc not marked, next call retries", async () => {
    const opts = setup()
    const spy = spyOn(cfg, "summarizeSession").mockResolvedValueOnce(null)
    try {
      expect(await writeSessionJournalEntry(opts)).toBe("failed")
      expect(spy).toHaveBeenCalledTimes(1)
      expect(readJournal()).toBe("")
      expect(parseSessionJournalFields(readDoc(opts.sessionId))).toBeNull()
      expect(readContextHintFull(opts.sessionId)?.journal_entry_written).toBeUndefined()
      expect(calls.some((c) => c.includes("property:set"))).toBe(false)

      expect(await writeSessionJournalEntry(opts)).toBe("written")
      expect(countCallouts()).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })

  it("after 3 summariser failures the 4th Stop writes a fallback entry without Haiku", async () => {
    const prompt = `Fix   the\n\tduplicate capture dirs ${"x".repeat(80)}`
    const reply = `Tightened\n\n the guard. ${"y".repeat(250)}`
    const opts = setup({
      transcriptPath: writeTranscript([
        { role: "user", text: prompt },
        { role: "assistant", text: reply },
      ]),
    })
    const spy = spyOn(cfg, "summarizeSession").mockResolvedValue(null)
    try {
      for (let attempt = 1; attempt <= 3; attempt++) {
        expect(await writeSessionJournalEntry(opts)).toBe("failed")
        expect(readContextHintFull(opts.sessionId)?.journal_attempts).toBe(attempt)
      }
      expect(spy).toHaveBeenCalledTimes(3)
      expect(readJournal()).toBe("")

      expect(await writeSessionJournalEntry(opts)).toBe("written")
      expect(spy).toHaveBeenCalledTimes(3)

      const title = prompt.replace(/\s+/g, " ").slice(0, 60)
      const summary = reply.replace(/\s+/g, " ").slice(0, 200)
      expect(title).toBe(`Fix the duplicate capture dirs ${"x".repeat(29)}`)
      const journal = readJournal()
      expect(journal).toContain(`> [!session]+ 9:14 AM · ${title}\n`)
      // No tags ⇒ the summary is the callout's last line
      expect(journal.endsWith(`|session]]\n> ${summary}`)).toBe(true)
      expect(parseSessionJournalFields(readDoc(opts.sessionId))).toMatchObject({
        journal_title: title,
        journal_summary: summary,
        journal_tags: "",
      })
      expect(readContextHintFull(opts.sessionId)?.journal_entry_written).toBe(true)
      expect(await writeSessionJournalEntry(opts)).toBe("already-written")
      expect(countCallouts()).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })

  it("a thrown error is contained → failed", async () => {
    const opts = setup()
    const spy = spyOn(cfg, "summarizeSession").mockRejectedValueOnce(new Error("boom"))
    try {
      expect(await writeSessionJournalEntry(opts)).toBe("failed")
      expect(readJournal()).toBe("")
    } finally {
      spy.mockRestore()
    }
  })

  it("seam: plan callout → session entry → done revision stay in one marked callout", async () => {
    const opts = setup()
    const marker = `%%session:${opts.sessionId.slice(0, 8)}%%`
    const title = "Fix capture dirs"
    const file = join(vaultDir, `${JOURNAL}.md`)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, "# Thursday\n")
    const planRev = formatJournalRevision(
      "9:20 AM",
      "Claude/Plans/x/plan",
      "plan",
      "opus",
      "plan summary",
      "",
    )
    const doneRev = formatJournalRevision(
      "10:30 AM",
      "Claude/Plans/x/summary",
      "done",
      "opus",
      "done summary",
      "",
    )

    // 1. capture-plan: no callout yet → real formatJournalCallout output (with its `>` spacer) appended
    await appendOrCreateCallout(
      title,
      planRev,
      "proj",
      "plan-mode",
      JOURNAL,
      vaultDir,
      undefined,
      undefined,
      marker,
    )
    expect(readJournal()).toContain(`> \`proj\` · \`plan-mode\` ${marker}\n>\n> - **9:20 AM**`)

    // 2. first Stop: the session entry merges into the plan's callout
    expect(await writeSessionJournalEntry(opts)).toBe("written")

    // 3. capture-done: the done revision lands in the same callout
    await appendOrCreateCallout(
      title,
      doneRev,
      "proj",
      "plan-mode",
      JOURNAL,
      vaultDir,
      undefined,
      undefined,
      marker,
    )

    const journal = readJournal()
    expect(journal).toBe(
      [
        "# Thursday",
        "",
        "",
        `> [!plan]+ ${title}`,
        `> \`proj\` · \`plan-mode\` · \`test-host\` · \`${MODEL}\` ${marker}`,
        `> [[${opts.sessionDocPath}|session]] · 9:14 AM`,
        `> ${REPLY}`,
        "> #e2e-test",
        ">",
        "> - **9:20 AM** [[Claude/Plans/x/plan|plan]] `opus`",
        ">   plan summary",
        "> - **10:30 AM** [[Claude/Plans/x/summary|done]] `opus`",
        ">   done summary",
      ].join("\n"),
    )
    expect(journal.split("\n").filter((l) => l.startsWith("> [!"))).toHaveLength(1)
    expect(journal.split(marker)).toHaveLength(2)
  })

  it("doc upsert failure → failed; next Stop writes without a second callout or count", async () => {
    const opts = setup()
    const jp = `${JOURNAL}.md`
    failCreateOnce = opts.sessionDocPath

    expect(await writeSessionJournalEntry(opts)).toBe("failed")
    expect(countCallouts()).toBe(1)
    expect(parseSessionJournalFields(readDoc(opts.sessionId))).toBeNull()
    expect(readContextHintFull(opts.sessionId)?.journal_entry_written).toBeUndefined()
    expect(props.get(jp)?.get("sessions")).toBe("1")

    expect(await writeSessionJournalEntry(opts)).toBe("written")
    expect(countCallouts()).toBe(1)
    expect(props.get(jp)?.get("sessions")).toBe("1")
    expect(parseSessionJournalFields(readDoc(opts.sessionId))?.journal_entry).toBe(JOURNAL)
    expect(readContextHintFull(opts.sessionId)?.journal_entry_written).toBe(true)
  })

  it("feature off → disabled, no CLI calls", async () => {
    const off = setup({ config: makeConfig({ journal: false }) })
    expect(await writeSessionJournalEntry(off)).toBe("disabled")
    const noDocs = setup({ config: makeConfig({ enabled: false }) })
    expect(await writeSessionJournalEntry(noDocs)).toBe("disabled")
    expect(spawnSpy).not.toHaveBeenCalled()
    expect(readJournal()).toBe("")
  })

  it("sessions counter incremented, plans unchanged", async () => {
    const opts = setup()
    const jp = `${JOURNAL}.md`
    props.set(jp, new Map([["plans", "2"]]))

    expect(await writeSessionJournalEntry(opts)).toBe("written")

    const p = props.get(jp)
    expect(p?.get("sessions")).toBe("1")
    expect(p?.get("plans")).toBe("2")
    expect(p?.get("type")).toBe("journal")
    expect(p?.get("date")).toBe("2026-11-19")
    expect(p?.get("day")).toBe("Thursday")
    expect(p?.get("projects")).toBe("proj")
    expect(p?.get("tags")).toBe("e2e-test")
    expect(calls.some((c) => c.includes("property:set") && c.includes("name=plans"))).toBe(false)
  })
})

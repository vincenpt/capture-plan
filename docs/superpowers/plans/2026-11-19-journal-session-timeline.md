# Journal Session Timeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Opt-in daily-journal entry per Claude session, written once after the first turn, linking the session doc with a Haiku summary, merged with any plan/superpowers/skill callout from the same session.

**Architecture:** Pure callout logic (find/format/merge by hidden session marker) lives in a new `hooks/lib/journal-session.ts`. A new orchestrator `hooks/lib/session-journal-entry.ts` runs early in the Stop hook (`capture-done.ts`), gated by config and a durable "already written" marker in the session doc's frontmatter. Existing callout writers gain an optional session marker so their revisions land in the session's callout. `rewrite-journal.ts` rebuilds session entries from session-doc frontmatter across configurable session roots.

**Tech Stack:** Bun + TypeScript, `bun:test`, Biome, Obsidian CLI (via `runObsidian` / `createVaultNote` / `appendToJournal` / `setVaultProperty`).

**Spec:** `docs/superpowers/specs/2026-11-19-journal-session-timeline-design.md`

## Global Constraints

- No `any`, no non-null `!`, JSDoc `/** */` on every export; `bun check` must pass.
- Every vault mutation goes through the Obsidian CLI helpers; `node:fs` only for reads (tests may use fs on the temp vault).
- With `[session] journal` off (default), journal output is byte-for-byte unchanged: every new parameter is optional and absent ⇒ legacy code path.
- The Stop hook never throws or blocks because of this feature; failures are `debugLog`ged to `DEBUG_LOG`.
- Haiku call: same CLI invocation as `summarizeWithClaude` (`claude -p --bare --max-turns 1 --model claude-haiku-4-5-20251001`), same 30 s timeout.
- Haiku input truncation: initial prompt ≤ 2000 chars, first reply ≤ 3000 chars. Output: title ≤ 60 chars, summary ≤ 200 chars, 1–2 kebab-case tags.
- Session marker: `%%session:<shortSessionId>%%` (8-char id), on the callout's **meta line** (line after the header), never the header.
- Tests mock the CLI with `spyOn(Bun, "spawnSync")` over a temp vault (pattern in `__tests__/session-doc.test.ts` `mockObsidianCli`), use `spawnSyncResult()` from `shared.external.test.ts` for single results, and `CAPTURE_PLAN_MOCK_SUMMARIZE=1` for Haiku.

## Review Focus

1. **User edited the journal** (renamed a callout header, deleted the marker, reordered callouts): marker lookup still finds the block by its meta line; if the marker is gone, a fresh callout is appended. No crash, no write to the wrong callout. → test in Task 4.
2. **Session doc missing** (`session.enabled` but SessionStart failed to create it, `sessionDocPath` undefined): no journal entry, no error, retries next Stop. → test in Task 7.
3. **Odd first prompts:** bare slash command with no args, `/clear`-style local-command output, compact summary, `isMeta` skill body, a prompt that is only tool results. Prompt text is `/name args` or the first real typed text; meta/local entries are skipped. → tests in Task 2.
4. **Haiku unavailable** (not logged in, timeout, empty output): no entry, session doc not marked, next Stop retries, rest of Stop processing proceeds. → test in Task 7.
5. **Multi-host roots:** `scan_paths` lists a root missing on this host, or repeats this host's `path`: no error, no duplicate entries. → test in Task 8.

---

### Task 1: Config keys `journal`, `host_label`, `scan_paths`

**Files:**
- Modify: `hooks/lib/types.ts` (`SessionConfig`)
- Modify: `hooks/lib/config.ts:257-273` (session resolution), add helpers
- Modify: `hooks/print-config.ts` (rows for the three keys)
- Modify: `capture-plan.toml` (commented `[session]` block)
- Test: `hooks/__tests__/config.test.ts`

**Interfaces:**
- Produces:
  - `SessionConfig.journal?: boolean`, `SessionConfig.host_label?: string`, `SessionConfig.scan_paths?: string[]`
  - `isSessionJournalEnabled(config: Config): boolean` — `session.enabled === true && session.journal === true`
  - `resolveHostLabel(session: SessionConfig): string` — `host_label` if non-empty, else `os.hostname()` up to the first `.`
  - `sessionScanRoots(session: SessionConfig): string[]` — `[session.path, ...scan_paths]`, de-duplicated after normalising `\` → `/` and trimming trailing `/`

- [ ] **Step 1: Write failing tests**

```ts
it("session.journal defaults false and resolves true only when explicitly set", async () => {
  // project config: [session]\nenabled = true\njournal = true
  expect(cfg.session.journal).toBe(true)
  expect(isSessionJournalEnabled(cfg)).toBe(true)
})
it("journal without enabled is not active", () => {
  expect(isSessionJournalEnabled({ ...DEFAULT_CONFIG, session: { path: "S", journal: true } })).toBe(false)
})
it("resolveHostLabel prefers host_label, else short hostname", () => {
  expect(resolveHostLabel({ path: "S", host_label: "laptop" })).toBe("laptop")
  expect(resolveHostLabel({ path: "S" })).toBe(hostname().split(".")[0])
})
it("sessionScanRoots dedupes and always includes path", () => {
  expect(sessionScanRoots({ path: "Claude/Win/Sessions", scan_paths: ["Claude\\Win\\Sessions", "Claude/WSL/Sessions/"] }))
    .toEqual(["Claude/Win/Sessions", "Claude/WSL/Sessions"])
})
it("non-array scan_paths is ignored", async () => { /* scan_paths = "x" */ expect(cfg.session.scan_paths).toBeUndefined() })
```

- [ ] **Step 2: Run** `bun test config.test.ts` — Expected: FAIL (`isSessionJournalEnabled` not exported).
- [ ] **Step 3: Implement** the type fields, cascade resolution (`journal === true`; `host_label` non-empty string; `scan_paths` only when an array of strings), the three helpers in `config.ts`, print-config rows (defaults `false` / hostname / `[path]`), and the commented TOML block from the spec.
- [ ] **Step 4: Run** `bun test config.test.ts && bun test config-cascade` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(config): add [session] journal, host_label, scan_paths`

---

### Task 2: Extract the first exchange from a transcript

**Files:**
- Modify: `hooks/transcript.ts`
- Test: `hooks/__tests__/transcript-extraction.test.ts` (use `helpers/transcript-helpers.ts` factories)

**Interfaces:**
- Produces:
  ```ts
  /** First real user prompt and Claude's final reply to it. */
  export interface FirstExchange { prompt: string; promptAt?: string; reply: string }
  export function extractFirstExchange(entries: TranscriptEntry[]): FirstExchange | null
  ```
  Returns `null` when there is no real prompt. `reply` is `""` when the first turn has no assistant text yet.

Rules: a "real prompt" is a non-sidechain `user`/`human` entry, not `isMeta`, not `isCompactSummary`, whose text is non-empty and doesn't start with `<local-command-` or `Caveat:`, and isn't tool-result-only. Slash-command text (`<command-name>`) becomes `/name args` (trimmed; `/name` when no args), reusing `SLASH_COMMAND_NAME_RE`/`SLASH_COMMAND_ARGS_RE`. `<system-reminder>…</system-reminder>` spans are stripped from typed text. `reply` = text of the **last** non-sidechain assistant entry with text between the first prompt and the next real prompt (or end). `promptAt` = that entry's `timestamp`.

- [ ] **Step 1: Write failing tests**

```ts
it("returns typed prompt and last assistant text of turn 1", () => {
  const e = [humanEntry({ message: { role: "user", content: "fix the bug" }, timestamp: "2026-11-19T09:14:00.000Z" }),
    assistantEntry({ message: { role: "assistant", content: [{ type: "text", text: "looking" }] } }),
    assistantEntry({ message: { role: "assistant", content: [{ type: "text", text: "fixed it" }] } }),
    humanEntry({ message: { role: "user", content: "thanks" } }),
    assistantEntry({ message: { role: "assistant", content: [{ type: "text", text: "turn 2" }] } })]
  expect(extractFirstExchange(e)).toEqual({ prompt: "fix the bug", promptAt: "2026-11-19T09:14:00.000Z", reply: "fixed it" })
})
it("slash command becomes /name args", () => {
  expect(extractFirstExchange([slashCommandEntry("superpowers:brainstorming", "Link sessions")])?.prompt)
    .toBe("/superpowers:brainstorming Link sessions")
})
it("bare slash command has no trailing space", () => {
  expect(extractFirstExchange([slashCommandEntry("simplify")])?.prompt).toBe("/simplify")
})
it("skips isMeta, compact summary, local-command output and tool-result-only entries", () => {
  // leading entries of each kind, then "real prompt"
  expect(extractFirstExchange(e)?.prompt).toBe("real prompt")
})
it("reply is empty when turn 1 has no assistant text yet", () => { expect(r?.reply).toBe("") })
it("returns null with no real prompt", () => { expect(extractFirstExchange([assistantEntry()])).toBeNull() })
it("ignores sidechain entries", () => { /* sidechain user + assistant before real prompt */ })
```

- [ ] **Step 2: Run** `bun test transcript-extraction.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `extractFirstExchange` (reuse the private `getUserEntryText`).
- [ ] **Step 4: Run** same — Expected: PASS.
- [ ] **Step 5: Commit** `feat(transcript): extract first prompt/reply exchange`

---

### Task 3: Session summariser that reports failure

**Files:**
- Modify: `hooks/lib/prompts.ts` (add `SESSION_SYSTEM_PROMPT`)
- Modify: `hooks/lib/config.ts:303-374` (extract shared Haiku runner, add `summarizeSession`)
- Test: `hooks/__tests__/config.test.ts` (new `describe("session summary")`)

**Interfaces:**
- Produces:
  ```ts
  /** Title, summary and tags for a session journal entry. */
  export interface SessionSummary { title: string; summary: string; tags: string }
  export function parseSessionSummaryOutput(output: string): SessionSummary | null
  export async function summarizeSession(prompt: string, reply: string): Promise<SessionSummary | null>
  ```
  `summarizeWithClaude` behaviour is unchanged; both call a private `runHaiku(content, systemPrompt): Promise<string | null>` (null on non-zero exit, timeout, "not logged in", empty).

`SESSION_SYSTEM_PROMPT`: given an initial prompt and Claude's first reply, output exactly three lines — line 1 a title (max 60 chars, no trailing period), line 2 a 1-sentence summary (max 200 chars) of what the session set out to do and what the first reply did, line 3 1–2 lowercase kebab-case tags (same "avoid generic meta-tags" wording as the existing prompts). `summarizeSession` sends `Initial prompt:\n<prompt ≤2000>\n\nFirst reply:\n<reply ≤3000>`. Mock mode (`CAPTURE_PLAN_MOCK_SUMMARIZE`): title = prompt's first 60 chars, summary = whitespace-collapsed reply's first 200 chars (or `"Mock summary"`), tags `"e2e-test"`.

`parseSessionSummaryOutput`: non-empty lines; `< 2` lines ⇒ `null`; title = line 1 truncated to 60, summary = line 2 truncated to 200 with newlines collapsed, tags = `filterNoiseTags(line 3)` or `""`. Strip a leading `Title:`/`Summary:`/`Tags:` label if present.

- [ ] **Step 1: Write failing tests**

```ts
it("parses three lines", () => {
  expect(parseSessionSummaryOutput("Fix capture dirs\nTightened the Stop guard.\ncapture-dirs, hooks\n"))
    .toEqual({ title: "Fix capture dirs", summary: "Tightened the Stop guard.", tags: "capture-dirs,hooks" })
})
it("returns null on one line or empty", () => {
  expect(parseSessionSummaryOutput("only a title")).toBeNull()
  expect(parseSessionSummaryOutput("")).toBeNull()
})
it("truncates title to 60 and summary to 200", () => { /* lengths */ })
it("mock mode returns deterministic summary", async () => {
  process.env.CAPTURE_PLAN_MOCK_SUMMARIZE = "1"
  expect((await summarizeSession("fix the bug", "fixed it"))?.tags).toBe("e2e-test")
})
```
(Match the exact `filterNoiseTags` output format — check its existing tests for spacing.)

- [ ] **Step 2: Run** `bun test config.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** prompt, `runHaiku` extraction, `parseSessionSummaryOutput`, `summarizeSession`.
- [ ] **Step 4: Run** `bun test config.test.ts` — Expected: PASS (existing `summarizeWithClaude` tests still pass).
- [ ] **Step 5: Commit** `feat(summarize): add session summariser with failure reporting`

---

### Task 4: Pure callout logic — marker, find, format, merge

**Files:**
- Create: `hooks/lib/journal-session.ts` (export from `hooks/shared.ts`)
- Test: `hooks/__tests__/journal-session.test.ts`

**Interfaces:**
- Produces:
  ```ts
  /** Data rendered into a session journal callout. */
  export interface SessionCalloutEntry {
    shortId: string; title: string; summary: string; tags: string
    host: string; project: string; modelLabel: string
    sessionDocPath: string; timeLabel: string
  }
  /** Line span of one callout block in a journal (inclusive indices). */
  export interface CalloutBlock { start: number; metaIdx: number; end: number; type: string; title: string }
  export function formatSessionMarker(shortId: string): string            // "%%session:<id>%%"
  export function formatEntryTimeLabel(promptAt: Date, journalDate: Date): string
  export function findCalloutBlock(lines: string[], q: { marker?: string; title?: string }): CalloutBlock | null
  export function formatSessionCallout(e: SessionCalloutEntry): string
  export function mergeSessionIntoBlock(lines: string[], block: CalloutBlock, e: SessionCalloutEntry): string[]
  export function insertRevisionIntoBlock(lines: string[], block: CalloutBlock, revision: string): string[]
  export function ensureMarkerOnBlock(lines: string[], block: CalloutBlock, marker: string): string[]
  ```

Exact formats:
- `formatEntryTimeLabel`: `formatAmPm(h, m)` in local time; prefixed with `YYYY-MM-DD ` when the local date differs from `journalDate`'s.
- `formatSessionCallout` (project/model segments omitted when empty; tag line omitted when no tags, rendered with `formatHashtags`):
  ```
  > [!session]+ {timeLabel} · {title}
  > `{project}` · `{host}` · `{modelLabel}` %%session:{shortId}%%
  > [[{sessionDocPath}|session]]
  > {summary}
  > {hashtags}
  ```
- `findCalloutBlock`: a block starts at a line matching `/^> \[!(\w+)\]\+ (.*)$/` and runs while lines start with `>`; `metaIdx = start + 1`. With `marker`: first block containing the marker on any line. Else/fallback with `title`: first `[!plan]` block whose header text trimmed equals `title` **and** contains no `%%session:` marker other than `q.marker`. Returns `null` otherwise.
- `mergeSessionIntoBlock`: idempotent — if the block already contains `[[{sessionDocPath}|session]]`, return `lines` unchanged. Otherwise rewrite the meta line to `{existing meta without marker} · \`{host}\`[ · \`{modelLabel}\`] %%session:{id}%%` and insert `> [[{sessionDocPath}|session]] · {timeLabel}`, `> {summary}`, (`> {hashtags}`) right after it.
- `insertRevisionIntoBlock`: splice revision lines after `block.end` (same as `appendRevisionToCallout`).
- `ensureMarkerOnBlock`: append ` {marker}` to the meta line if no `%%session:` is present; unchanged otherwise.

- [ ] **Step 1: Write failing tests** (journal fixtures as string arrays)

```ts
it("formats a full session callout", () => {
  expect(formatSessionCallout(entry)).toBe([
    "> [!session]+ 9:14 AM · Fix duplicate capture dirs",
    "> `capture-plan` · `host-a` · `opus-5-5` %%session:3f78c7aa%%",
    "> [[Claude/Sessions/capture-plan/012-3f78c7aa|session]]",
    "> Tightened the guard.",
    "> #capture-dirs",
  ].join("\n"))
})
it("omits empty project/model and tag line", () => { /* … */ })
it("time label adds date when prompt day differs", () => {
  expect(formatEntryTimeLabel(new Date(2026, 10, 17, 9, 14), new Date(2026, 10, 19))).toBe("2026-11-17 9:14 AM")
  expect(formatEntryTimeLabel(new Date(2026, 10, 19, 21, 5), new Date(2026, 10, 19))).toBe("9:05 PM")
})
it("finds block by marker even after header rename", () => { /* header edited by user */ })
it("title fallback skips callouts carrying another session's marker", () => {
  // two "[!plan]+ Same Title" blocks; first has %%session:aaaaaaaa%%
  expect(findCalloutBlock(lines, { marker: "%%session:bbbbbbbb%%", title: "Same Title" })?.start).toBe(secondStart)
})
it("title fallback without marker matches legacy unmarked block", () => { /* feature-off parity */ })
it("returns null when marker was deleted and no title given", () => { /* Review Focus 1 */ })
it("merge adds host/model to meta and inserts link+summary after meta", () => { /* exact lines */ })
it("merge is idempotent", () => { expect(mergeSessionIntoBlock(merged, blockOf(merged), entry)).toEqual(merged) })
it("insertRevisionIntoBlock appends after last > line, not after a blank line", () => { /* … */ })
it("ensureMarkerOnBlock does not add a second marker", () => { /* … */ })
```

- [ ] **Step 2: Run** `bun test journal-session.test.ts` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement** `hooks/lib/journal-session.ts`; add `export * from "./lib/journal-session.ts"` to `hooks/shared.ts`.
- [ ] **Step 4: Run** same — Expected: PASS.
- [ ] **Step 5: Commit** `feat(journal): pure session-callout find/format/merge helpers`

---

### Task 5: Session-aware callout writer + hook call sites

**Files:**
- Modify: `hooks/lib/obsidian.ts:254-321` (`updateJournalFrontmatter`, `appendOrCreateCallout`)
- Modify: `hooks/lib/text.ts:301` (`formatJournalCallout` optional marker)
- Modify: `hooks/capture-plan.ts:249` ; `hooks/capture-done.ts:206, 399, 1002`
- Test: `hooks/__tests__/shared.filesystem.test.ts` (new `describe("appendOrCreateCallout with session marker")`)

**Interfaces:**
- Consumes: Task 1 `isSessionJournalEnabled`; Task 4 `findCalloutBlock`, `insertRevisionIntoBlock`, `ensureMarkerOnBlock`, `formatSessionMarker`.
- Produces:
  - `appendOrCreateCallout(title, revision, project, source, journalPath, vaultPath, vault?, fallbackJournalPath?, sessionMarker?: string): Promise<void>` — `sessionMarker` undefined ⇒ existing code path untouched. Defined ⇒ read `journalPath` file; `findCalloutBlock({ marker, title })`; found ⇒ `ensureMarkerOnBlock` then `insertRevisionIntoBlock`, write via `createVaultNote`; not found ⇒ append `formatJournalCallout(title, project, source, revision, sessionMarker)` to `fallbackJournalPath ?? journalPath`.
  - `formatJournalCallout(title, project, source, revision, marker?: string)` — marker appended to the meta line as ` {marker}`.
  - `updateJournalFrontmatter(..., opts?: { incrementPlans?: boolean; incrementSessions?: boolean })` — `incrementSessions` (default false) bumps numeric `sessions` like `plans`.
  - Call sites pass `isSessionJournalEnabled(config) ? formatSessionMarker(shortSessionId(sessionId)) : undefined` as the new last argument (thread `sessionId` into `buildSuperpowersState`/`buildSkillState` if not already available).

- [ ] **Step 1: Write failing tests** (temp vault + CLI mock)

```ts
it("with marker, appends revision into the session's [!session] callout", async () => {
  // journal contains a session callout with %%session:3f78c7aa%%
  await appendOrCreateCallout("Plan X", "> - **10:00 AM** [[p|plan]]", "proj", "plan-mode", J, vaultDir, undefined, undefined, "%%session:3f78c7aa%%")
  expect(readJournal()).toContain("%%session:3f78c7aa%%\n> [[S|session]]\n> summary\n> - **10:00 AM** [[p|plan]]")
})
it("with marker and no match, creates [!plan] callout carrying the marker", async () => {
  expect(readJournal()).toContain("> `proj` · `plan-mode` %%session:3f78c7aa%%")
})
it("with marker, title match on unmarked legacy callout adds marker and revision", async () => { /* … */ })
it("without marker, output is identical to before", async () => { /* snapshot of legacy result */ })
it("updateJournalFrontmatter incrementSessions bumps sessions, not plans", () => { /* … */ })
```

- [ ] **Step 2: Run** `bun test shared.filesystem.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the obsidian/text changes, then wire the four call sites.
- [ ] **Step 4: Run** `bun test` (full suite — call-site changes touch capture tests) — Expected: PASS.
- [ ] **Step 5: Commit** `feat(journal): route session captures into the session's callout`

---

### Task 6: Session-doc journal fields

**Files:**
- Modify: `hooks/lib/session-doc.ts` (`UpsertSessionDocOpts`, `formatSessionFmLines` callers, `parseFrontmatterMeta`/`parseSessionDoc`, `relocateSessionDoc`)
- Test: `hooks/__tests__/session-doc.test.ts`

**Interfaces:**
- Produces:
  ```ts
  /** Journal-entry record stored in a session doc's frontmatter. */
  export interface SessionJournalFields {
    journal_entry: string     // journal vault path, no .md
    journal_title: string
    journal_summary: string
    journal_tags: string      // comma-separated, may be ""
    host: string
    first_prompt_at: string   // ISO 8601
  }
  export function parseSessionJournalFields(content: string): SessionJournalFields | null
  ```
  `UpsertSessionDocOpts.journal?: SessionJournalFields`. Rendered after `mode:` as:
  ```yaml
  journal_entry: "[[Claude/Journal/2026/11/19-Thursday|2026-11-19]]"
  journal_title: "Fix duplicate capture dirs"
  journal_summary: "Tightened the guard."
  journal_tags: "capture-dirs"
  host: "host-a"
  first_prompt_at: "2026-11-19T09:14:00.000Z"
  ```
  Double quotes inside values are replaced with `'` (same as `formatLinksYaml`). `parseSessionJournalFields` returns `null` unless `journal_entry` is present; `journal_entry` is returned as the path inside `[[…|…]]`. Existing journal fields survive every later `upsertSessionDoc` (which regenerates frontmatter) and `relocateSessionDoc`.

- [ ] **Step 1: Write failing tests**

```ts
it("upsert writes journal fields and parse reads them back", () => {
  upsertSessionDoc({ ...base, journal: fields })
  expect(parseSessionJournalFields(readDoc())).toEqual(fields)
})
it("later upsert without journal keeps existing fields", () => { /* events-only upsert */ })
it("relocate keeps journal fields", () => { /* … */ })
it("parse returns null when journal_entry absent", () => { expect(parseSessionJournalFields(docWithout)).toBeNull() })
it("quotes in summary are neutralised", () => { /* summary with " */ })
```

- [ ] **Step 2: Run** `bun test session-doc.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** same — Expected: PASS.
- [ ] **Step 5: Commit** `feat(session-doc): persist journal entry fields`

---

### Task 7: Stop-hook orchestrator + README

**Files:**
- Create: `hooks/lib/session-journal-entry.ts` (export from `hooks/shared.ts`)
- Modify: `hooks/lib/types.ts` (`ContextHint.journal_entry_written?: boolean`; add to `ContextHintPatch` pick list)
- Modify: `hooks/capture-done.ts` (call right after `cachedSessionDocPath` / `transcriptPath` are resolved, before the state gate)
- Modify: `README.md` (new "Session timeline in the journal" section: config, entry example, merge behaviour, multi-host `scan_paths`, sync-overwrite caveat)
- Test: `hooks/__tests__/session-journal-entry.test.ts`

**Interfaces:**
- Consumes: Tasks 1–6.
- Produces:
  ```ts
  /** Inputs for writing a session's journal entry from the Stop hook. */
  export interface WriteSessionJournalEntryOpts {
    sessionId: string; config: Config; project: string; cwd?: string
    sessionDocPath: string | undefined; transcriptPath: string | null
    lastAssistantMessage?: string; now?: Date
  }
  export type SessionJournalOutcome =
    "disabled" | "already-written" | "no-doc" | "pending" | "failed" | "written"
  export async function writeSessionJournalEntry(o: WriteSessionJournalEntryOpts): Promise<SessionJournalOutcome>
  ```

Order of operations (return early with the named outcome):
1. `!isSessionJournalEnabled(config)` or `isDevSessionInPluginRepo(cwd, PLUGIN_ROOT, IS_DEV_MODE)` ⇒ `"disabled"`.
2. `readContextHintFull(sessionId)?.journal_entry_written` ⇒ `"already-written"`.
3. No `sessionDocPath` or `readVaultNote` returns null ⇒ `"no-doc"`. `parseSessionJournalFields(doc)` non-null ⇒ set hint flag, `"already-written"`.
4. No `transcriptPath` ⇒ `"pending"`. `extractFirstExchange(parseTranscript(path))`; null ⇒ `"pending"`. Empty `reply` ⇒ use `lastAssistantMessage` only if the transcript has no second real prompt; still empty ⇒ `"pending"`.
5. `summarizeSession(prompt, reply)` null ⇒ `"failed"` (nothing written).
6. Build `SessionCalloutEntry`: `shortId = shortSessionId(sessionId)`, `host = resolveHostLabel`, `modelLabel = formatModelLabel(extractModel(entries), readContextHint(sessionId).context_cap)`, `timeLabel = formatEntryTimeLabel(promptAt ?? now, now)`, `journalPath = getJournalPathForDate(config, now)`.
7. Read the journal file; `findCalloutBlock({ marker })` found ⇒ `mergeSessionIntoBlock` + `createVaultNote`; else `appendToJournal("\n\n" + formatSessionCallout(e), journalPath)`.
8. `upsertSessionDoc({ …, sessionDocPath, journal: fields })`; `updateJournalFrontmatter(journalPath, { date, day, project, tags }, vault, { incrementPlans: false, incrementSessions: true })`; `upsertContextHint(sessionId, { journal_entry_written: true }, { session_enabled: true })` ⇒ `"written"`.
Any thrown error ⇒ `debugLog` + `"failed"`. capture-done logs the outcome and continues regardless.

- [ ] **Step 1: Write failing tests** (temp vault, CLI mock, `CAPTURE_PLAN_MOCK_SUMMARIZE=1`, transcript JSONL written to temp file, hint file in tmpdir cleaned up in `afterEach`)

```ts
it("first Stop writes a [!session] callout and marks the doc", async () => {
  expect(await writeSessionJournalEntry(opts)).toBe("written")
  expect(readJournal()).toContain("> [!session]+ ")
  expect(parseSessionJournalFields(readDoc())?.host).toBe("test-host")
})
it("second Stop is a no-op", async () => { await w(); expect(await w()).toBe("already-written"); expect(countCallouts()).toBe(1) })
it("survives lost hint: doc marker still prevents a duplicate", async () => { /* delete hint file between calls */ })
it("merges into an existing [!plan] callout carrying the marker", async () => {
  // journal pre-seeded with plan callout meta "> `proj` · `plan-mode` %%session:<id>%%"
  expect(readJournal()).toMatch(/plan-mode` · `test-host`.*%%session:/)
  expect(readJournal()).not.toContain("[!session]")
})
it("interrupted first turn returns pending, later Stop writes", async () => { /* reply "" then reply present */ })
it("late entry carries the prompt date in the header", async () => {
  // promptAt 2026-11-17, now 2026-11-19
  expect(readJournal()).toContain("[!session]+ 2026-11-17 ")
})
it("no session doc → no-doc, journal untouched", async () => { /* Review Focus 2 */ })
it("summariser failure → failed, doc not marked, next call retries", async () => {
  // spyOn summarizeSession → null once (module namespace spy)
})
it("feature off → disabled, no CLI calls", async () => { expect(spawnSpy).not.toHaveBeenCalled() })
it("sessions counter incremented, plans unchanged", async () => { /* frontmatter */ })
```

- [ ] **Step 2: Run** `bun test session-journal-entry.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** the module, hint key, capture-done call (`await writeSessionJournalEntry({...})` wrapped so it can't throw), README section.
- [ ] **Step 4: Run** `bun test` — Expected: full suite PASS.
- [ ] **Step 5: Commit** `feat(journal): write session timeline entry on first Stop`

---

### Task 8: `/rewrite-journal` rebuilds session entries

**Files:**
- Modify: `hooks/rewrite-journal.ts` (`rewriteJournal`, `parseExtraFrontmatter`)
- Modify: `skills/rewrite-journal/SKILL.md` (mention session entries + `scan_paths`)
- Test: `hooks/__tests__/rewrite-journal-sessions.test.ts`

**Interfaces:**
- Consumes: Task 1 `sessionScanRoots`, `isSessionJournalEnabled`; Task 4 `formatSessionCallout`, `formatSessionMarker`, `formatEntryTimeLabel`; Task 5 `appendOrCreateCallout(…, sessionMarker)`; Task 6 `parseSessionJournalFields`.
- Produces:
  ```ts
  /** A session entry to re-emit during a journal rewrite. */
  export interface SessionDayEntry extends SessionJournalFields {
    sessionDocPath: string; shortId: string; project: string; modelLabel: string
  }
  export function collectSessionEntriesForDay(vaultPath: string, config: Config, journalPath: string): SessionDayEntry[]
  ```
  Walks `<root>/<project>/*.md` for every `sessionScanRoots(config.session)` root (missing roots skipped silently), keeps docs whose `journal_entry === journalPath`, de-duplicates by `session_id`, sorts by `first_prompt_at`. `shortId`/`project`/`modelLabel` come from the doc's `session_id`, `project`, `model` + `context_window` frontmatter.

Rewrite changes (only when `isSessionJournalEnabled(config)`; otherwise unchanged):
- The "No plan directories found" early return only fires when there are also no session entries.
- `parseExtraFrontmatter` also returns `sessionShortId` from a plan/activity note's `session: "[[…|<id>]]"`.
- Phase 3 writes a merged timeline: session entries keyed by `first_prompt_at`, plan items keyed by their `datetime` (plans with no datetime keep their position after the previous item). A session item ⇒ `appendToJournal` of `formatSessionCallout` (time label against the rewritten day). A plan item whose `sessionShortId` matches an emitted session ⇒ pass `formatSessionMarker(id)` to both its plan and done `appendOrCreateCallout` calls; otherwise no marker (legacy). Accepted difference from live capture: after a rewrite, a plan-mode session shows as a `[!session]` callout containing the plan revisions rather than a `[!plan]` callout.
- Journal frontmatter: `setVaultProperty(journalPath, "sessions", String(count), "number", vault)` once.

- [ ] **Step 1: Write failing tests** (temp vault, CLI mock, `skipSummarize: true`)

```ts
it("collects entries from all scan roots, sorted by first prompt", () => {
  // docs under Claude/Win/Sessions and Claude/WSL/Sessions; config.session.path = Claude/Win/Sessions, scan_paths = [WSL]
  expect(collectSessionEntriesForDay(v, cfg, J).map((e) => e.shortId)).toEqual(["aaaaaaaa", "bbbbbbbb"])
})
it("missing root and duplicate root are harmless", () => { /* Review Focus 5 */ })
it("ignores docs whose journal_entry points at another day", () => { /* … */ })
it("rewrite emits session callouts and nests the matching plan inside", async () => {
  await rewriteJournal("2026-11-19", v, cfg, { dryRun: false, skipSummarize: true })
  const j = readJournal()
  expect(j.indexOf("%%session:aaaaaaaa%%")).toBeLessThan(j.indexOf("[[…/plan|plan]]"))
  expect(j.match(/\[!/g)?.length).toBe(2) // two sessions, plan merged
})
it("session-only day is rewritten instead of erroring", async () => { /* no plan dirs */ })
it("feature off: rewrite output unchanged", async () => { /* legacy fixture */ })
```

- [ ] **Step 2: Run** `bun test rewrite-journal-sessions.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `bun test` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(rewrite-journal): rebuild session timeline entries across scan roots`

---

### Task 9: Final verification

- [ ] **Step 1:** `bun check` — Expected: no Biome errors (fix with `bun check:fix` + manual for the rest).
- [ ] **Step 2:** `bun test` — Expected: all pass, 0 fail.
- [ ] **Step 3:** Manual smoke with `/start-dev`, a project config `[session] enabled = true, journal = true`: start a session, send one prompt, confirm one `[!session]` callout in today's journal and `journal_*` fields in the session doc; send a second prompt, confirm no new entry; run a plan-mode session and confirm a single merged callout. `/end-dev` afterwards.
- [ ] **Step 4:** Commit any fixes: `chore: lint and verification fixes`

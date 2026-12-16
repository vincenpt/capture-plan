# OpenCode Runtime Skills + Superpowers + Session-Doc Capture Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give OpenCode the three runtime skills (`config-print`, `session-print`, `session`), superpowers spec/plan capture, and session-document capture, reusing the shared `hooks/lib/` core.

**Architecture:** Pure report/toggle logic moves into `hooks/lib/` so both harnesses call it. OpenCode gets thin modules: `opencode/runtime.ts` registers the tools and skills, `opencode/superpowers.ts` writes the plan notes, and `opencode/session-target.ts` does session lookups. `opencode/index.ts` stays wiring-only and runs each session's vault work on a per-session promise chain.

**Tech Stack:** TypeScript, Bun (tests only), `bun:test`, Biome, `@opencode/plugin` ^2.5.1 (promise API), Obsidian CLI.

**Spec:** `docs/superpowers/specs/2026-12-15-opencode-runtime-skills-and-capture-design.md` (Parts 0–3, "Design review resolutions", "Builder-check resolutions").

## Global Constraints

- No `Bun.*` API and no shelling out to `bun` in `opencode/` or in any module it imports at runtime (the plugin runs under OpenCode's runtime).
- All vault mutations go through the Obsidian CLI. The OpenCode path uses the async variants: `createVaultNoteAsync`, `readVaultNoteAsync`, `getVaultPathAsync`, `nextCounterAsync`, `appendOrCreateCalloutAsync`, `updateJournalFrontmatterAsync`, `upsertSessionDocAsync`, and the new `createSessionDocAsync`.
- Code standards: no `any`, no non-null assertions, JSDoc on every export, `bun check` clean.
- Claude hook output stays byte-compatible except for two deliberate changes: the M4 user-scope toggle path (Task 2) and the session-doc gate (Task 10).
- Skill ids: `capture-plan-config-print`, `capture-plan-session-print`, `capture-plan-session`.
- Tool names: `capture_config`, `capture_session_print`, `capture_session_toggle`.
- Toggle targets: project `<dir>/.opencode/capture-plan.toml` (OpenCode) or `<dir>/.claude/capture-plan.toml` (Claude CLI); user `userGlobalConfigPath()` for both.
- Superpowers default patterns: spec `"/superpowers/specs/"`, plan `"/superpowers/plans/"` (`config.superpowers_*_pattern` overrides).
- `ctx.storage` keys: `oc-capture:<sessionID>` (existing) and `oc-sessiondoc:<sessionID>` (new).
- OpenCode shapes are the 2.5.1 shapes recorded in spec Part 0: event payload under `data`, `Session.Info.location.directory`, `Session.Info.parentID`, `write` input `{ path, content }`, and `Model.Ref` `{ id, providerID }`.
- **Plan decision (deviates from spec Part 1):** do not call `ToolEditor.namespace()`. The effective namespaced tool name is unverified (Part 0), and the skill bodies must name the tools exactly. The `capture_` prefix already scopes them. Record this in the spec in Task 4.
- **Plan decision (resolves the spec's M6 option):** the session doc emits `harness`/`oc_version` only for OpenCode, so the Claude doc stays byte-identical.

## Review Focus

1. **A superpowers session keeps working after the plan is written.** Later runs add messages but no new superpowers writes, and must not re-append a plan revision to the journal or re-count the plan. (The spec missed this. It is fixed with a write-count watermark in Task 8; the test is in Task 8.)
2. **Windows backslash paths** (`C:\repo\docs\superpowers\plans\x.md`) must match the forward-slash patterns (Task 5 test).
3. **A tool called from a session in a different project** than the plugin's location must read and write that session's config (Task 4 tests).
4. **`[session] enabled = false`** must produce no session doc and leave no `capture-plan-events-*.jsonl` in the temp dir, for both harnesses (Task 10 test).
5. **A hung Obsidian CLI** during one session's doc creation must not block another session's capture (Task 11 test).

---

### Task 1: Extract the config report into `hooks/lib/config-report.ts`

**Files:**
- Create: `hooks/lib/config-report.ts`
- Modify: `hooks/print-config.ts` (becomes a 3-line CLI wrapper)
- Test: `hooks/__tests__/config-report.test.ts`

**Interfaces:**
- Produces:
  - `interface ConfigEntry { key: string; value: unknown; source: "default" | ConfigLayer }`
  - `interface ConfigReport { options: ConfigEntry[]; configPaths: { plugin: string; user: string; project: string | null; opencode: string | null }; warnings: ConfigWarning[] }`
  - `async function buildConfigReport(directory?: string): Promise<ConfigReport>`

- [ ] **Step 1: Write the failing tests.** Use a temp project dir, and set `LOCALAPPDATA`, `HOME` and `USERPROFILE` to an empty temp dir in `beforeEach` (restore them after) so your real user config can't leak in.
  - `it("attributes a .opencode project value to the project layer")`: write `<dir>/.opencode/capture-plan.toml` with `[session]\nenabled = true`. Expect `report.options.find(o => o.key === "session.enabled")` toEqual `{ key: "session.enabled", value: true, source: "project" }`, and `report.configPaths.opencode` toBe `join(dir, ".opencode", "capture-plan.toml")`.
  - `it("reports no project paths without a directory")`: `buildConfigReport(undefined)` gives `configPaths.project` null and `configPaths.opencode` null.
- [ ] **Step 2: Run and confirm failure.** Run `bun test hooks/__tests__/config-report.test.ts`. Expected: FAIL, the module is not found.
- [ ] **Step 3: Implement `buildConfigReport`.** Move `KEYS`, `extract`, the layer walk and the `scan_paths` default fix-up out of `print-config.ts` unchanged. `directory` replaces `process.env.CLAUDE_CWD`. `print-config.ts` becomes `console.log(JSON.stringify(await buildConfigReport(process.env.CLAUDE_CWD)))`. Update the "Mirrors KEYS in print-config.ts" comment in `hooks/__tests__/_config-cascade-helpers.ts` to point at `config-report.ts`.
- [ ] **Step 4: Run the new test plus the existing subprocess cascade suites, which guard byte-compatibility.** Run `bun test hooks/__tests__/config-report.test.ts hooks/__tests__/config-cascade-*.test.ts`. Expected: all PASS.
- [ ] **Step 5: Commit.** `git commit -m "refactor(config): extract buildConfigReport for reuse by OpenCode"`

### Task 2: Shared session toggle; fix the Claude user-scope path (M4, M5)

**Files:**
- Create: `hooks/lib/session-toggle.ts`
- Modify: `hooks/set-session-enabled.ts`, `skills/session/SKILL.md`
- Test: `hooks/__tests__/session-toggle.test.ts`

**Interfaces:**
- Consumes: `setTomlValue` (`hooks/lib/toml-writer.ts`), `userGlobalConfigPath`, `loadConfig` (`hooks/lib/config.ts`), `loadToml`.
- Produces:
  - `type ToggleScope = "project" | "user"`
  - `type ProjectConfigDir = ".claude" | ".opencode"`
  - `interface SessionToggleResult { scope: ToggleScope; path: string; enabled: boolean; effective: boolean; shadowedBy?: string }`
  - `async function setSessionEnabled(opts: { scope: ToggleScope; enabled: boolean; directory: string; projectDir: ProjectConfigDir }): Promise<SessionToggleResult>`

How `shadowedBy` works: layer priority, low to high, is user → `.claude` → `.opencode`. After the write, `shadowedBy` is the path of the highest-priority layer above the written one whose file sets `[session] enabled` to a boolean. `effective` is `(await loadConfig(directory)).session.enabled ?? false`.

- [ ] **Step 1: Write the failing tests.** Isolate the user dir via env, as in Task 1.
  - `it("writes the project scope to <dir>/.opencode/capture-plan.toml")`: `projectDir: ".opencode"`, `enabled: true`. Expect `result.path` toBe `join(dir, ".opencode", "capture-plan.toml")`, the file contains `enabled = true`, `result.effective` is true, and `shadowedBy` is undefined.
  - `it("writes the user scope to the platform user config path")`: expect `result.path` toBe `join(<isolated LOCALAPPDATA>, "capture-plan", "config.toml")` on win32, else `join(<isolated HOME>, ".config", "capture-plan", "config.toml")`.
  - `it("reports a project layer that shadows a user-scope write")`: pre-write `<dir>/.claude/capture-plan.toml` with `[session]\nenabled = true`, then toggle the user scope to false. Expect `effective` true and `shadowedBy` toBe `join(dir, ".claude", "capture-plan.toml")`.
  - `it("set-session-enabled CLI writes the user scope to the same path loadConfig reads")`: spawn `bun hooks/set-session-enabled.ts user true` with the isolated env plus `CLAUDE_CWD=dir`. The JSON `path` equals the user path above.
- [ ] **Step 2: Run and confirm failure.** Run `bun test hooks/__tests__/session-toggle.test.ts`. Expected: FAIL, the module is missing, and the CLI path is `~/.config/...` on win32.
- [ ] **Step 3: Implement `setSessionEnabled`.** Rewrite `set-session-enabled.ts` to call it with `projectDir: ".claude"`, `directory: process.env.CLAUDE_CWD ?? process.cwd()`, and print the result as JSON. The new fields are additive. In `skills/session/SKILL.md`, replace the `~/.config/capture-plan/config.toml` prompt text with "user-global config (`%LOCALAPPDATA%\capture-plan\config.toml` on Windows, `~/.config/capture-plan/config.toml` elsewhere)". In step 5, add: "If `effective` differs from the target, warn that `shadowedBy` overrides it."
- [ ] **Step 4: Run and confirm success.** Run `bun test hooks/__tests__/session-toggle.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "fix(session): write user-scope toggle where loadConfig reads it; report shadowing"`

### Task 3: OpenCode session-print report

**Files:**
- Create: `hooks/lib/session-print.ts` (the shared transcript section), `opencode/session-report.ts`
- Modify: `hooks/print-session.ts` (import the moved helper; output unchanged)
- Test: `hooks/__tests__/opencode-session-report.test.ts`

**Interfaces:**
- Consumes: `collectOpenCodeCapture` (`opencode/ingest.ts`), `loadConfig`, `getProjectName`, `shortSessionId`, `formatDuration`.
- Produces:
  - `hooks/lib/session-print.ts`: `type SessionTranscriptSection` (the `transcript` object shape now in `print-session.ts`), and `function buildTranscriptSection(stats: TranscriptStats): SessionTranscriptSection` (moved verbatim).
  - `opencode/session-report.ts`:
    - `interface SessionReportContext { app: { version?: string }; session: { get(o: { sessionID: string }): Promise<unknown>; context(o: { sessionID: string }): Promise<unknown> } }`
    - `interface SessionPrintReport { session: { id: string; shortId: string; project: string; model: string; harness: "opencode"; version: string; source: "opencode"; started: string; durationHuman: string; contextCap: number | null; sessionEnabled: boolean }; events: null; transcript: SessionTranscriptSection | null; error: string | null }`
    - `async function buildSessionPrintReport(ctx: SessionReportContext, sessionID: string, directory: string): Promise<SessionPrintReport>`

- [ ] **Step 1: Write the failing tests.** Use stub `ctx` built from Part 0 shapes: a 2.5.1 user message, then an assistant message with `tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 50, write: 0 } }` and one `write` tool part. Use `session.get` returning `time.created: 1_765_000_000_000`.
  - `it("reports harness opencode with the app version and no events")`: expect `session.harness` "opencode", `session.version` "2.5.1", `session.source` "opencode", `events` null, `error` null.
  - `it("sums tokens and lists tools from the live session")`: expect `transcript.tokens` toEqual `{ input: 100, output: 20, cacheRead: 50, cacheCreate: 0, total: 170 }` and `transcript.tools` toEqual `[{ name: "write", calls: 1, errors: 0 }]`.
  - `it("returns an error report when the session cannot be read")`: `context` rejects. Expect `error` to be a non-empty string and `transcript` null.
- [ ] **Step 2: Run and confirm failure.** Run `bun test hooks/__tests__/opencode-session-report.test.ts`. Expected: FAIL, the module is missing.
- [ ] **Step 3: Implement.** Move `buildTranscriptSection` and its type into `hooks/lib/session-print.ts`, and have `print-session.ts` import them. Then implement `buildSessionPrintReport`. `started` is `Session.Info.time.created` as ISO. `model` is the capture's `stats.model`. `contextCap` is `config.context_cap ?? null`.
- [ ] **Step 4: Run the new test plus the full suite (Claude session-print output must not change).** Run `bun test`. Expected: all PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(opencode): session-print report built from the live session"`

### Task 4: Register the runtime tools and skills

**Files:**
- Create: `opencode/session-target.ts`, `opencode/runtime.ts`, `opencode/skills/capture-plan-config-print.md`, `opencode/skills/capture-plan-session-print.md`, `opencode/skills/capture-plan-session.md`
- Modify: `opencode/index.ts` (move `resolveSessionTarget` out; call `registerRuntime` in `setup`), `docs/opencode-install.md`, spec Part 1 (note the namespace decision)
- Test: `hooks/__tests__/opencode-runtime.test.ts`

**Interfaces:**
- Consumes: `buildConfigReport` (Task 1), `setSessionEnabled` (Task 2), `buildSessionPrintReport` (Task 3).
- Produces:
  - `opencode/session-target.ts`: `interface SessionTarget { isChild: boolean; directory: string | null }` and `async function resolveSessionTarget(ctx: { session: { get(o: { sessionID: string }): Promise<unknown> } }, sessionID: string): Promise<SessionTarget>` (moved unchanged from `index.ts`).
  - `opencode/runtime.ts`:
    - `interface RuntimeContext` (`app`, `location`, `session.get/context`, `tool.transform`, `skill.transform`, structurally typed)
    - `async function registerRuntime(ctx: RuntimeContext): Promise<void>`

Tools: each `ToolEditor.add({ name, description, input: <JSON Schema>, execute })`. `execute(input, toolCtx)` resolves the directory as `resolveSessionTarget(ctx, toolCtx.sessionID).directory ?? ctx.location.directory` and returns `{ content: JSON.stringify(result) }`.
- `capture_config`: input `{ type: "object", properties: {} }`. Returns `buildConfigReport(dir)`.
- `capture_session_print`: input `{}`. Returns `buildSessionPrintReport(ctx, sessionID, dir)`.
- `capture_session_toggle`: input `{ scope: enum ["project","user"], enabled: boolean }`, both required. Calls `setSessionEnabled({ ..., projectDir: ".opencode" })`.

Skills: `SkillEditor.add({ id, name: id, description, path, content })`. `path` is the absolute path of the `.md` file (`fileURLToPath(new URL("./skills/<id>.md", import.meta.url))`), and `content` is that file read at registration. The `.md` files are body-only (no frontmatter). The bodies follow spec Part 1's "Skills" bullets: name the tool, render the tables, `@capture-plan-session on|off` argument handling, the shadowing warning, and the timing note.

- [ ] **Step 1: Write the failing tests.** Use a fake `ctx` whose `tool.transform(cb)` / `skill.transform(cb)` call `cb(editor)` with editors that record `add` calls. `session.get` maps `ses_x` to `{ location: { directory: <tempDir> }, ... }` (the Part 0 `SessionInfo` shape), and `location.directory` is `/plugin-dir`.
  - `it("registers the three capture tools")`: recorded tool names toEqual `["capture_config", "capture_session_print", "capture_session_toggle"]`.
  - `it("registers the three prefixed skills with readable bodies")`: ids toEqual the three skill ids, every `path` exists on disk, and every `content` is non-empty and mentions its tool name.
  - `it("capture_config reads the invoking session's project, not the plugin location")`: execute with `{ sessionID: "ses_x" }`. The parsed `configPaths.opencode` toBe `join(tempDir, ".opencode", "capture-plan.toml")`.
  - `it("capture_session_toggle writes the session project's .opencode file")`: execute `{ scope: "project", enabled: true }`. The file `join(tempDir, ".opencode", "capture-plan.toml")` contains `enabled = true`.
  - Add to `opencode-plugin.test.ts`: `it("registers the runtime tools and skills during setup")`. The stub ctx gains recording `tool.transform` / `skill.transform`; assert 3 tools and 3 skills were added.
- [ ] **Step 2: Run and confirm failure.** Run `bun test hooks/__tests__/opencode-runtime.test.ts hooks/__tests__/opencode-plugin.test.ts`. Expected: FAIL, the module is missing and setup registers nothing.
- [ ] **Step 3: Implement.** Write `session-target.ts` and `runtime.ts`, and the three skill bodies. In `index.ts` `setup`, `await registerRuntime(ctx)` inside try/catch, logging `[capture-plan] runtime registration failed:` on error (capture must still start). In `docs/opencode-install.md`, add a "Skills" section with the `@capture-plan-…` usage and remove the runtime-skills line from limitations. In the spec's Part 1 "Register the three tools under a namespace" sentence, note that the namespace is deferred until the effective tool name is verified.
- [ ] **Step 4: Run and confirm success.** Run `bun test hooks/__tests__/opencode-runtime.test.ts hooks/__tests__/opencode-plugin.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(opencode): register config-print, session-print and session skills"`

### Task 5: Detect superpowers writes in OpenCode sessions

**Files:**
- Modify: `hooks/transcript.ts` (export the title derivation), `opencode/ingest.ts`
- Test: `hooks/__tests__/opencode-ingest.test.ts`

**Interfaces:**
- Produces:
  - `hooks/transcript.ts`: `function superpowersWriteTitle(filePath: string, content: string): string`. This is the existing logic from `findSuperpowersWrites` (first `# ` heading, else the filename minus `.md` and a leading `YYYY-MM-DD-`); `findSuperpowersWrites` now calls it.
  - `opencode/ingest.ts`: `function findOpenCodeSuperpowersWrites(messages: readonly OpenCodeMessage[], specPattern?: string, planPattern?: string): SuperpowersWrite[]`. `write` tool parts only. The path (from `toolFilePath`) has `\` replaced by `/` before matching; plan is checked before spec. `content` must be a string. `index` is the message index, and `filePath` keeps the original (unnormalized) path.

- [ ] **Step 1: Write the failing tests.** Use the existing `v2User` / `v2Assistant` / `v2Tool` fixtures.
  - `it("classifies a write to a Windows superpowers plan path")`: `v2Tool("write", { path: "C:\\repo\\docs\\superpowers\\plans\\2026-12-16-cache-ttl.md", content: "# Cache TTL Plan\n\nSteps..." })` gives `[{ index: 1, type: "plan", filePath: "C:\\repo\\docs\\superpowers\\plans\\2026-12-16-cache-ttl.md", title: "Cache TTL Plan", content: "# Cache TTL Plan\n\nSteps..." }]`.
  - `it("ignores edits to a superpowers plan (executing a plan is not writing one)")`: `v2Tool("edit", { path: ".../superpowers/plans/x.md", oldString: "- [ ]", newString: "- [x]" })` gives `[]`.
  - `it("classifies spec writes and titles them from the filename when there is no heading")`: path `/r/docs/superpowers/specs/2026-12-15-design.md`, content `"no heading"` gives `type: "spec"`, `title: "design"`.
  - `it("honours configured patterns")`: patterns `"/my/specs/"`, `"/my/plans/"` match `/r/my/plans/p.md`.
- [ ] **Step 2: Run and confirm failure.** Run `bun test hooks/__tests__/opencode-ingest.test.ts`. Expected: FAIL, the export is missing.
- [ ] **Step 3: Implement both functions.**
- [ ] **Step 4: Run and confirm success.** Run `bun test hooks/__tests__/opencode-ingest.test.ts hooks/__tests__/transcript-extraction.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(opencode): detect superpowers spec/plan writes"`

### Task 6: Write superpowers plan/spec notes for OpenCode

**Files:**
- Create: `opencode/superpowers.ts`
- Test: `hooks/__tests__/opencode-superpowers.test.ts`

**Interfaces:**
- Consumes: `SuperpowersWrite` (Task 5); `summarizeWithClaude` (an OpenCode summarizer seam); `PLAN_SYSTEM_PROMPT`; text helpers (`extractTitle`, `stripTitleLine`, `toSlug`, `padCounter`, `formatTagsYaml`, `formatSessionYaml`, `formatJournalRevision`, `formatModelLabel`, `shortSessionId`); `formatProvenanceYaml` / `getHarnessInfo`; `isSessionJournalEnabled` / `formatSessionMarker`; async CLI helpers.
- Produces:
  - `interface OpenCodeSuperpowersInput { sessionId: string; writes: SuperpowersWrite[]; config: Config; project: string; reuse?: { planDir: string; title: string }; sessionDocPath?: string }`
  - `async function writeOpenCodeSuperpowersPlan(input: OpenCodeSuperpowersInput): Promise<SessionState | null>`. Returns `source: "superpowers"`, `harness: "opencode"`, `oc_version` from `getHarnessInfo()`. Returns null when the primary content is under 20 characters or the plan-note create fails.

Mirror `buildSuperpowersState` in `hooks/capture-done.ts`, lines 97–260:
- the primary write is the last plan write, else the last write;
- `plan.md` frontmatter and body;
- `spec.md` sibling with a `plan:` link;
- `"superpowers"` callout revision `"plan"`;
- `updateJournalFrontmatterAsync(..., { incrementPlans: !reuse })`.

There are no planning stats: omit the `model` line, and use an empty model label in the revision.

- [ ] **Step 1: Write the failing tests.** `spyOn` the `obsidian.ts` / `obsidian-async.ts` exports (`createVaultNoteAsync` resolves `{ success: true, ... }`, `nextCounterAsync` resolves `3`, `getVaultPathAsync` resolves `"/vault"`, `appendOrCreateCalloutAsync` and `updateJournalFrontmatterAsync` resolve), plus `spawn.runCommandSync`. Register a summarizer returning `{ summary: "S", tags: "a,b" }`.
  - `it("writes plan.md with superpowers source and opencode provenance")`: with a plan write and a spec write, the first `createVaultNoteAsync` path ends with `/003-cache-ttl-plan/plan` and its content contains `source: superpowers`, `harness: opencode` and `spec_file: "C:/repo/docs/superpowers/plans/2026-12-16-cache-ttl.md"`. The `spec_file` value is the write's path with `\` replaced by `/`: inside a YAML double-quoted string a raw Windows path turns `\r`, `\d` and similar into escape sequences and corrupts the frontmatter.
  - `it("writes the spec as a sibling linked to the plan")`: the second create path ends with `/spec`, and its content contains `type: spec` and `plan: "[[`.
  - `it("counts the plan once when fresh and never on reuse")`: `incrementPlans` is true without `reuse`, and false with `reuse: { planDir: "Claude/Plans/x/001-old", title: "Old" }`. With reuse, the plan path starts with `Claude/Plans/x/001-old/` and `nextCounterAsync` is not called.
  - `it("never uses the blocking CLI")`: `runCommandSync` is not called.
  - `it("returns null for an empty plan")`: content `"# T"` gives null, and no create call.
- [ ] **Step 2: Run and confirm failure.** Run `bun test hooks/__tests__/opencode-superpowers.test.ts`. Expected: FAIL, the module is missing.
- [ ] **Step 3: Implement `writeOpenCodeSuperpowersPlan`.**
- [ ] **Step 4: Run and confirm success.** Run `bun test hooks/__tests__/opencode-superpowers.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(opencode): write superpowers plan/spec notes"`

### Task 7: Choose async CLI by harness, note shape by source (resolution #1)

**Files:**
- Modify: `hooks/lib/execution-capture.ts`
- Test: `hooks/__tests__/execution-capture.test.ts`

**Interfaces:**
- Consumes/Produces: no signature change. Every async/sync selector (summary, skill notes, tools-stats, agent files, tools-log, callout, journal frontmatter, session-doc upsert, state delete) keys on `state.harness === "opencode"`. The summary `plan:` link and the session-doc `plans`/`activities` back-links still key on `state.source`.

- [ ] **Step 1: Write the failing test.** Use the file's existing `runCommandSync` / `runCommand` spies.
  - `it("uses the async CLI for an OpenCode superpowers capture and links the plan")`: a state with `source: "superpowers"`, `harness: "opencode"`, `oc_version: "2.5.1"`. Expect `runCommandSync` not called, and the summary create content to contain `plan: "[[<plan_dir>/plan|`.
- [ ] **Step 2: Run and confirm failure.** Run `bun test hooks/__tests__/execution-capture.test.ts`. Expected: FAIL, the sync CLI is used.
- [ ] **Step 3: Switch the selectors to `state.harness === "opencode"`.**
- [ ] **Step 4: Run and confirm success.** Run `bun test hooks/__tests__/execution-capture.test.ts hooks/__tests__/opencode-capture.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "refactor(capture): select async CLI by harness, note shape by source"`

### Task 8: Route OpenCode captures through superpowers when detected

**Files:**
- Modify: `opencode/capture.ts`, `docs/opencode-install.md`, spec Part 2 (add a write-count watermark note)
- Test: `hooks/__tests__/opencode-capture.test.ts`

**Interfaces:**
- Consumes: `findOpenCodeSuperpowersWrites` (Task 5), `writeOpenCodeSuperpowersPlan` (Task 6).
- Produces:
  - The storage record becomes `{ messageCount: number; planDir?: string; title?: string; kind?: "opencode" | "superpowers"; spWriteCount?: number }`.
  - `BuildOpencodeStateOptions` gains `source?: "opencode" | "superpowers"` (default `"opencode"`).

Flow in `onSessionIdle`, after the existing watermark check:

```
writes = findOpenCodeSuperpowersWrites(messages, config.superpowers_spec_pattern, config.superpowers_plan_pattern)
reuse  = stored?.planDir ? { planDir, title } : undefined
if writes.length > (stored?.spWriteCount ?? 0):
    state = writeOpenCodeSuperpowersPlan({ ..., reuse })      // fresh or morph-in-place (#5)
    if state === null: fall through to the opencode path below
    kind = "superpowers"
elif stored?.kind === "superpowers":
    state = buildOpencodeState({ ..., reuse, source: "superpowers" })   // no plan rewrite, no callout
else:
    state = buildOpencodeState({ ..., reuse })                          // unchanged opencode path
incrementPlans = kind === "opencode" && (stored?.messageCount ?? 0) === 0   // M2 rule
```

On success, store `{ messageCount, planDir, title, kind, spWriteCount: writes.length }`. On summary failure, keep the existing pin behavior and also keep `kind`/`spWriteCount`.

- [ ] **Step 1: Write the failing tests.** Use the existing stub `makePluginStub`, and spies on `writeOpenCodeSuperpowersPlan` (module spy) and `updateJournalFrontmatterAsync`.
  - `it("captures a superpowers plan write as plan + summary in one directory")`: messages = user, then assistant with `write` `{ path: "C:\\repo\\docs\\superpowers\\plans\\2026-12-16-x.md", content: "# X Plan\n\nBody long enough." }` plus an `edit`. The superpowers writer is called once without `reuse`. The stored record has `kind` "superpowers" and `spWriteCount` 1. The summary content contains `plan: "[[`.
  - `it("morphs an earlier opencode capture in place when a plan is written later")`: first capture with no writes (stored `kind` "opencode", `planDir` P). Then add messages including the plan write. The writer is called with `reuse.planDir === P`, and every `incrementPlans` across both captures after the first is false.
  - `it("does not rewrite the plan or re-append its callout on later runs")`: after the superpowers capture, add messages with no new writes. The writer is not called again, the summary is rewritten, and `spWriteCount` stays 1.
  - `it("treats edit-only changes to a plan file as an ordinary capture")`: only `edit` on the plan path. The writer is not called, and the stored `kind` is "opencode".
- [ ] **Step 2: Run and confirm failure.** Run `bun test hooks/__tests__/opencode-capture.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the flow.** Remove the superpowers line from the limitations in `docs/opencode-install.md`. In spec Part 2, add a bullet: "Re-runs without new superpowers writes reuse the state as `source: superpowers` without rewriting the plan (`spWriteCount` watermark), mirroring Claude's `decideRecapture`."
- [ ] **Step 4: Run and confirm success.** Run `bun test hooks/__tests__/opencode-capture.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(opencode): capture superpowers specs and plans"`

### Task 9: Session-doc harness provenance + `createSessionDocAsync` (M6)

**Files:**
- Modify: `hooks/lib/session-doc.ts`
- Test: `hooks/__tests__/session-doc.test.ts`

**Interfaces:**
- Produces:
  - `CreateSessionDocOpts` gains `harness?: "claude" | "opencode"` and `ocVersion?: string`. The private `SessionFmFields` and the parsed doc carry the same fields.
  - `formatSessionFmLines` emits `harness: opencode` then `oc_version: "<v>"` (in place of `cc_version`) only when `harness === "opencode"`. Claude output is unchanged.
  - The parser reads `harness` and `oc_version`; `upsertSessionDoc`, `upsertSessionDocAsync` and relocation carry them through.
  - `async function createSessionDocAsync(opts: CreateSessionDocOpts): Promise<string | null>`. This is the async mirror of `createSessionDoc`: `resolveSessionDocPathAsync`, then `readVaultNoteAsync` (exists ⇒ null), then `createVaultNoteAsync`.

- [ ] **Step 1: Write the failing tests.** Spy on the async obsidian exports, capturing the created content.
  - `it("creates an OpenCode session doc with harness, oc_version and a start event")`: opts `{ sessionId: "ses_abc", started: "2026-12-16T21:14:17.000Z", model: "openrouter/anthropic/claude-opus-4-6", harness: "opencode", ocVersion: "2.5.1", ... }`. The content contains `harness: opencode` and `oc_version: "2.5.1"`, does not contain `cc_version`, and contains `started: "2026-12-16T21:14:17.000Z"` and the start-event heading the sync version writes.
  - `it("returns null without writing when the doc already exists")`: `readVaultNoteAsync` resolves existing text. Result null, and no create call.
  - `it("keeps oc_version and harness through an async upsert")`: `readVaultNoteAsync` returns a doc created above. The upsert content still contains both lines.
  - `it("leaves Claude session docs byte-identical")`: `createSessionDoc` with `ccVersion: "2.1.0"` and no harness. The content has no `harness:` line.
- [ ] **Step 2: Run and confirm failure.** Run `bun test hooks/__tests__/session-doc.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run and confirm success.** Run `bun test hooks/__tests__/session-doc.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat(session-doc): harness provenance and async create"`

### Task 10: Gate session-doc output on `session.enabled` (#6, M3)

**Files:**
- Modify: `hooks/lib/execution-capture.ts`
- Test: `hooks/__tests__/execution-capture.test.ts`

**Interfaces:**
- Consumes/Produces: no signature change. `appendEvent(stop)`, `readAndClearEvents` and the upsert run only when `config.session.enabled === true`.

- [ ] **Step 1: Write the failing tests.**
  - `it("writes no session doc and leaves no event buffer when sessions are disabled")`: `config.session.enabled = false`. No CLI call's args contain the session path (`Claude/Sessions`), and `existsSync(join(tmpdir(), "capture-plan-events-<sessionId>.jsonl"))` is false.
  - `it("upserts the session doc when sessions are enabled")`: `enabled = true`. A create call targets the session path.
- [ ] **Step 2: Run and confirm failure.** Run `bun test hooks/__tests__/execution-capture.test.ts`. Expected: the disabled case FAILs.
- [ ] **Step 3: Wrap the three calls in the gate.**
- [ ] **Step 4: Run the full suite (the Claude path is affected).** Run `bun test`. Expected: all PASS. Any Claude test that relied on the ungated doc must be updated to enable sessions explicitly, and named in the commit body.
- [ ] **Step 5: Commit.** `git commit -m "fix(capture): honour session.enabled for session docs and event buffers"`

### Task 11: Session docs for OpenCode — per-session chain, create at `session.created`, lazy fallback (H3, #7)

**Files:**
- Modify: `opencode/index.ts`, `opencode/capture.ts`, `docs/opencode-install.md`, spec Part 3 (status)
- Test: `hooks/__tests__/opencode-plugin.test.ts`, `hooks/__tests__/opencode-capture.test.ts`

**Interfaces:**
- Consumes: `createSessionDocAsync` (Task 9).
- Produces (module-private in `index.ts`): `enqueueForSession(sessionID: string, task: () => Promise<void>): void`. It chains onto `Map<string, Promise<void>>`, logs task errors (`[capture-plan] session task failed:`), and deletes the entry when the chain tail settles. The event loop enqueues and never awaits vault work.

`session.created` handling:
- Skip it when `data.parentID` is set.
- Otherwise, `dir = data.location.directory`, `config = loadConfig(dir)`, and when `config.session.enabled === true`, enqueue `createSessionDocAsync({ sessionId, session: config.session, vault: config.vault, project: getProjectName(dir, config.project_name), started: new Date(event.created).toISOString(), model: data.model ? \`${providerID}/${id}\` : undefined, harness: "opencode", ocVersion: data.version })`.
- Store a returned path under `oc-sessiondoc:<sessionID>`.
- `syncBasesOnce` is unchanged.

`onSessionIdle`:
- When `config.session.enabled === true`, read `oc-sessiondoc:<id>`. If it's absent, create lazily (`started` = earliest message time, else now) and store a non-null result.
- Pass the path as `sessionDocPath` to both writers. When disabled, pass `undefined`.

- [ ] **Step 1: Write the failing tests.** In `opencode-plugin.test.ts`, spy `createSessionDocAsync` and set `config.session.enabled` per test. After each push, `await new Promise((r) => setTimeout(r, 0))`.
  - `it("creates the session doc on session.created when sessions are enabled")`: an envelope `session.created` with `data: { sessionID: "ses_a", location: { directory: "/proj/session-a" }, model: { id: "anthropic/claude-opus-4-6", providerID: "openrouter" }, version: "2.5.1", projectID: "prj", slug: "s" }`, `created: 1_765_000_002_000`. Called with `harness: "opencode"`, `ocVersion: "2.5.1"`, `started: "2025-12-06T05:46:42.000Z"` (`created` 1_765_000_002_000 converted by hand), and `model: "openrouter/anthropic/claude-opus-4-6"`.
  - `it("creates no session doc for child sessions or when disabled")`: `parentID` set, or `enabled` false. Not called.
  - `it("a hung doc creation does not block another session's capture")`: `createSessionDocAsync` returns a never-settling promise for `ses_a`. Then push a `succeeded` envelope for `ses_b`. `contextCalls` includes `ses_b`.
  - `it("runs a session's capture only after its doc creation settles")`: a deferred `createSessionDocAsync` for `ses_a`, then push `succeeded` for `ses_a`. `contextCalls` excludes `ses_a` until the deferred resolves, and includes it afterwards.
  - In `opencode-capture.test.ts`, `it("passes the stored session doc path when enabled and creates one lazily when missing")`: with `enabled = true` and an empty storage, the lazy `createSessionDocAsync` is called and `oc-sessiondoc:<id>` is stored. With a stored path, the summary's session YAML references it.
- [ ] **Step 2: Run and confirm failure.** Run `bun test hooks/__tests__/opencode-plugin.test.ts hooks/__tests__/opencode-capture.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** Remove the session-documents line from the limitations in `docs/opencode-install.md`. Mark spec Parts 1–3 "implemented 2026-12-16; live verification pending".
- [ ] **Step 4: Run the full suite and lint.** Run `bun test && bun check`. Expected: all PASS, and `Checked … No fixes applied.`
- [ ] **Step 5: Commit.** `git commit -m "feat(opencode): session documents with per-session serialization"`

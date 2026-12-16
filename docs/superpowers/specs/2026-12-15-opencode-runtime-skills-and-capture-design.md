# OpenCode Runtime Skills + Capture Completion — Design

Date: 2026-12-15
Status: implemented 2026-12-16; live verification pending

## Intent & why

The OpenCode support in this plugin captures OpenCode sessions into the same Obsidian
vault as the Claude Code hooks, but it was shipped incomplete. Two things are currently
absent that should not be:

1. The three **runtime skills** the plugin distributes under `skills/` have no OpenCode
   equivalent, so an OpenCode user cannot `config-print` their effective config,
   `session-print` the live session, or `session` toggle capture.
2. The OpenCode capture path drops **superpowers spec/plan notes** and **session docs**.
   Only *plan-mode* capture (the `plan.md` produced from `ExitPlanMode`) was an accepted
   omission — OpenCode has no plan mode. Dropping specs and session docs is a bug, because
   neither depends on plan mode.

This design specifies how to close both gaps in a single pass, reusing the shared
`hooks/lib/` core rather than reimplementing capture logic, and — consistent with the
OpenCode plugin's stated promise — without requiring a Bun runtime.

## Goals

- Ship `config-print`, `session-print`, and `session` as **real OpenCode skills**,
  registered by the plugin via `ctx.skill.transform`, backed by plugin tools registered
  via `ctx.tool.transform` that run the shared core in-process.
- Restore **superpowers spec/plan capture** for OpenCode: a session that *writes* (whole-file
  `write`, not `edit`/`patch`) files matching `superpowers_spec_pattern` /
  `superpowers_plan_pattern` produces `source: superpowers` notes (`plan.md` + sibling
  `spec.md`) and a journal callout. Note shape matches the Claude path; the planning-phase
  stats/log columns are deferred (resolution #4), so this is not full output parity yet.
- Restore **session-doc capture** for OpenCode: a session doc is created at session start
  and enriched at idle with back-links and a stop event, gated on `[session] enabled`.

## Non-goals

- Plan-mode capture for OpenCode (no `ExitPlanMode`; remains out of scope).
- Skill *activity* notes (`activity.md`) for skill-only OpenCode sessions. The OpenCode
  ingestion already surfaces `skillNames`, but producing `source: skill` activity notes is
  separate from this work and stays out of scope for this pass.
- Subagent/`agents/` notes for OpenCode. OpenCode subagent detection is not implemented in
  `ingest.ts` (it reports `subagentCount: 0`); that is a separate gap and stays out of scope.
- Full Claude-parity session-doc event mirroring (per-prompt/compaction/subagent entries).
  See Approaches — Fork 2.
- The session *timeline journal entry* (`[session] journal`, `writeSessionJournalEntry`).
  This is adjacent but separate; `[session] journal` remains a Claude-only feature for now.
- Publishing the npm package or resolving the local-checkout-only install. Out of scope.

## Anti-goals

- Do **not** reintroduce a Bun dependency into the OpenCode path. Tools must call the
  shared core in-process; nothing may shell out to `bun`.
- Do **not** rewrite the existing `skills/*/SKILL.md` files as OpenCode skills verbatim —
  their bodies reference `${CLAUDE_PLUGIN_ROOT}` and `bun`, which are meaningless under
  OpenCode. The OpenCode skill bodies are rewritten.
- Do **not** regress the Claude Code path. Any shared-core refactor must keep the Claude
  hooks byte-for-byte-compatible in their output.

## Constraints

- **Runtime is Node, not Bun, in OpenCode.** The server plugin runs under OpenCode's Node
  runtime and prefers the async CLI variants (`createVaultNoteAsync`, `upsertSessionDocAsync`,
  `getVaultPathAsync`, `appendOrCreateCalloutAsync`, `updateJournalFrontmatterAsync`) to
  avoid blocking the event loop. New OpenCode code must follow that, not the sync
  `spawnSync`-based functions the Claude hooks use directly.
- **All vault writes go through the Obsidian CLI** (`runObsidian` in `hooks/lib/obsidian.ts`).
  No `node:fs` writes to vault paths (reads are fine).
- **Config cascade** (highest priority first):
  1. `$PROJECT/.claude/capture-plan.toml`, then `$PROJECT/.opencode/capture-plan.toml`
     (`.opencode` wins per key when both set the same key).
  2. `~/.config/capture-plan/config.toml` (user global; platform-resolved by
     `getUserConfigDir()` in `hooks/lib/config.ts`).
  3. `capture-plan.toml` (plugin default).
  The `/session` toggle's project scope must target `.opencode/capture-plan.toml`, not
  `.claude/`.
- **Code standards** (from `CLAUDE.md`): no `any`, no non-null assertions, JSDoc on every
  export, `bun check` clean.
- The OpenCode message shape is only defensively pinned (see `opencode/ingest.ts`); reads
  must stay structurally guarded, never cast to a fixed type.

## Current state (what exists today)

- `opencode/index.ts` — thin server entrypoint. Subscribes to `session.idle`,
  `session.execution.succeeded`, and `session.created`; `session.created` currently only
  re-checks the managed Bases (`syncBasesOnce`), never creates a session doc.
- `opencode/capture.ts` — `onSessionIdle` ingests messages via `collectOpenCodeCapture`,
  builds an `source: "opencode"` state via `buildOpencodeState`, and calls
  `writeExecutionCapture` with `planStats: null`, `toolLogPlan: null`,
  `skillInvocations: []`, `sessionDocPath: undefined`. Idempotency lives in `ctx.storage`
  under `oc-capture:<sessionID>`.
- `opencode/ingest.ts` — `collectOpenCodeCapture` returns `{ firstPrompt, lastReply,
  narrativeText, filesChanged, stats, toolLog, skillNames }`. It extracts `filesChanged`
  from `edit`/`write`/`patch` input paths (`file_path` / `path` / `filePath` via
  `toolFilePath`) and discards the rest of the input — including the `content` that a
  `write` input carries, exactly as Claude's `Write` input does. It does not classify
  superpowers writes. (A `patch` whose input carries only `patchText`, with paths in its
  headers, yields no `filesChanged` entry today.)
- `hooks/lib/execution-capture.ts` — `writeExecutionCapture` is already harness-agnostic,
  with `source === "opencode"` branches for the async CLI calls, and already upserts a
  session doc (passing `session: config.session` and `sessionDocPath`).
- `hooks/lib/session-doc.ts` — `createSessionDoc` (sync only, adds a `start` event +
  `started`/`model` frontmatter) and `upsertSessionDoc` / `upsertSessionDocAsync`
  (create-or-update, merge links + events). The Claude path calls `createSessionDoc` from
  `capture-session-start.ts` (SessionStart hook) and upserts from `capture-done.ts`.
- `hooks/print-config.ts`, `hooks/print-session.ts`, `hooks/print-session-config.ts`,
  `hooks/set-session-enabled.ts` — the four CLI entrypoints the three skills wrap.
  `print-config.ts` contains the per-key provenance walk but does not currently export a
  reusable function; `print-session.ts` is Claude-transcript-bound; `set-session-enabled.ts`
  hardcodes the project target as `.claude/capture-plan.toml`.

## Approaches

### Overall shape (decided)

Layer onto the shared core. The plugin already imports `hooks/lib/*`; the work is wiring,
not new capture algorithms. The alternative — porting the script bodies that shell out to
`bun ${CLAUDE_PLUGIN_ROOT}/hooks/*.ts` — was dropped because it reintroduces Bun and depends
on Claude transcript files that do not exist under OpenCode.

Tool-backed skills: each skill is a thin instruction body that tells the model to call a
plugin tool, which returns structured JSON the model renders. This mirrors the existing
skill architecture (CLI returns JSON; skill describes rendering) while moving the "run a
script" step in-process.

### Fork 1 — superpowers spec/plan capture source (decided: B)

- **(A) Reuse the Claude superpowers pipeline wholesale** — map OpenCode messages to
  `TranscriptEntry[]`, then call `findSuperpowersWrites` + `buildSuperpowersState`
  (both in `hooks/transcript.ts` / `hooks/capture-done.ts`). Maximum output parity, but
  requires the fragile message→transcript-entry adapter and couples the plugin to the
  Claude Stop-hook types (`StopPayload`, context hint, transcript path).
- **(B) OpenCode-native detection (chosen)** — extend `ingest.ts` to classify superpowers
  writes from the flat tool list: `write` tool calls only (mirroring Claude, which counts
  only `Write`), whose path matches `superpowers_spec_pattern` / `superpowers_plan_pattern`,
  taking the content from the `write` input itself. Write `source: superpowers` notes via a
  new `opencode/`-native writer that reuses the shared `lib/` leaf helpers. Surgical, fits
  the existing neutral pipeline, no transcript-entry dependency.

Why `write` only, and why input content rather than a disk read (review H1/H2):
- `edit`/`patch` on a plan file is what *executing* a plan looks like (superpowers
  executing-plans ticks checkboxes). Counting those would turn every execution session into
  a superpowers capture and rebuild/duplicate `plan.md`. Claude's detector ignores `Edit`
  for the same reason.
- The `write` input already carries the bytes written, so no disk read is needed: no
  working-directory resolution, no "file as it is at idle" drift (ticked checkboxes,
  deleted/moved files), and the captured content is exactly what the session wrote.

### Fork 2 — session-doc depth (decided: B)

- **(A) Full event mirroring** — subscribe to OpenCode per-message/compaction events to
  reproduce the Claude `Events` section (prompts, compactions, subagents).
- **(B) Start + done (chosen)** — on `session.created`, call a `createSessionDoc`
  equivalent (gated on `session.enabled`) and record the path; on `session.idle`, pass that
  path into `writeExecutionCapture`, which already upserts the stop event + back-links.
  Correct gating and start metadata, with rich mid-session events deferrable.

## Design

### Part 0 — SDK verification spike (done 2026-12-16, review M1)

`@opencode/plugin` is not installed in this repo; the tests replace it with a mock
(`hooks/__tests__/opencode-plugin.test.ts`). The spike read the published type declarations
of `@opencode/plugin`, `@opencode/schema` and `@opencode/client` **2.5.1** (the installed
OpenCode is v2.5.1). It cross-checked them against real recorded sessions in the local
OpenCode store (`~/.local/share/opencode/opencode.db`, opened read-only: 53 sessions, ~2,200
tool parts).

**Confirmed:**

- **Registration.** `ctx.skill.transform(cb)` and `ctx.tool.transform(cb)` exist (each
  returns `Promise<Registration>`). The callback receives an editor with
  `list/get/add/update/remove`; `ToolEditor` also has `namespace({ name, description })`.
- **`Skill.Info`** is `{ id, name, description?, autoinvoke?, path: AbsolutePath, content }`.
  `path` is required, so an inline skill still needs an absolute path (use the plugin's own
  directory, e.g. `<plugin>/skills/<id>/SKILL.md`; the body comes from `content`).
- **Skill ids are global and not namespaced per plugin.** Real sessions show the superpowers
  plugin's skills as bare `writing-plans`, `brainstorming`, … ⇒ use prefixed ids
  (`capture-plan-config-print`, `capture-plan-session-print`, `capture-plan-session`).
- **`@<skill-id>` invocation.** User messages carry
  `skills: [{ id, name, text, mention: { text: "@change-description" } }]`, and the `skill`
  tool input is `{ id }`.
- **Tool context.** `Tool.Context` carries `sessionID`, `agent`, `messageID` ⇒ tools resolve
  the invoking session via `ctx.session.get({ sessionID })`.
- **`Session.Info`** (from `ctx.session.get`): `location: { directory, workspaceID? }`,
  `subpath?`, `parentID?`, `model?: { id, providerID, variant? }`, `tokens`,
  `time.{created, busy, idle}`. The session's directory is `location.directory`.
- **Event envelope.** Every event is
  `{ id, created, metadata?, type, location?: { directory }, data: { … } }`. **The payload
  is under `data`**, never top-level or `properties`.
- **`session.created`** `data`: `sessionID, projectID, location: { directory }, subpath?,
  parentID?, slug, title?, agent?, model?, version`. The start time is the envelope's
  `created`. This satisfies resolution #7: the doc can be created at `created`.
- **`session.idle`** is **deprecated** (ephemeral) and carries only `data.sessionID`.
  **`session.execution.succeeded`** carries only `data.sessionID`. Neither carries a directory.
- **`session.context({ sessionID })`** returns `SessionMessageInfo[]`, a union discriminated
  by `type` (`user`, `assistant`, `skill`, `synthetic`, `compaction`, `idle`, …).
  - Assistant messages: `content: [text | reasoning | tool]`, `model: { id, providerID }`,
    `tokens?: { input, output, reasoning, cache: { read, write } }`.
  - Tool parts: `{ type: "tool", id, name, state: { status, input, … }, time }`.
  - `ingest.ts`'s `role → type` and `parts → content` fallbacks already accept this shape.
- **Tool inputs** (from real data):
  - `write` is `{ path, content }`; `edit` is `{ path, oldString, newString }`.
  - Paths are **Windows backslash** paths (`C:\Users\…`) on this machine ⇒ the L2
    normalization is required, not optional: the default `/superpowers/…` patterns never
    match otherwise.
  - No `patch` tool appears in practice (tools seen: `shell, read, edit, grep, write,
    webfetch, glob, subagent, skill, websearch, execute, bash, question`).
- **Subagents** run as separate *child sessions*: the `subagent` tool's metadata carries the
  child `sessionID`, and the child has `parentID`. 33 of the 53 recorded sessions are
  children.

**Still unverified** (needs a live run once Part −1 lands):

- Whether `session.context()` returns the whole history or only the post-compaction window
  (the store has no compactions to check against). If it is the window, the message-count
  watermark can *decrease* after a compaction, and stats would miss the pre-compaction
  history.
- Which table backs `ctx.storage` (the store's `kv` table holds no `oc-capture:*` keys,
  consistent with capture never having run — see Part −1).
- The effective (namespaced) tool name the model sees after `ToolEditor.namespace()`.

### Part −1 — Fix the existing OpenCode capture (prerequisite, found by the spike)

The spike shows that **OpenCode capture has never produced a note**. The vault holds zero
`harness: opencode` notes despite 53 OpenCode sessions with the plugin installed, and no
`oc-capture:*` storage keys exist. These are bugs in the shipped code, not in this design,
and they must be fixed before Parts 1–3 can be tested end-to-end:

1. **Payload read from the wrong place (critical).** `readEventString` in
   `opencode/index.ts` checks the top level and `properties`; the payload is under `data`.
   `readEventSessionId` therefore always returns `null`, and every idle event is dropped.
   Fix: read from `event.data` (keep the old fallbacks only if a test documents why).
2. **Wrong project directory.** Idle/succeeded events carry no directory, so the handler
   falls back to `ctx.location.directory` — the *plugin's* location — and loads the wrong
   project's config (`.opencode/capture-plan.toml`, `project_name`). Fix: resolve the
   directory with `ctx.session.get({ sessionID })` → `location.directory` (or
   `event.location?.directory` when present).
3. **Subagent child sessions captured as sessions.** Once (1) is fixed, every child session
   (`parentID` set; 62% of recorded sessions) would get its own capture directory,
   summary and journal callout. Fix: skip sessions whose `Session.Info.parentID` is set.
   This mirrors Claude, where subagent work is part of the parent transcript. Folding child
   activity into the parent's `agents/` notes stays a non-goal.
4. **Double trigger.** Each completed run emits both `session.execution.succeeded` and the
   deprecated `session.idle`. The watermark makes the second a no-op, but only after a full
   `session.context()` fetch and ingest. Fix: subscribe to `session.execution.succeeded` only
   (idle is deprecated). Failed/interrupted runs are then captured at the next successful
   run, like Claude's `Stop`.
5. **Model always `unknown`.** `readMessageModel` in `ingest.ts` reads `modelID`; the real
   `Model.Ref` field is `id`. Fix: read `id` (keep `modelID` as a fallback).
6. **Skill names missed.** `readPartSkill` reads `input.skill` / `input.name`; the real
   `skill` tool input is `{ id }`. `@skill` mentions arrive as `user.skills[].id`, which is
   not read at all. Fix both. Only `skillNames` is affected — activity notes remain a
   non-goal.
7. **Harness messages counted as assistant output.** `synthetic` (loaded instructions, e.g.
   a whole `CLAUDE.md`), `system` (notices), `idle`, `agent-switched`, `model-switched`,
   `shell`, `compaction` and `skill` messages fell through to the assistant-turn branch.
   Their `text` leaked into the narrative, the summarizer input and `lastReply`, and
   inflated the turn count. Fix: skip these message types as turns (skill messages still
   contribute their skill name).

**Status: fixed 2026-12-16** (`opencode/index.ts`, `opencode/ingest.ts`; tests in
`opencode-plugin.test.ts` and `opencode-ingest.test.ts` use 2.5.1-shaped fixtures, and the
tests that encoded the wrong shape were replaced). Fix 2 resolves the directory in a
`resolveSessionTarget` helper, which Part 1 should reuse. Live verification in OpenCode
is still pending.

Also update `docs/opencode-install.md`: the "Message-shape assumption" limitation is now
resolved for 2.5.1, and `@opencode/plugin` should be pinned to `^2.5.1` rather than
`latest`.

### Part 1 — Runtime skills (tools + skills)

*Status: implemented 2026-12-16; live verification pending.*

Add `opencode/runtime.ts` (or similar) holding the tool implementations and the skill
definitions; `opencode/index.ts` stays thin and registers them in `setup`.

**Session-directory resolution.** Each tool runs against the *invoking* session's project,
not the plugin location. Resolve the session directory from the tool context's `sessionID`
via `ctx.session.get({ sessionID })` → `location.directory` (confirmed in Part 0), falling
back to `ctx.location.directory` only if the lookup fails. Share one
`resolveSessionDirectory(ctx, sessionID)` helper with the Part −1 capture fix. Pass that directory
to `loadConfig(directory)` so `.opencode/capture-plan.toml` for the *session's* project is
picked up. (This mirrors how `onSessionIdle` already loads config from the event `directory`.)

**Tools** (registered via `ctx.tool.transform`; no Bun, in-process shared core):

- `capture_config` — returns the same report shape as `hooks/print-config.ts`:
  `{ options: [{key,value,source}], configPaths: {plugin,user,project,opencode}, warnings }`.
  Implementation refactors `print-config.ts` to export a `buildConfigReport(directory)`
  function (pure, directory as an explicit argument instead of `CLAUDE_CWD`), which the CLI
  calls and which `capture_config` also calls. This gives one source of truth for the
  provenance walk.
- `capture_session_print` — returns JSON for the *live* session, built from
  `collectOpenCodeCapture(ctx.session.context({sessionID}))` rather than the Claude
  transcript. `SessionPrintOutput` in `hooks/print-session.ts` is module-private and
  Claude-shaped (`ccVersion`, a required `events` block), so define and export a
  harness-neutral variant (review L4): `session` carries `harness` and `version` (the
  `oc_version` under OpenCode) in place of `ccVersion`, plus id/shortId, project, model,
  source (`opencode`), started (earliest message time), duration, context cap (if known) and
  `session.enabled`; `events` is `null` under OpenCode (prompts / plan entries /
  compactions / subagent launches have no OpenCode source today); `transcript` keeps the
  token / top-tools / MCP / totals shape. The Claude CLI's output stays byte-compatible.
- `capture_session_toggle` — input `{ scope: "project" | "user", enabled: boolean }`;
  writes `session.enabled` via `setTomlValue`, with the **project** target
  `<dir>/.opencode/capture-plan.toml` and **user** target `userGlobalConfigPath()`
  (`getUserConfigDir()/config.toml`). Import `setTomlValue` from `hooks/lib/toml-writer.ts`
  directly, not `hooks/shared.ts`: the barrel re-exports the whole core, including
  `config.ts`'s guarded `Bun.file` use (review L5). After writing, re-load the config for the
  session directory and return the *effective* value too:
  `{ scope, path, enabled, effective, shadowedBy? }`. `shadowedBy` names the higher-priority
  layer that still overrides the write — e.g. a project `.claude`/`.opencode` file setting
  `[session] enabled` shadows a user-scope write (review M5).

Register the three tools under a `ToolEditor.namespace({ name: "capture-plan", … })`.
**Deferred:** the namespace is not applied until the effective namespaced tool name is
verified in a live OpenCode run (Part 0, still unverified), because the skill bodies must name
the tools exactly. The `capture_` prefix on the tool names already scopes them.

**Skills** (registered via `ctx.skill.transform` with `editor.add(Skill.Info)`; inline
rewritten bodies in `content`, `path` pointing under the plugin directory as Part 0
requires). Ids: OpenCode skill ids are global and not namespaced per plugin (Part 0), and the
Claude skills are plugin-namespaced (`capture-plan:session`). A bare `session` id would be
generic and could collide (review L1), so prefix the ids: `capture-plan-config-print`,
`capture-plan-session-print`, `capture-plan-session`. Users invoke them as
`@capture-plan-session on`.

- config-print — body: call `capture_config`, render `Option | Value | Source` table,
  then the four resolved config paths, then warnings if present.
- session-print — body: call `capture_session_print`, render the session-info / token /
  top-tools / MCP tables (skip the events table when `events` is `null`); handle `error`
  gracefully.
- session — body: read current `session.enabled` (via `capture_config`), determine target
  (`on`/`off`/toggle), ask where to save (project `.opencode/capture-plan.toml` or user
  global, showing the resolved `getUserConfigDir()` path), call `capture_session_toggle`,
  confirm. If `effective !== enabled`, warn that `shadowedBy` overrides the change and offer
  to write that layer instead. Timing (review L8): OpenCode re-loads config on every idle, so
  capture gating follows the new value from the next idle; a session doc for an
  already-running session is created lazily at that idle (resolution #7).

**Claude CLI fix (mandatory, review M4).** `hooks/set-session-enabled.ts` writes the user
scope to `homedir()/.config/capture-plan/config.toml`, but `loadConfig` reads
`getUserConfigDir()`, which is `%LOCALAPPDATA%\capture-plan` on Windows. On Windows the
Claude `/session` user-scope toggle is therefore a silent no-op today. Change it to
`userGlobalConfigPath()`, and update `skills/session/SKILL.md`'s hardcoded
`~/.config/capture-plan/config.toml` prompt text to match.

### Part 2 — Superpowers spec/plan capture (Fork 1B)

*Status: implemented 2026-12-16; live verification pending.*

- Extend `opencode/ingest.ts`: add a classification pass over the flat tool list that
  takes **`write` calls only** (`edit`/`patch` are ignored — see Fork 1B) and flags paths
  matching `config.superpowers_plan_pattern` (→ `plan`, checked first, as in Claude) or
  `config.superpowers_spec_pattern` (→ `spec`). Normalize `\` to `/` in the path before
  matching: the default patterns are forward-slash, and real OpenCode `write` inputs on
  Windows carry backslash paths (`{ path: "C:\\Users\\…", content }`, Part 0; review L2).
  Take `content` from the `write` input; skip a match
  whose input has no string `content` (no disk fallback). Produce `SuperpowersWrite[]` in
  the full `hooks/transcript.ts` shape — `{ index, type, filePath, title, content }`, where
  `index` is the source message index (the seam for the deferred planning/execution split,
  resolution #4) and `title` is derived like `findSuperpowersWrites` (first `# ` heading,
  else the filename with its date prefix stripped). Reuse that title-derivation logic rather
  than duplicating it.
- Add `opencode/superpowers.ts` (or fold into a shared helper): when superpowers writes are
  detected, build a `source: "superpowers"` `SessionState` (mirroring `buildSuperpowersState`
  in `capture-done.ts` but with the OpenCode summarizer seam and async CLI variants), write
  `plan.md` + sibling `spec.md`, append the journal callout, and update the journal
  frontmatter. Reuse the shared leaf helpers already imported elsewhere:
  `extractTitle`/`toSlug`/`padCounter` (`text.ts`), `getPlanDatePath`/`getJournalPath`/
  `nextCounterAsync` (`obsidian.ts`), `appendOrCreateCalloutAsync` /
  `updateJournalFrontmatterAsync`, and `summarizeWithClaude` (already driven by the OpenCode
  summarizer seam).
- In `capture.ts` `onSessionIdle`, choose the capture kind: if superpowers writes exist,
  route through the superpowers writer (`source: "superpowers"` state), otherwise the
  existing `source: "opencode"` path. A superpowers idle emits `plan.md` + `spec.md` +
  `summary.md` in one pass (resolution #3); `planStats`/`toolLogPlan` stay `null` this pass
  (resolution #4). If the session's `ctx.storage` record already has a `plan_dir` from a
  prior `source: "opencode"` capture, reuse it and morph in place (resolution #5) rather
  than allocating a new directory; otherwise allocate fresh. Extend the idempotency record
  to carry the capture kind (`opencode` | `superpowers`) plus the retained `planDir`/`title`.
- Re-runs without new superpowers writes reuse the state as `source: superpowers` without
  rewriting the plan (write-key watermark), mirroring Claude's `decideRecapture`. The
  `oc-capture:<sessionID>` record stores `spWriteKeys`: one key per write already turned into
  notes, `<path with \ → />` + NUL + sha256 hex of the write's content. The plan writer runs
  when any current write's key is not in the stored set, and on success the record keeps the
  union of stored and current keys. Identity keys rather than a count, because a
  compaction-scoped `session.context()` can drop earlier writes from view: a count would then
  shrink and hide a plan written after compaction, and a dropped write must not look new when
  it reappears.
- **Plan-counter rule (review M2).** The journal `plans` counter is incremented exactly once
  per directory. Claude does this in the superpowers builder (`incrementPlans: !reuse`) and
  never in the execution writer. The OpenCode `onSessionIdle` currently passes
  `incrementPlans: watermark === 0` to `writeExecutionCapture`, which would count a fresh
  superpowers directory twice in the single-pass flow (resolution #3). Rule:
  - fresh superpowers capture → the superpowers writer increments; the execution writer
    passes `incrementPlans: false`;
  - fresh `source: "opencode"` capture → the execution writer increments (unchanged);
  - any reused directory (re-capture, retry, or morph-in-place #5) → neither increments.
    This includes a superpowers re-run triggered by new write keys (e.g. a plan written after
    an earlier spec): the writer runs again with `reuse`, appends one more plan revision to
    the journal callout, and does not count the directory again.
- **Summary stats caveat (review L7).** With `planStats` deferred, the superpowers
  `summary.md` execution stats cover the *whole* session, brainstorming and planning
  included — unlike Claude, which splits at the boundary index. Accepted for this pass; the
  follow-up that fills `planStats` must also narrow the execution stats to after the
  boundary.

### Part 3 — Session-doc capture (Fork 2B)

*Status: implemented 2026-12-16; live verification pending.*

- `hooks/lib/session-doc.ts`: add `createSessionDocAsync` mirroring `createSessionDoc` but
  using the async CLI / vault-path variants (so it does not block the Node event loop). It
  adds the `start` event and `started`/`model` frontmatter, and must be idempotent (returns
  `null`/existing path if a doc already exists).
- **Harness provenance in the session doc (review M6).** `CreateSessionDocOpts` and
  `formatSessionFmLines` know only `ccVersion`, so an OpenCode doc would carry no version or
  mislabel it as `cc_version`, and Bases could not tell the harnesses apart. Add `harness`
  plus a harness-keyed version (`oc_version` for OpenCode, `cc_version` unchanged for
  Claude), mirroring `formatProvenanceYaml`. The Claude doc output gains only a
  `harness: claude` line; if byte-for-byte Claude output is required, emit `harness` only
  when it is not `claude`.
- **Per-session serialization (review H3).** All vault work for one OpenCode session —
  doc creation, idle capture, doc upsert — runs on a single per-session promise chain (a
  `Map<sessionID, Promise<void>>` in `opencode/index.ts`; each new task chains onto the
  previous one, and the entry is dropped when the chain settles). Two reasons:
  - Awaiting `createSessionDocAsync` inline in the shared event loop would let one hung
    Obsidian CLI block every queued idle capture — the stall `c06da92` just fixed.
  - Fire-and-forget creation races the first idle. `createSessionDoc` checks whether the doc
    exists, then writes with `overwrite`; an idle upsert landing in that gap is clobbered
    (back-links lost), or the reverse order drops the `start` event.

  The event loop only enqueues work and never awaits vault calls itself. Different sessions
  still run concurrently.
- `opencode/index.ts`: on `session.created`, skip child sessions (`data.parentID` set, per
  Part −1). Otherwise, when `config.session.enabled` (config loaded from
  `data.location.directory`), enqueue `createSessionDocAsync` on that session's chain. All
  inputs come from the `created` event itself (Part 0):
  - session id from `data.sessionID`;
  - `started` from the envelope's `created`;
  - `project` from `data.location.directory`;
  - `model` from `data.model` (`providerID/id`);
  - `harness: "opencode"` + `oc_version` from `data.version`.

  Store the returned path in `ctx.storage` under `oc-sessiondoc:<sessionID>`. Run captures
  (now on `session.execution.succeeded`, per Part −1) on the same chain. Keep the existing
  `syncBasesOnce` behavior on created.
- File naming (review L6): session-doc paths use `sessionId.split("-")[0]` as the id
  segment. OpenCode ids (`ses_…`) have no dash, so the whole id becomes the segment and the
  short id. Acceptable — unique and stable — but expect longer filenames than Claude's.
- `capture.ts` `onSessionIdle`: read the stored `sessionDocPath` and pass it into
  `writeExecutionCapture` instead of `undefined`, only when `config.session.enabled`
  (otherwise pass `undefined`). Gate the session-doc upsert on `session.enabled` so docs
  are not written when the feature is off.
- `writeExecutionCapture`'s session-doc upsert is currently ungated (confirmed by the
  reviewer). Resolution #6 adds the `session.enabled` gate inside the shared writer, so the
  OpenCode caller only needs to pass the stored `sessionDocPath` (and run
  `createSessionDocAsync`) when enabled, matching "off ⇒ no doc".
- **Gate scope (review M3).** The gate must cover all three event-buffer steps:
  `appendEvent(stop)`, `readAndClearEvents`, and the upsert. `appendEvent` currently runs
  unconditionally before the upsert, so gating only the upsert would leave a
  `capture-plan-events-<sessionId>.jsonl` file in the OS temp dir for every capture while
  the feature is off, with nothing to clear it. This matches the Claude early-exit
  `flushEvents`, which already returns before `appendEvent` when disabled.

### Config-cascade note

`config-print` / `loadConfig` already understand the `.opencode` layer. No change to
`hooks/lib/config.ts` is required for the skills. The config-cascade changes are:

- the `/session` project target is `.opencode/` in the OpenCode tool;
- the user target is `userGlobalConfigPath()` in **both** the OpenCode tool and the Claude
  CLI (`set-session-enabled.ts`), fixing the Windows mismatch (review M4).

## Testing

- Part −1 (`opencode/index.ts`, `opencode/ingest.ts`), using fixtures shaped like the 2.5.1
  types in Part 0:
  - an envelope `{ type, created, location?, data: { sessionID } }` triggers a capture;
  - the directory comes from `ctx.session.get` → `location.directory`, not
    `ctx.location.directory`;
  - a session with `parentID` is skipped (for both created and succeeded);
  - `session.idle` alone no longer triggers;
  - `model: { id, providerID }` resolves to a real model;
  - `skill` tool `{ id }` and `user.skills[].id` both populate `skillNames`.
  - Replace the existing `opencode-plugin.test.ts` fixtures that put fields top-level or
    under `properties` — they encoded the wrong shape and are why the bug passed CI.

- `opencode/ingest.ts`: pure unit tests for superpowers write classification:
  - path-matching against both patterns (plan wins when both match), non-matching paths
    ignored;
  - `edit` / `patch` calls on a matching path are **not** classified (the executing-plans
    regression guard);
  - Windows backslash paths match after normalization;
  - a `write` with no string `content` is skipped;
  - `index` / `title` are populated.
- Superpowers plan counter: a fresh superpowers idle increments the journal `plans` count
  exactly once; a morph-in-place, a re-capture and a new-write-key re-run (spec, then plan)
  increment zero times.
- `opencode/runtime.ts`: tool-handler tests with a mocked `ctx` (reuse the project's
  type-safe mock helpers / `spawnSyncResult()` seam for the CLI boundary):
  - assert the JSON report shape for `capture_config` and `capture_session_print` (`events:
    null`, `harness` / `version` present);
  - `capture_session_toggle` writes to `.opencode/…` for `project` scope and to
    `userGlobalConfigPath()` for `user` scope;
  - `capture_session_toggle` reports `effective` / `shadowedBy` when a project layer
    overrides a user-scope write.
- `set-session-enabled.ts`: user scope writes to `userGlobalConfigPath()` (assert the
  win32 branch via `getUserConfigDir("win32")`).
- `print-config.ts` refactor: keep the existing CLI output byte-compatible; add a test
  asserting `buildConfigReport(dir)` equals the CLI JSON for a sample cascade.
- `hooks/lib/session-doc.ts`: test `createSessionDocAsync` parity with `createSessionDoc`
  (same frontmatter/start event), plus idempotency and the `harness` / `oc_version` lines.
- `writeExecutionCapture` with `session.enabled = false`: no doc upsert, no `appendEvent`,
  and no leftover event-buffer file.
- Per-session chain (`opencode/index.ts`): a `session.created` whose doc creation hangs does
  not block an idle for a *different* session; a same-session idle runs only after creation
  settles (the doc keeps both its `start` event and its back-links).
- `bun check` clean per the repo standards.

## Builder-check resolutions

A reviewer raised five plan-blocking questions; all are resolved below. Items marked
**[my call]** are decisions the author made and can veto while reading.

1. **Async/sync branching key.** `writeExecutionCapture` selects the async CLI variants on
   `state.source === "opencode"`, so a `source: "superpowers"` OpenCode state would hit the
   blocking sync path. **[my call]** Key the async-vs-sync selection on
   `state.harness === "opencode"` instead (provenance already keys on `harness`), and keep
   note-shape semantics (summary `plan:` link, session-doc `plans` back-link) keyed on
   `state.source`. Safe: Claude is `harness: "claude"` (sync, unchanged), today's OpenCode is
   `harness: "opencode"` + `source: "opencode"` (async, unchanged); only the new
   superpowers+opencode combination changes, to the correct async path.

2. **Skill/tool registration API + invocation UX.** `ctx.skill.transform` and
   `ctx.tool.transform` exist on `@opencode/plugin` (V2 server API); the plugin simply hasn't
   used them. Transform-registered skills are advertised to the model and loaded by the
   `skill` tool by ID, and a user invokes one by mentioning `@<skill-id>`. There is no
   Claude-style `/name <arg>` syntax: "arguments" (`on`/`off`/toggle) ride in the user's
   prompt text next to the `@session` mention and the skill body tells the model how to read
   them. Tool exposure is governed by normal `permissions` (`action: tool`); no extra scoping
   is needed beyond choosing `codemode`. *(Review M1: confirmed by the Part 0 spike against
   2.5.1. Correction: skill ids are global, not per-plugin, so the ids are prefixed.)*

3. **Superpowers capture lifecycle. [my call]** A single idle that detects superpowers writes
   *and* execution activity emits `plan.md` + `spec.md` + `summary.md` together, mirroring
   Claude's superpowers-at-Stop behavior (superpowers has no two-phase plan/summary split).

4. **Planning-phase columns. [my call, scope]** Leave `planStats` / `toolLogPlan` `null` this
   pass — the `tools-stats` / `tools-log` planning columns stay omitted for OpenCode
   superpowers. Populating them needs `ingest.ts` to retain per-message positions for a
   boundary split; defer to a follow-up.

5. **Morph-in-place. [my call, data-correctness]** If a session was already captured as
   `source: "opencode"` (execution-only) and later writes a superpowers file, reuse the same
   directory — add `plan.md`/`spec.md`, rewrite the summary with a `plan:` link, add the plan
   callout — instead of opening a second directory. Consistent with the existing in-place
   re-capture machinery.

6. **Session-doc guard placement. [my call, notable]** Add the `config.session.enabled` gate
   inside `writeExecutionCapture`'s doc upsert (the docstring already says "caller must
   check"; the shared writer currently honors it inconsistently). This also corrects the
   Claude path, which today emits a doc even when disabled — a latent bug against the
   documented opt-in. If a zero-Claude-change requirement exists instead, gate via a new
   opt-out field on `ExecutionCaptureInput`; default to the shared guard.

7. **Session-doc creation trigger. [my call]** Create the doc at `session.created` when the
   session's directory and `session.enabled` are resolvable from the event; if the `created`
   payload doesn't reliably carry the directory, fall back to lazy creation on the first
   `session.idle` (where `directory` is already available). Exact payload fields are a
   plan-time verification item.

## Design review resolutions (2026-12-16)

A design review checked the spec against the code. Each finding is folded into the
sections above; this index maps finding → change.

| # | Finding | Change |
|---|---------|--------|
| H1 | Classifying superpowers from `filesChanged` (incl. `edit`/`patch`) turns plan *execution* into superpowers captures | `write`-only classification (Fork 1B, Part 2) |
| H2 | Disk-read tradeoff based on the false premise that ingest lacks contents; `write` input carries `content` | Content taken from the `write` input; no disk read; full `SuperpowersWrite` shape |
| H3 | Doc creation at `session.created` either stalls the event loop or races the first idle (check-then-overwrite) | Per-session promise chain (Part 3) |
| M1 | `ctx.skill/tool.transform`, `ctx.session.get` and the payloads are unverified (SDK not installed; tests mock it) | Part 0 spike — done; surfaced Part −1 (shipped capture never fires) |
| M2 | Single-pass superpowers would double-count the journal `plans` counter | Plan-counter rule (Part 2) |
| M3 | Gating only the upsert leaks temp event-buffer files | Gate covers append + clear + upsert (Part 3) |
| M4 | Claude `/session` user scope writes `~/.config`, but `loadConfig` reads `%LOCALAPPDATA%` on Windows — a no-op today | Mandatory fix to `userGlobalConfigPath()` (Part 1, cascade note) |
| M5 | A user-scope toggle is silently shadowed by a project layer | Toggle returns `effective` / `shadowedBy`; the skill warns |
| M6 | Session doc has only `cc_version`; no harness provenance | `harness` + `oc_version` in doc frontmatter (Part 3) |
| L1 | Bare `session` skill id is generic and may collide | Namespaced / prefixed ids (Part 1) |
| L2 | Patterns are forward-slash; OpenCode's Windows path format is unknown | Normalize `\` → `/` before matching |
| L3 | `patch` with `patchText` only is invisible to `filesChanged` | Noted; follow-up (Left to the builder) |
| L4 | `SessionPrintOutput` is private and Claude-shaped | Exported harness-neutral variant; `events: null` |
| L5 | Importing `setTomlValue` via the `shared.ts` barrel pulls in the whole core | Import from `lib/toml-writer.ts` |
| L6 | OpenCode ids have no dash → long session-doc filenames | Noted, accepted |
| L7 | "Exactly like Claude" overstated; summary stats include the planning phase | Goals reworded; caveat in Part 2 |
| L8 | "Takes effect next session" is wrong for OpenCode (config re-loaded per idle) | Skill timing text corrected |
| L9 | Stale status line | Updated |

## Left to the builder

- (Settled — Part 0 spike) SDK facts: the `Session.Info` directory, event payloads, skill
  and tool registration, skill-id namespacing and tool input schemas.
- The three "still unverified" items in Part 0: `session.context()` scope across
  compaction, the backing of `ctx.storage`, and the effective namespaced tool name. Verify
  them in a live OpenCode run after Part −1 lands, before Part 1 ships.
- (Settled — review M4) `set-session-enabled.ts`'s user path is fixed to
  `userGlobalConfigPath()`; no longer optional.
- `patch`-written files: if Part 0 shows `patch` input carries only `patchText`, those
  files are missing from `filesChanged` (pre-existing ingest gap). This doesn't affect
  superpowers detection, which is `write`-only, but fixing `filesChanged` (parse the
  `*** … File:` headers) is a reasonable follow-up.
- The extent of superpowers note-writing that should be extracted into `hooks/lib/` versus
  implemented in `opencode/`. Recommend: keep Claude's `capture-done.ts` untouched, sketch
  the `opencode/` writer to reuse `lib/` leaf helpers (the pattern `buildOpencodeState`
  already establishes), and extract a shared helper later if duplication becomes real.
- (Settled — resolution #4) `planStats`/`toolLogPlan` for OpenCode superpowers are deferred;
  no longer a builder decision, but the plan should leave a clear seam for the follow-up.

## Open questions (for the author, if not already settled)

None outstanding for the author. The builder check's questions are resolved in
"Builder-check resolutions", and the design review's findings in "Design review resolutions".
The remaining unknowns are SDK facts, settled by the Part 0 spike rather than by the author.

Calls to check while reading:
- Builder check: #5 morph-in-place, #6 the shared session-doc gate (which also changes the
  Claude path), and #7 the lazy-create fallback.
- Design review: the M4 Claude CLI fix (changes Claude `/session` behavior on Windows) and the
  M6 `harness` line (adds one frontmatter line to Claude session docs unless emitted only for
  non-Claude harnesses).
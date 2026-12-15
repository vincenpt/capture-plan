# OpenCode Runtime Skills + Capture Completion — Design

Date: 2026-12-15
Status: draft (pending builder check + approval)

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
- Restore **superpowers spec/plan capture** for OpenCode: a session that writes files
  matching `superpowers_spec_pattern` / `superpowers_plan_pattern` produces `source: superpowers`
  notes (`plan.md` + sibling `spec.md`) and a journal callout, exactly like the Claude path.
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
  narrativeText, filesChanged, stats, toolLog, skillNames }`. It already extracts
  `filesChanged` from `edit`/`write`/`patch` input paths but not file *contents*, and does
  not classify superpowers writes.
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
  writes from the already-extracted `filesChanged` paths (match against
  `superpowers_spec_pattern` / `superpowers_plan_pattern`), read the matched file's content
  from the workspace at idle, and write `source: superpowers` notes via a new
  `opencode/`-native writer that reuses the shared `lib/` leaf helpers. Surgical, fits the
  existing neutral pipeline, no transcript-entry dependency.

Tradeoff accepted: file content is read from disk at idle (the file as it exists when the
session goes idle), not the exact bytes captured mid-session. Acceptable because idles
follow writes closely, and this is simpler and robust than reconstructing `edit`/`patch`
content from tool inputs.

### Fork 2 — session-doc depth (decided: B)

- **(A) Full event mirroring** — subscribe to OpenCode per-message/compaction events to
  reproduce the Claude `Events` section (prompts, compactions, subagents).
- **(B) Start + done (chosen)** — on `session.created`, call a `createSessionDoc`
  equivalent (gated on `session.enabled`) and record the path; on `session.idle`, pass that
  path into `writeExecutionCapture`, which already upserts the stop event + back-links.
  Correct gating and start metadata, with rich mid-session events deferrable.

## Design

### Part 1 — Runtime skills (tools + skills)

Add `opencode/runtime.ts` (or similar) holding the tool implementations and the skill
definitions; `opencode/index.ts` stays thin and registers them in `setup`.

**Session-directory resolution.** Each tool runs against the *invoking* session's project,
not the plugin location. Resolve the session directory from the tool context's `sessionID`
(via `ctx.session.get({ sessionID })`, reading the session's working directory — exact
field verified during the plan; fall back to `ctx.location.directory`). Pass that directory
to `loadConfig(directory)` so `.opencode/capture-plan.toml` for the *session's* project is
picked up. (This mirrors how `onSessionIdle` already loads config from the event `directory`.)

**Tools** (registered via `ctx.tool.transform`; no Bun, in-process shared core):

- `capture_config` — returns the same report shape as `hooks/print-config.ts`:
  `{ options: [{key,value,source}], configPaths: {plugin,user,project,opencode}, warnings }`.
  Implementation refactors `print-config.ts` to export a `buildConfigReport(directory)`
  function (pure, directory as an explicit argument instead of `CLAUDE_CWD`), which the CLI
  calls and which `capture_config` also calls. This gives one source of truth for the
  provenance walk.
- `capture_session_print` — returns a `SessionPrintOutput`-shaped JSON for the *live*
  session: session id/shortId, project, model, `oc_version`, source (`opencode`), started
  (earliest message time from `collectOpenCodeCapture`), duration, context cap (if known),
  `session.enabled` (from config), token usage, top tools, MCP servers, tool/error totals.
  Built from `collectOpenCodeCapture(ctx.session.context({sessionID}))` rather than the
  Claude transcript. The OpenCode shape drops the Claude-only `events` section
  (prompts/plan-entries/compactions/subagent-launches) — those concepts have no OpenCode
  equivalent today.
- `capture_session_toggle` — input `{ scope: "project" | "user", enabled: boolean }`;
  writes `session.enabled` via `setTomlValue`, with the **project** target
  `<dir>/.opencode/capture-plan.toml` and **user** target `getUserConfigDir()/config.toml`
  (reusing `setTomlValue` from `hooks/shared.ts`). Returns `{ scope, path, enabled }`.
  Note: `hooks/set-session-enabled.ts` currently targets `.claude/` and `homedir()/.config`;
  the OpenCode tool must use `.opencode/` and `getUserConfigDir()` respectively, and the
  plan should decide whether to also fix the Claude CLI's user-path to `getUserConfigDir()`
  for consistency (flagged in "Left to the builder").

**Skills** (registered via `ctx.skill.transform`, inline rewritten bodies; ids match the
Claude skill ids so Bases/capture tables stay consistent):

- `config-print` — body: call `capture_config`, render `Option | Value | Source` table,
  then the four resolved config paths, then warnings if present.
- `session-print` — body: call `capture_session_print`, render the session-info / token /
  top-tools / MCP tables; handle `error` gracefully.
- `session` — body: read current `session.enabled` (via `capture_config`), determine target
  (`on`/`off`/toggle), ask where to save (project `.opencode/capture-plan.toml` or user
  global), call `capture_session_toggle`, confirm; note the setting takes effect on the
  next session.

### Part 2 — Superpowers spec/plan capture (Fork 1B)

- Extend `opencode/ingest.ts`: add a classification pass over `filesChanged` that flags
  paths matching `config.superpowers_spec_pattern` (→ `spec`) and
  `config.superpowers_plan_pattern` (→ `plan`), and read the matched file's content from the
  workspace at idle (via `node:fs` read of the absolute path under the session directory —
  reads are safe; only vault writes are prohibited). Produce `SuperpowersWrite[]`
  (`{ type, content, filePath }`) in the same shape `hooks/transcript.ts` uses, so the
  note-writing below can share terminology with the Claude path.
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

### Part 3 — Session-doc capture (Fork 2B)

- `hooks/lib/session-doc.ts`: add `createSessionDocAsync` mirroring `createSessionDoc` but
  using the async CLI / vault-path variants (so it does not block the Node event loop). It
  adds the `start` event and `started`/`model` frontmatter, and must be idempotent (returns
  `null`/existing path if a doc already exists).
- `opencode/index.ts`: on `session.created`, when `config.session.enabled`, call
  `createSessionDocAsync` (session id from the event, `started` from the event time,
  `project` from the session directory, `model` if resolvable) and store the returned path
  in `ctx.storage` under e.g. `oc-sessiondoc:<sessionID>`. Do not sync bases on created
  unless it still needs to (keep `syncBasesOnce` behavior).
- `capture.ts` `onSessionIdle`: read the stored `sessionDocPath` and pass it into
  `writeExecutionCapture` instead of `undefined`, only when `config.session.enabled`
  (otherwise pass `undefined`). Gate the session-doc upsert on `session.enabled` so docs
  are not written when the feature is off.
- `writeExecutionCapture`'s session-doc upsert is currently ungated (confirmed by the
  reviewer). Resolution #6 adds the `session.enabled` gate inside the shared writer, so the
  OpenCode caller only needs to pass the stored `sessionDocPath` (and run
  `createSessionDocAsync`) when enabled, matching "off ⇒ no doc".

### Config-cascade note

`config-print` / `loadConfig` already understand the `.opencode` layer. No change to
`hooks/lib/config.ts` is required for the skills; the only config-cascade change is the
`/session` project target moving from `.claude/` to `.opencode/` in the OpenCode tool.

## Testing

- `opencode/ingest.ts`: pure unit tests for superpowers write classification (path-matching
  against both patterns, non-matching paths ignored, content read from disk with missing-file
  tolerance).
- `opencode/runtime.ts`: tool-handler tests with a mocked `ctx` (reuse the project's
  type-safe mock helpers / `spawnSyncResult()` seam for the CLI boundary); assert the JSON
  report shape for `capture_config` and `capture_session_print`, and that
  `capture_session_toggle` writes to `.opencode/…` for `project` scope.
- `print-config.ts` refactor: keep the existing CLI output byte-compatible; add a test
  asserting `buildConfigReport(dir)` equals the CLI JSON for a sample cascade.
- `hooks/lib/session-doc.ts`: test `createSessionDocAsync` parity with `createSessionDoc`
  (same frontmatter/start event), plus idempotency.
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
   is needed beyond choosing `codemode`.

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

## Left to the builder

- The exact `Session.Info` field for a session's working directory (currently assumed to
  exist; confirm and fall back to `ctx.location.directory`).
- The precise `session.idle` event payload and whether `session.created` carries a reliable
  `started` time / session directory (or must be read from `ctx.session.get`).
- Whether to also correct `hooks/set-session-enabled.ts`'s user-global path to
  `getUserConfigDir()` (currently `homedir()/.config`) as a consistency fix, or leave the
  Claude CLI untouched and only make the OpenCode tool correct.
- The extent of superpowers note-writing that should be extracted into `hooks/lib/` versus
  implemented in `opencode/`. Recommend: keep Claude's `capture-done.ts` untouched, sketch
  the `opencode/` writer to reuse `lib/` leaf helpers (the pattern `buildOpencodeState`
  already establishes), and extract a shared helper later if duplication becomes real.
- (Settled — resolution #4) `planStats`/`toolLogPlan` for OpenCode superpowers are deferred;
  no longer a builder decision, but the plan should leave a clear seam for the follow-up.

## Open questions (for the author, if not already settled)

None outstanding. The builder check surfaced five plan-blocking questions; all were resolved
in "Builder-check resolutions" without needing the author (no wrong-guess-risks that only the
author could settle). The author should review the three "notable" calls there (#5
morph-in-place, #6 shared session-doc guard affecting the Claude path, #7 lazy-create
fallback) while reading.
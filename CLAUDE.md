## About this Project

A Claude Code plugin that captures plans, tools and execution summaries to an Obsidian vault using hooks:

- PostToolUse, ExitPlanMode → `capture-plan.ts`: Captures plan content, summarizes with Claude Haiku, writes an Obsidian note, appends to daily journal
- Stop → `capture-done.ts`: Parses the session transcript, extracts execution results

## Commands

- bun test
- bun test capture-done.test.ts # Run a single test file
- bun test --grep "pattern" # Run tests matching a pattern
- bun test --watch # Watch mode
- bun check # Biome lint + format check
- bun check:fix # Auto-fix biome issues

No build step — Bun runs TypeScript natively.

## Code Standards

- No `any` types — use proper interfaces, `unknown`, or type-safe helpers. `noExplicitAny` is an error
- No non-null assertions (`!`) — use optional chaining (`?.`), guards, or local const extraction instead
- JSDoc on all exports — every exported function, type, and interface must have a `/** ... */` comment
- For Bun process mocks in tests, use the `spawnSyncResult()` helper in `shared.external.test.ts` instead of `as any` casts
- Run `bun check` before committing

## Architecture

### Vault Access Rule

**All vault access — reads as well as writes — MUST go through the Obsidian CLI.** Never use `node:fs` on a vault path, in either direction. `node:fs` is still correct for local state (`~/.claude` transcripts and plans, `os.tmpdir()` debug logs, temp scaffolding in the e2e harnesses) — just never for the vault.

Two separate reasons, and both matter:

1. **Writes** must go through the CLI to keep Obsidian's index in sync. Use `create` with the `overwrite` flag (see `createVaultNote`). Do not use move+create+delete — `move` triggers Obsidian's auto-link-update, corrupting wikilinks across the vault.
2. **Reads** must go through the CLI because *the plugin has no way to name a vault path in its own namespace.* The CLI may be a bridge to an Obsidian running elsewhere (a WSL client driving a Windows Obsidian, a container, a remote vault), in which case `vault info=path` returns a path that does not exist for the caller. `getVaultPath()` used to exist and was the source of a long-lived silent-degradation bug — it has been removed, and `hooks/__tests__/vault-cli-only.test.ts` fails if it or `info=path` is reintroduced.

CLI equivalents for the filesystem calls you might reach for:

| Instead of | Use |
|---|---|
| `readFileSync` / `Bun.file().text()` | `readVaultNote` (trimmed) or `readVaultNoteRaw` (untrimmed) |
| `existsSync` (file / dir) | `vaultFileExists` / `vaultFolderExists` |
| `readdirSync` (immediate children) | `listVaultFiles` / `listVaultFolders` |
| `readdirSync` (recursive walk) | `listVaultFilesRecursive` / `listVaultMarkdownFiles` / `listVaultFoldersRecursive` — one CLI call returns the whole descendant tree |
| `statSync` (size, mtime) | `vaultFileInfo` |
| `writeFileSync` | `createVaultNote` |
| `getVaultPath() !== null` precondition | `vaultIsAccessible` |

**Use `readVaultNoteRaw` whenever the content will be written back.** `runObsidian` trims its stdout, so the plain `readVaultNote` silently drops a note's trailing newlines — fine for parsing, lossy for a read-modify-write cycle.

The one operation with no CLI equivalent is removing a directory: the CLI deletes files only, so an empty directory shell remains. Assert "no files left under the folder" rather than "folder is gone" (note that `folder path=` *does* still resolve an empty directory).

### Obsidian CLI Reference

See `docs/obsidian-cli.md` for the full Obsidian CLI command reference, including documented mismatches between the official docs and actual behavior, and workarounds learned from this project. Consult this document when you need to understand a specific command and its usage. This document should be maintained — any time we encounter a new CLI quirk, workaround, or undocumented behavior, annotate it into the "Learned Behaviors & Workarounds" section.

### Hook Data Flow

1. `capture-plan.ts` receives the ExitPlanMode payload via stdin JSON, extracts plan content, creates an Obsidian note at `<vault>/<plan.path>/<date_scheme_path>/<counter>-<slug>/plan.md`
2. `capture-done.ts` receives the Stop payload via stdin JSON, reads saved session state, finds and parses the transcript, and writes `summary.md` in the same directory

### Managed Obsidian Bases

`lib/bases.ts` defines canonical `.base` files (database views over captured notes) and `syncBases()` reconciles them with the vault: files that differ from the canonical definition are overwritten (plugin is authoritative — manual edits are replaced). Synced once per session from the SessionStart hook (belt-and-suspenders re-check in capture-plan, gated via the `bases_synced` context-hint field). Configured via the `[bases]` table (`enabled`, `path`). When base definitions change, bump `BASES_VERSION`. Note: Obsidian silently ignores a view's sort when the sort property is not among the view's displayed columns.

Upgrading legacy notes to the current frontmatter standard is opt-in via the `/backfill-frontmatter` skill (with `/backfill-frontmatter-estimation` for a read-only hardware/vault/runtime estimate). When syncBases creates **all** bases net-new (first install, `isFirstBasesInstall`), the SessionStart hook suggests these commands via its context message — it never runs the backfill itself. Pure upgrade logic lives in `lib/backfill.ts`, the shared read-only scan in `lib/backfill-scan.ts`; fields derive only from the note's own frontmatter or vault path (never `~/.claude` session data), note bodies are preserved byte-for-byte, and runs are interruptible (SIGINT/SIGTERM) and resumable (re-runs skip conformant notes).

### Frontmatter Conventions

Every generated note carries Bases-friendly fields alongside display fields: `type` (doc discriminator: plan/summary/tools-stats/tools-log/agent/activity/spec/skill/session/journal), scalar `date` (YYYY-MM-DD), numeric `duration_s` next to the human `duration` string, and a bare `model` id with the context window split into numeric `context_window` (use `normalizeModelId`/`parseModelContextCap` from `lib/text.ts`).

### Date Directory Schemes

The `date_scheme` setting controls how date segments are formatted in vault paths. Four named schemes are available: `calendar` (default), `compact`, `monthly`, `flat`. Each path (`[plan]`, `[journal]`, `[skills]`) can be configured independently via TOML grouped tables. Exception: `[skills]` inherits its `date_scheme` from `[plan]` when not explicitly set, rather than falling back to the hardcoded default.

### Config Cascade (highest priority wins)

1. Project local: `$PROJECT/.claude/capture-plan.toml`
2. User global: `~/.config/capture-plan/config.toml`
3. Plugin default: `capture-plan.toml` (repo root)

Old flat keys (`plan_path`, `journal_path`, `skills_path`) are still accepted for backward compatibility; new `[plan]`/`[journal]`/`[skills]` tables take precedence.

The `[skills]` table controls where skill-only session notes (`activity.md`) are written:
- Default path: `Claude/Skills`
- `date_scheme`: inherits from `[plan]` when omitted — this is the only table with cross-table inheritance; `[plan]` and `[journal]` each fall back to the hardcoded default independently.
- Flat fallback key: `skills_path`

### Session State

`<vault>/<plan.path>/<date_scheme_path>/<counter>-<slug>/state.md` bridges the two hooks — written by capture-plan, read by capture-done.

`SessionState.plan_dir` keeps its legacy name but the root it is relative to depends on `source`: `source: "skill"` → relative to `config.skills.path`; any other source → relative to `config.plan.path`.

### Troubleshooting

If the LSP tool reports diagnostics about missing exports or types that clearly exist in the code (and tests pass), the TypeScript language server has stale state. Restart it:

    ./scripts/kill-tsserver.sh

This targets only tsserver processes belonging to the current Claude Code process. The LSP respawns on the next request

Debug Logs are written to `<os.tmpdir()>/capture-[plan|done]-debug.log` (typically `/tmp/...` on macOS/Linux, `%TEMP%\...` on Windows).

### Plugin Layout

- skills/ — Plugin-distributed skills (discovered globally when plugin is installed). Must be top-level, not inside .claude/
- .claude/commands/ — Project-local dev commands (start-dev, end-dev, release). Only visible when working in this repo
- .claude-plugin/ — Plugin metadata: plugin.json, marketplace.json, hooks/hooks.json

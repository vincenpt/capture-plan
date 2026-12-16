# Installing capture-plan-opencode

`capture-plan-opencode` is the OpenCode server plugin for [capture-plan](../README.md). It captures OpenCode sessions into the **same** Obsidian vault as the Claude Code plugin — execution `summary.md`, `tools-stats.md`, `tools-log.md`, and a daily-journal entry — under the same configured paths, with `harness: opencode` / `oc_version` frontmatter so the two harnesses stay distinguishable in Obsidian Bases.

OpenCode has no `ExitPlanMode`, so ordinary sessions get no plan note. Superpowers sessions do: a `write` to a superpowers spec or plan path (`/superpowers/specs/`, `/superpowers/plans/`) also produces `plan.md` and a sibling `spec.md` in the capture directory, plus a plan revision in the journal. With `[session] enabled = true` each session also gets a session document. Subagent notes are not captured.

## Prerequisites

| Requirement | Notes |
|---|---|
| OpenCode V2 | Plugins load through `opencode.json` `plugins`. |
| Obsidian CLI | Same as the Claude Code path: `obsidian` on `PATH`, a vault the CLI can see (`obsidian vaults`). All vault writes go through it. |
| Summarization model | A provider OpenCode can call. Defaults to OpenRouter `deepseek-v4.1-flash`; override via `summarize_model`. |
| **Not** needed | No Bun runtime, no `claude` CLI, no `~/.claude` — summarization uses OpenCode's own `ctx.experimental.generate.text`. |

## Install

Only the **local-checkout** method works today. There is no published npm package yet.

### Local checkout (current)

The plugin imports its shared core via `../hooks/lib/*.ts` (one directory up), so you install the **whole capture-plan repository**, not just the `opencode/` folder.

1. Clone and install dependencies:

   ```sh
   git clone https://github.com/vincenpt/capture-plan.git capture-plan
   cd capture-plan
   bun install      # makes `smol-toml` resolvable by the shared config loader
   ```

2. Point OpenCode at the plugin. Add it to your project `opencode.json` (or global `~/.config/opencode/opencode.json`):

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": [
       { "package": "/absolute/path/to/capture-plan/opencode" }
     ]
   }
   ```

   `package` may be a relative path, an absolute path, or a `file:///` URL — but it must be the `opencode/` subdirectory, and the parent checkout must remain in place.

3. Reload OpenCode (`/reload`), or restart it. Config changes load live; the plugin picks it up without a manual restart.

### npm package (not yet available)

When `capture-plan-opencode` is published, install simply:

```jsonc
{
  "plugins": ["capture-plan-opencode"]
}
```

This does not work today — the package is unpublished.

## Configure

The plugin reads the same 3-layer config cascade as the Claude Code plugin, with an extra project-local layer. Highest priority wins:

1. `.opencode/capture-plan.toml` (project local — **this one is specific to OpenCode**)
2. `.claude/capture-plan.toml` (project local)
3. `~/.config/capture-plan/config.toml` (user global; on Windows `%LOCALAPPDATA%\capture-plan\config.toml`)
4. `capture-plan.toml` (plugin default)

The only required key is `vault` — the Obsidian vault name. Create `.opencode/capture-plan.toml` in your project:

```toml
# Obsidian vault name (run `obsidian vaults` to list yours)
vault = "Personal"

# Summarization model, as `providerID/modelID`. Default:
# summarize_model = "openrouter/deepseek/deepseek-v4.1-flash-1017"

# Optional: override plan/journal paths and date schemes (same schema as the Claude plugin).
# [plan]
# path = "Claude/Plans"
# date_scheme = "calendar"
# [journal]
# path = "Journal"
# date_scheme = "calendar"
```

- `summarize_model` is split on the first `/` into `providerID` + `modelID` (the remainder keeps its own `/`), then passed to `ctx.experimental.generate.text`. It must reference a provider OpenCode can resolve.
- `[bases]` management runs once per plugin process; the managed Bases views are shared with the Claude plugin.

## Verify

1. Open a project with the plugin and a `.opencode/capture-plan.toml` that sets `vault`.
2. Run a trivial edit so the session actually does work ("add a blank line to README and commit").
3. Let the run finish (the capture fires on `session.execution.succeeded`).
4. Check the vault: under `<vault>/<plan.path>/<date>/<counter>-<slug>/` you should see `summary.md`, `tools-stats.md`, `tools-log.md` (no `plan.md`), and a "done" entry in today's journal. The summary's frontmatter should read `type: summary`, `harness: opencode`, `oc_version: "<version>"`, and `source: opencode`.
5. Optionally, verify superpowers capture: a session that writes a superpowers spec and plan (e.g. via the brainstorming and writing-plans skills) also produces `plan.md` and `spec.md` in that directory, with `source: superpowers`, and its summary links the plan.

## Skills

The plugin registers three skills. OpenCode skill ids are global, so they carry a `capture-plan-` prefix. Invoke one by mentioning it in your prompt:

| Skill | Usage | What it does |
|---|---|---|
| `capture-plan-config-print` | `@capture-plan-config-print` | Shows every config option, its effective value and source layer, the resolved config file paths, and any warnings. |
| `capture-plan-session-print` | `@capture-plan-session-print` | Shows the current session's id, model, duration, token usage, top tools and MCP servers. |
| `capture-plan-session` | `@capture-plan-session on`, `@capture-plan-session off`, or `@capture-plan-session` to toggle | Turns session document capture on or off, saved to `.opencode/capture-plan.toml` (project) or the user-global config. Warns when a higher-priority layer shadows the change. |

Each skill calls a matching tool (`capture_config`, `capture_session_print`, `capture_session_toggle`) that runs against the invoking session's project directory. The toggle takes effect the next time the session goes idle; no restart is needed.

## Troubleshooting

- **Bases failing to sync:** failures are written to a debug log at `<os.tmpdir()>/capture-opencode-debug.log` (`%TEMP%\capture-opencode-debug.log` on Windows, `/tmp/…` on macOS/Linux).
- **No notes appear:** confirm the `vault` name matches `obsidian vaults`, and that the plugin actually loaded — check OpenCode's logs for a `[capture-plan]` line or the plugin in its plugin list.
- **Wrong model / missing summaries:** generator failures fall back to text extraction (the same safety net as the Claude path); confirm `summarize_model` names a provider OpenCode can call.

## Current limitations

- **Requires OpenCode 2.5.x:** event and message handling is checked against the `@opencode/plugin` / `@opencode/client` **2.5.1** types and real recorded sessions (`opencode/package.json` pins `^2.5.1`). Earlier versions of this plugin read event fields from the wrong place and captured nothing — update if you installed before this fix.
- **Captures run when a run succeeds:** a capture is triggered by `session.execution.succeeded`. Failed or interrupted runs are picked up by the next successful run in the same session.
- **Subagent sessions are not captured separately:** child sessions (subagents) are skipped; their work shows up only in the parent session's capture.
- **Not yet captured for OpenCode:** skill-only activity notes, subagent notes, and the `[session] journal` timeline entry. See `docs/superpowers/specs/2026-12-15-opencode-runtime-skills-and-capture-design.md`.
- **Idempotency is message-count based:** edits that don't change the message count within an already-captured turn are not re-captured until the message count changes.
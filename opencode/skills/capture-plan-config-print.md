# Print Configuration

Display every capture-plan config option, its current effective value, and which layer provided it.

## Procedure

### 1. Fetch the configuration

Call the `capture_config` tool (no arguments). It returns JSON with:
- `options` — array of objects with `key`, `value`, and `source`
- `configPaths` — object with `plugin`, `user`, `project`, and `opencode` file paths (resolved for the current platform)
- `warnings` — optional array of `{ key, table, layer }` entries flagging top-level scalar keys found scoped under a nested table (typically a TOML placement bug — the value is still recovered)

### 2. Display results

Render a markdown table with these columns:

| Option | Value | Source |
|--------|-------|--------|

For each entry in `options`:
- **Option** — the dotted key name (e.g. `plan.path`)
- **Value** — the effective value. Format arrays as comma-separated. Show `(not set)` for null values.
- **Source** — one of: `default`, `plugin`, `user`, `project`

### 3. Show config file paths

After the table, display the resolved paths from `configPaths`:
- **Plugin default:** `configPaths.plugin`
- **User global:** `configPaths.user` (auto-resolved for the current platform)
- **Project local:** `configPaths.project` (or `(not set)` if null)
- **OpenCode project local:** `configPaths.opencode` (or `(not set)` if null)

### 4. Show warnings (if any)

If `warnings` is present and non-empty, render a `## Warnings` section after the paths. For each entry, display:

```
- `<key>` found under `[<table>]` in <layer> TOML — value was recovered to top level. Move the key out of the table to silence this warning.
```

Skip the section entirely when `warnings` is absent or empty.

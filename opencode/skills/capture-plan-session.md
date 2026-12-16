# Session Toggle

Turn capture-plan session document capture on or off. State is persisted in the TOML config cascade.

## Arguments

Arguments are the text next to the `@capture-plan-session` mention in the user's prompt:

- `on` — enable session capture
- `off` — disable session capture
- *(no argument)* — toggle the current state

## Procedure

### 1. Read the current setting

Call the `capture_config` tool (no arguments) and find the entry in `options` whose `key` is `session.enabled`. Its `value` is the current state, and `configPaths` lists the config files.

### 2. Determine the target state

- If the user passed `on` → target = `true`
- If the user passed `off` → target = `false`
- If no argument → invert the current `session.enabled` value

### 3. Ask where to save

Ask the user, showing the real paths from `configPaths`:

> Where should session state be saved?
> 1. **Project-local** (`configPaths.opencode`)
> 2. **User-global** (`configPaths.user`)

Wait for the user's answer before proceeding.

### 4. Apply the change

Call the `capture_session_toggle` tool with `scope` set to `"project"` or `"user"` (the user's choice) and `enabled` set to the target state. It returns JSON with `scope`, `path`, `enabled`, `effective`, and optionally `shadowedBy`.

### 5. Confirm

Tell the user:
- "Session capture is now **ON**." (if the target is `true`) or "Session capture is now **OFF**." (if `false`).
- Which config file was updated (`path`).
- If `effective` differs from `enabled`, warn that the `shadowedBy` layer still overrides the change, and offer to write that layer instead.
- Timing: capture follows the new value from the next time the session goes idle — no restart is needed. A session document for an already-running session is created at that idle.

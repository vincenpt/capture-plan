// runtime.ts — Runtime-neutral access to process inputs shared by the core and both hosts.
//
// Deliberately imports nothing from ./types.ts: types.ts derives PLUGIN_ROOT from
// pluginRoot() here, so a reverse import would create a cycle.

import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * Reads all of stdin as UTF-8 text.
 *
 * Returns `""` when there is nothing to read or when stdin is unreadable
 * (e.g. a non-blocking or TTY stdin, where the read fails instead of returning
 * data). The async signature matches the former entrypoint call sites.
 */
export async function readStdin(): Promise<string> {
  try {
    return readFileSync(0, "utf8")
  } catch {
    return ""
  }
}

/**
 * Absolute path of the plugin root — the directory containing `capture-plan.toml`.
 *
 * Prefers `CLAUDE_PLUGIN_ROOT` (set by Claude Code for plugin hooks) to avoid
 * symlink-resolution issues; otherwise derives the repo root from this module's
 * location (`<root>/hooks/lib/runtime.ts` → two levels up).
 */
export function pluginRoot(): string {
  return process.env.CLAUDE_PLUGIN_ROOT || resolve(fileURLToPath(new URL("../..", import.meta.url)))
}

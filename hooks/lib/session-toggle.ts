// session-toggle.ts — Harness-neutral writer for `[session] enabled`.
// Imports config.ts/toml-writer.ts directly (not the shared.ts barrel) so the OpenCode
// plugin can use it without pulling in Claude-only hook machinery.

import { join } from "node:path"
import { loadConfig, loadToml, userGlobalConfigPath } from "./config.ts"
import { setTomlValue } from "./toml-writer.ts"

/** Which config layer a toggle writes to. */
export type ToggleScope = "project" | "user"

/** Project-local config directory for the host harness. */
export type ProjectConfigDir = ".claude" | ".opencode"

/** Outcome of a session toggle write. */
export interface SessionToggleResult {
  /** Layer that was written. */
  scope: ToggleScope
  /** Absolute path of the file that was written. */
  path: string
  /** The value that was written. */
  enabled: boolean
  /** The effective `session.enabled` after the cascade is resolved (unset counts as false). */
  effective: boolean
  /** Path of a higher-priority layer whose `[session] enabled` overrides the write, if any. */
  shadowedBy?: string
}

/** Reads `[session] enabled` from a raw TOML layer, returning undefined unless it is a boolean. */
function readSessionEnabled(layer: Record<string, unknown> | null): boolean | undefined {
  const session = layer?.session
  if (typeof session !== "object" || session === null || Array.isArray(session)) return undefined
  const value = (session as Record<string, unknown>).enabled
  return typeof value === "boolean" ? value : undefined
}

/**
 * Set `[session] enabled` in the project-local or user-global capture-plan config and report
 * the resulting effective value. Layer priority, low to high, is user, `.claude`, `.opencode`;
 * `shadowedBy` names the highest-priority layer above the written one that sets the key.
 */
export async function setSessionEnabled(opts: {
  scope: ToggleScope
  enabled: boolean
  directory: string
  projectDir: ProjectConfigDir
}): Promise<SessionToggleResult> {
  const { scope, enabled, directory, projectDir } = opts

  const userPath = userGlobalConfigPath()
  const claudePath = join(directory, ".claude", "capture-plan.toml")
  const opencodePath = join(directory, ".opencode", "capture-plan.toml")
  const layers = [userPath, claudePath, opencodePath]

  const path = scope === "user" ? userPath : join(directory, projectDir, "capture-plan.toml")
  setTomlValue(path, "session", "enabled", enabled)

  const effective = (await loadConfig(directory)).session.enabled ?? false

  let shadowedBy: string | undefined
  for (const candidate of layers.slice(layers.indexOf(path) + 1).reverse()) {
    if (readSessionEnabled(await loadToml(candidate)) !== undefined) {
      shadowedBy = candidate
      break
    }
  }

  const result: SessionToggleResult = { scope, path, enabled, effective }
  if (shadowedBy !== undefined) result.shadowedBy = shadowedBy
  return result
}

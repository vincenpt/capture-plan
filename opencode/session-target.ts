// session-target.ts — Resolve what a capture or runtime tool needs to know about a session

/** Narrow an unknown value to a plain object record, else null. */
function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

/** A non-blank trimmed string, else null. */
function asNonBlank(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null
}

/** What a capture needs to know about a session before running. */
export interface SessionTarget {
  /** True for a subagent child session (`parentID` set); its work belongs to the parent. */
  isChild: boolean
  /** The session's own working directory, when the lookup succeeded. */
  directory: string | null
}

/** A directory reduced for comparison: forward slashes, no trailing separator, and
 *  case-folded on Windows (where the filesystem is case-insensitive). */
function comparableDirectory(directory: string, platform: NodeJS.Platform): string {
  const slashed = directory.trim().replace(/\\/g, "/").replace(/\/+$/, "")
  return platform === "win32" ? slashed.toLowerCase() : slashed
}

/**
 * True when this plugin instance owns a session in `sessionDirectory`.
 *
 * OpenCode loads one plugin instance per location (project directory), and every instance
 * receives every session's events, so without this check each loaded location captured
 * every session once — duplicate plan folders racing for the same counter. An instance owns
 * exactly the sessions in its own location. A session whose directory is unknown is claimed
 * (better a rare duplicate than a dropped capture).
 */
export function ownsDirectory(
  location: string,
  sessionDirectory: string | null,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (sessionDirectory === null) return true
  return comparableDirectory(location, platform) === comparableDirectory(sessionDirectory, platform)
}

/** Look the session up via `ctx.session.get`. A failed lookup yields an unknown target
 *  (not a child, no directory) so the caller falls back rather than dropping the capture. */
export async function resolveSessionTarget(
  ctx: { session: { get(o: { sessionID: string }): Promise<unknown> } },
  sessionID: string,
): Promise<SessionTarget> {
  try {
    const info = asRecord(await ctx.session.get({ sessionID }))
    return {
      isChild: asNonBlank(info?.parentID) !== null,
      directory: asNonBlank(asRecord(info?.location)?.directory),
    }
  } catch {
    return { isChild: false, directory: null }
  }
}

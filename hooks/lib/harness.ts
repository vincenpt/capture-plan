// harness.ts — Injectable harness-identity seam
//
// The harness (Claude Code vs OpenCode) that captured a note is recorded in its
// frontmatter so the two sources are distinguishable in the vault. The public
// delegator (getHarnessInfo) forwards to a pluggable provider: the default derives
// identity from `claude --version`, while the OpenCode plugin swaps in its own
// provider via setHarnessInfoProvider. formatProvenanceYaml renders the identity +
// version as YAML lines (`harness:` plus `cc_version:`/`oc_version:`).

import { runCommandSync } from "./spawn.ts"

/** Identity of the harness that captured a note: Claude Code or OpenCode. */
export type HarnessName = "claude" | "opencode"

/** Harness identity plus its version, carried into note frontmatter. */
export interface HarnessInfo {
  harness: HarnessName
  version?: string
}

/** Parse Claude Code version from `claude --version` output (e.g. "2.1.89 (Claude Code)"). */
export function parseCcVersion(raw: string): string | undefined {
  const match = raw.trim().match(/^(\d+\.\d+\.\d+)/)
  return match ? `v${match[1]}` : undefined
}

/** Detect the installed Claude Code version by running `claude --version`. */
export function detectCcVersion(): string | undefined {
  try {
    const result = runCommandSync(["claude", "--version"])
    if (result.exitCode !== 0) return undefined
    return parseCcVersion(result.stdout)
  } catch {
    return undefined
  }
}

/** Format harness provenance as YAML frontmatter lines:
 *  `\nharness: claude\ncc_version: "v1.0.28"` or `\nharness: opencode\noc_version: "0.1.0"`.
 *  When `version` is absent only the `harness:` line is emitted. */
export function formatProvenanceYaml(info: HarnessInfo): string {
  const versionKey = info.harness === "opencode" ? "oc_version" : "cc_version"
  const versionLine = info.version ? `\n${versionKey}: "${info.version}"` : ""
  return `\nharness: ${info.harness}${versionLine}`
}

let activeProvider: (() => HarnessInfo) | null = null

/** Replace the harness-info provider. Passing null restores the default (Claude, detected version). */
export function setHarnessInfoProvider(fn: (() => HarnessInfo) | null): void {
  activeProvider = fn
}

/** Return the active harness info (defaults to Claude with the detected version). */
export function getHarnessInfo(): HarnessInfo {
  if (activeProvider) return activeProvider()
  return { harness: "claude", version: detectCcVersion() }
}

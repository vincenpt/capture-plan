import { describe, expect, it, spyOn } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { readVaultNote, readVaultNoteRaw } from "../lib/obsidian.ts"

/**
 * Guards the "vault access goes through the Obsidian CLI only" rule.
 *
 * Regression context: the plugin used to resolve the vault's filesystem path via
 * `obsidian vault info=path` and then read it with `node:fs`. That path is the one the
 * *Obsidian process* sees, which is not the caller's path namespace when the CLI crosses
 * a boundary (a WSL client driving a Windows Obsidian, a container, a remote vault).
 * Every such read threw ENOENT, every call site swallowed it in a `catch {}`, and the
 * plugin silently degraded: session-doc counters all collapsed to `001`, journal callouts
 * duplicated instead of grouping revisions, and four skills reported "nothing to do"
 * against a full vault.
 *
 * The first two tests are deliberately source-level. The bug was invisible at runtime on
 * a machine where both namespaces coincide, so only a structural check fails everywhere.
 */

const HOOKS_DIR = join(import.meta.dir, "..")

/** Recursively collect .ts source files under hooks/, excluding tests. */
function sourceFiles(): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith(".ts")) out.push(full)
    }
  }
  walk(HOOKS_DIR)
  return out
}

/** Read a source file with comment-only lines stripped, so prose mentioning a
 *  removed API doesn't read as a usage of it. */
function code(file: string): string {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => {
      const t = line.trim()
      return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*")
    })
    .join("\n")
}

/** Source files (relative to hooks/) whose code contains `needle`. */
function filesContaining(needle: string): string[] {
  return sourceFiles()
    .filter((f) => code(f).includes(needle))
    .map((f) => f.slice(HOOKS_DIR.length + 1))
}

describe("vault access is CLI-only", () => {
  it("no source file resolves the vault's filesystem path via the CLI", () => {
    // `vault info=path` is the exact call that leaked a foreign-namespace path.
    expect(filesContaining("info=path")).toEqual([])
  })

  it("getVaultPath is not reintroduced", () => {
    expect(filesContaining("getVaultPath")).toEqual([])
  })

  it("readVaultNoteRaw does not trim, so read-modify-write stays lossless", () => {
    const spy = spyOn(Bun, "spawnSync").mockReturnValue({
      exitCode: 0,
      success: true,
      stdout: Buffer.from("body\n\n\n"),
      stderr: Buffer.from(""),
    } as unknown as ReturnType<typeof Bun.spawnSync>)
    try {
      expect(readVaultNoteRaw("Journal/2026/04-April/04-Friday")).toBe("body\n\n\n")
    } finally {
      spy.mockRestore()
    }
  })

  it("readVaultNote trims, so it must not be used for read-modify-write", () => {
    const spy = spyOn(Bun, "spawnSync").mockReturnValue({
      exitCode: 0,
      success: true,
      stdout: Buffer.from("body\n\n\n"),
      stderr: Buffer.from(""),
    } as unknown as ReturnType<typeof Bun.spawnSync>)
    try {
      expect(readVaultNote("Journal/2026/04-April/04-Friday")).toBe("body")
    } finally {
      spy.mockRestore()
    }
  })

  it("readVaultNoteRaw returns null on the CLI's zero-exit error output", () => {
    const spy = spyOn(Bun, "spawnSync").mockReturnValue({
      exitCode: 0,
      success: true,
      stdout: Buffer.from('Error: File "missing.md" not found.'),
      stderr: Buffer.from(""),
    } as unknown as ReturnType<typeof Bun.spawnSync>)
    try {
      expect(readVaultNoteRaw("missing")).toBeNull()
    } finally {
      spy.mockRestore()
    }
  })
})

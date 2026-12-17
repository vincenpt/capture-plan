// spawn.ts — cross-runtime process spawning via `node:child_process`
//
// This module is shared by the Bun-based Claude Code hooks and the Node-based
// OpenCode plugin, so it must never touch `Bun.*`. It mirrors the subset of the
// `Bun.spawnSync` / `Bun.spawn` contract the rest of the core relies on.

import { spawn, spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { Readable } from "node:stream"

/** Result of a command run to completion. */
export interface SyncResult {
  stdout: string
  stderr: string
  exitCode: number
  success: boolean
}

/** Handle onto a spawned child process; mirrors the Bun.spawn surface the core uses.
 *  `stdout`/`stderr` are web streams, so `new Response(handle.stdout).text()` works. */
export interface SpawnHandle {
  stdout: ReadableStream<Uint8Array>
  stderr: ReadableStream<Uint8Array>
  exited: Promise<number>
  kill(): void
  pid: number
}

/** Convert a Node readable into a web ReadableStream, tolerating a missing stream. */
function toWebStream(stream: Readable | null): ReadableStream<Uint8Array> {
  if (!stream) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close()
      },
    })
  }
  // Node types toWeb() as ReadableStream<any>; the byte payload is Uint8Array at runtime.
  return Readable.toWeb(stream) as unknown as ReadableStream<Uint8Array>
}

/** Resolve Obsidian's console client instead of its GUI executable on Windows.
 *
 *  Returns the install's path WITHOUT an extension. Bun (the Claude hooks) cannot spawn a
 *  `.com` file at all ("Executable not found in $PATH") and resolves the extensionless path
 *  to `Obsidian.exe`, which also serves CLI commands; Node (the OpenCode plugin) tries `.com`
 *  first and so keeps using the console client. */
export function obsidianCommand(): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA
    if (localAppData) {
      const consoleClient = join(localAppData, "Programs", "Obsidian", "Obsidian.com")
      if (existsSync(consoleClient)) return consoleClient.slice(0, -".com".length)
    }
  }
  return "obsidian"
}

/** Run `cmd` to completion, where `cmd` is the full argv array
 *  (e.g. `runCommandSync(["node", "-e", "..."])`), and capture its output. */
export function runCommandSync(cmd: string[], opts?: { cwd?: string; input?: string }): SyncResult {
  const [command, ...args] = cmd
  const result = spawnSync(command, args, {
    cwd: opts?.cwd,
    input: opts?.input,
    windowsHide: true,
  })
  const stdout = result.stdout ? result.stdout.toString() : ""
  const stderr = result.stderr ? result.stderr.toString() : ""
  const exitCode = result.status ?? 1
  return { stdout, stderr, exitCode, success: result.error === undefined && exitCode === 0 }
}

/** Spawn `cmd` (full argv array) without waiting, returning a handle whose
 *  `stdout`/`stderr` are web streams and whose `exited` resolves to the exit code.
 *  When `opts.input` is given it is written to the child's stdin, which is then closed. */
export function runCommand(cmd: string[], opts?: { input?: string }): SpawnHandle {
  const [command, ...args] = cmd
  const child = spawn(command, args, {
    stdio: opts?.input === undefined ? ["ignore", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
    windowsHide: true,
  })

  if (opts?.input !== undefined) child.stdin?.end(opts.input)

  const exited = new Promise<number>((resolve) => {
    child.once("error", () => resolve(1))
    child.once("close", (code) => resolve(code ?? 1))
  })

  return {
    stdout: toWebStream(child.stdout),
    stderr: toWebStream(child.stderr),
    exited,
    kill: () => {
      child.kill()
    },
    pid: child.pid ?? -1,
  }
}

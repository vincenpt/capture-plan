import { describe, expect, it } from "bun:test"
import { runCommand, runCommandSync } from "../lib/spawn.ts"

describe("runCommandSync", () => {
  it("captures stdout, success, and exit code", () => {
    const result = runCommandSync(["node", "-e", "process.stdout.write('hi')"])
    expect(result.stdout).toBe("hi")
    expect(result.stderr).toBe("")
    expect(result.exitCode).toBe(0)
    expect(result.success).toBe(true)
  })

  it("reports a non-zero exit and captures stderr", () => {
    const result = runCommandSync(["node", "-e", "process.stderr.write('boom'); process.exit(3)"])
    expect(result.exitCode).toBe(3)
    expect(result.success).toBe(false)
    expect(result.stderr).toBe("boom")
  })

  it("feeds input to the child's stdin", () => {
    const result = runCommandSync(
      [
        "node",
        "-e",
        "let d='';process.stdin.on('data',(c)=>d+=c);process.stdin.on('end',()=>process.stdout.write(d.toUpperCase()))",
      ],
      { input: "hi" },
    )
    expect(result.stdout).toBe("HI")
    expect(result.success).toBe(true)
  })
})

describe("runCommand", () => {
  it("exposes stdout as a web stream and resolves exited with the exit code", async () => {
    const handle = runCommand(["node", "-e", "process.stdout.write('hello'); process.exit(0)"])
    const [stdout, exitCode] = await Promise.all([
      new Response(handle.stdout).text(),
      handle.exited,
    ])
    expect(stdout).toBe("hello")
    expect(exitCode).toBe(0)
  })

  it("feeds input to the child's stdin", async () => {
    const handle = runCommand(
      [
        "node",
        "-e",
        "let d='';process.stdin.on('data',(c)=>d+=c);process.stdin.on('end',()=>process.stdout.write(d.toUpperCase()))",
      ],
      { input: "hi" },
    )
    const [stdout, exitCode] = await Promise.all([
      new Response(handle.stdout).text(),
      handle.exited,
    ])
    expect(stdout).toBe("HI")
    expect(exitCode).toBe(0)
  })

  it("kill() terminates a long-running child so exited settles", async () => {
    const handle = runCommand(["node", "-e", "setInterval(() => {}, 1000)"])
    handle.kill()
    // Signal death is tolerant here: just require `exited` to settle with a number.
    const settled = await Promise.race([
      handle.exited,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 5000)),
    ])
    expect(settled).not.toBe("timeout")
    expect(typeof settled).toBe("number")
  })
})

describe("missing executable", () => {
  // The Obsidian / claude CLIs may simply not be installed; the wrapper must report a
  // failure rather than throw (or, for the async form, leave `exited` pending forever).
  const MISSING = "capture-plan-definitely-missing-binary-xyz"

  it("runCommandSync reports failure with exit code 1", () => {
    const result = runCommandSync([MISSING, "--version"])
    expect(result.success).toBe(false)
    expect(result.exitCode).toBe(1)
    expect(result.stdout).toBe("")
  })

  it("runCommand resolves exited with 1 instead of throwing", async () => {
    const handle = runCommand([MISSING, "--version"])
    const settled = await Promise.race([
      handle.exited,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 5000)),
    ])
    expect(settled).toBe(1)
  })

  it("runCommand with stdin input still settles with 1", async () => {
    const handle = runCommand([MISSING], { input: "payload" })
    const settled = await Promise.race([
      handle.exited,
      new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 5000)),
    ])
    expect(settled).toBe(1)
  })
})

import { afterEach, describe, expect, it, spyOn } from "bun:test"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { appendOrCreateCalloutAsync } from "../lib/obsidian-async.ts"
import * as spawn from "../lib/spawn.ts"

const tempDir = join(tmpdir(), `capture-async-journal-${process.pid}`)
const journalPath = join(tempDir, "journal.md")
const revision = "> - Done: [[Plans/001/summary|Summary]]"
const original = "> [!plan]+ Plan title\n> `project`\n>\n> - Started\n"

/** Mock an asynchronous CLI result, with `create` failing to simulate a timeout. */
function mockFailedCreate(): ReturnType<typeof spyOn> {
  return spyOn(spawn, "runCommand").mockImplementation((cmd: string[]) => {
    const stream = (text: string) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(text))
          controller.close()
        },
      })
    return {
      stdout: stream(""),
      stderr: stream(""),
      exited: Promise.resolve(cmd.includes("create") ? 1 : 0),
      kill: () => {},
      pid: 1,
    }
  })
}

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true })
})

describe("appendOrCreateCalloutAsync", () => {
  it("falls back to appending when rewriting an existing callout fails", async () => {
    mkdirSync(tempDir, { recursive: true })
    writeFileSync(journalPath, original)
    const spy = mockFailedCreate()
    const calls: string[][] = []
    spy.mockImplementation((cmd: string[]) => {
      calls.push([...cmd])
      const stream = (text: string) =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(text))
            controller.close()
          },
        })
      return {
        stdout: stream(""),
        stderr: stream(""),
        exited: Promise.resolve(cmd.includes("create") ? 1 : 0),
        kill: () => {},
        pid: 1,
      }
    })
    try {
      await appendOrCreateCalloutAsync(
        "Plan title",
        revision,
        "project",
        "opencode",
        "journal",
        tempDir,
        "vault",
      )
    } finally {
      spy.mockRestore()
    }

    const creates = calls.filter((cmd) => cmd.includes("create"))
    const appends = calls.filter((cmd) => cmd.includes("append"))
    expect(creates.length).toBe(1)
    expect(appends.length).toBe(1)
    expect(appends[0].some((arg) => arg.includes("Plans/001/summary"))).toBe(true)
  })
})

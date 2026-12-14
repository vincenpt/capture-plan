import { afterEach, describe, expect, it, spyOn } from "bun:test"
import * as fs from "node:fs"
import { existsSync } from "node:fs"
import { isAbsolute, join } from "node:path"
import { pluginRoot, readStdin } from "../lib/runtime.ts"

const originalPluginRoot = process.env.CLAUDE_PLUGIN_ROOT

afterEach(() => {
  if (originalPluginRoot === undefined) delete process.env.CLAUDE_PLUGIN_ROOT
  else process.env.CLAUDE_PLUGIN_ROOT = originalPluginRoot
})

describe("readStdin", () => {
  it("returns all of stdin as utf8 text", async () => {
    const spy = spyOn(fs, "readFileSync").mockImplementation(
      (() => '{"hook":"payload"}') as typeof fs.readFileSync,
    )
    const text = await readStdin()
    expect(text).toBe('{"hook":"payload"}')
    expect(spy).toHaveBeenCalledWith(0, "utf8")
    spy.mockRestore()
  })

  it("returns an empty string when stdin has no data", async () => {
    const spy = spyOn(fs, "readFileSync").mockImplementation((() => "") as typeof fs.readFileSync)
    expect(await readStdin()).toBe("")
    spy.mockRestore()
  })

  it("returns an empty string when stdin cannot be read (non-TTY/EAGAIN)", async () => {
    const spy = spyOn(fs, "readFileSync").mockImplementation((() => {
      throw Object.assign(new Error("resource temporarily unavailable"), { code: "EAGAIN" })
    }) as typeof fs.readFileSync)
    expect(await readStdin()).toBe("")
    spy.mockRestore()
  })
})

describe("pluginRoot", () => {
  it("returns CLAUDE_PLUGIN_ROOT when it is set", () => {
    process.env.CLAUDE_PLUGIN_ROOT = "/tmp/claude-plugin-root"
    expect(pluginRoot()).toBe("/tmp/claude-plugin-root")
  })

  it("falls back to the repo root (the directory containing capture-plan.toml)", () => {
    delete process.env.CLAUDE_PLUGIN_ROOT
    const root = pluginRoot()
    expect(isAbsolute(root)).toBe(true)
    expect(existsSync(join(root, "capture-plan.toml"))).toBe(true)
  })
})

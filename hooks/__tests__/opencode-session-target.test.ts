import { describe, expect, it } from "bun:test"
import { ownsDirectory } from "../../opencode/session-target.ts"

describe("ownsDirectory", () => {
  it("owns a session in exactly the plugin's own location", () => {
    expect(ownsDirectory("/proj/a", "/proj/a", "linux")).toBe(true)
  })

  it("does not own a session in another location", () => {
    expect(ownsDirectory("/proj/a", "/proj/b", "linux")).toBe(false)
  })

  it("does not own a session in a parent or child directory", () => {
    expect(ownsDirectory("/proj/a", "/proj", "linux")).toBe(false)
    expect(ownsDirectory("/proj/a", "/proj/a/sub", "linux")).toBe(false)
  })

  it("ignores separator style and a trailing separator", () => {
    // OpenCode reports the plugin location with backslashes and the session's with slashes.
    expect(ownsDirectory("C:\\Users\\me\\oc-live", "C:/Users/me/oc-live/", "win32")).toBe(true)
  })

  it("compares case-insensitively on Windows only", () => {
    expect(ownsDirectory("C:\\Proj\\A", "c:/proj/a", "win32")).toBe(true)
    expect(ownsDirectory("/Proj/A", "/proj/a", "linux")).toBe(false)
  })

  it("claims a session whose directory is unknown rather than dropping it", () => {
    expect(ownsDirectory("/proj/a", null, "linux")).toBe(true)
  })
})

// summarizer.test.ts — Injectable summarization seam

import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test"
import * as spawn from "../lib/spawn.ts"
import {
  claudeSummarizer,
  getSummarizer,
  type Summarizer,
  setSummarizer,
  summarizeSession,
  summarizeWithClaude,
} from "../lib/summarizer.ts"

const savedMock = process.env.CAPTURE_PLAN_MOCK_SUMMARIZE

beforeEach(() => {
  delete process.env.CAPTURE_PLAN_MOCK_SUMMARIZE
})

afterEach(() => {
  setSummarizer(null)
  if (savedMock === undefined) delete process.env.CAPTURE_PLAN_MOCK_SUMMARIZE
  else process.env.CAPTURE_PLAN_MOCK_SUMMARIZE = savedMock
})

describe("summarizer seam", () => {
  it("defaults to claudeSummarizer", () => {
    expect(getSummarizer()).toBe(claudeSummarizer)
  })

  it("injected summarizer is used without invoking claude", async () => {
    const spawnSpy = spyOn(spawn, "runCommand")
    try {
      const custom: Summarizer = {
        summarize: async () => ({ summary: "custom", tags: "x,y" }),
        summarizeSession: async () => ({ title: "t", summary: "s", tags: "a" }),
      }
      setSummarizer(custom)

      expect(await summarizeWithClaude("content", "system")).toEqual({
        summary: "custom",
        tags: "x,y",
      })
      expect(await summarizeSession("prompt", "reply")).toEqual({
        title: "t",
        summary: "s",
        tags: "a",
      })
      expect(spawnSpy).not.toHaveBeenCalled()
    } finally {
      spawnSpy.mockRestore()
    }
  })

  it("a throwing injected summarize still yields the fallback", async () => {
    const custom: Summarizer = {
      summarize: async () => {
        throw new Error("boom")
      },
      summarizeSession: async () => null,
    }
    setSummarizer(custom)

    const result = await summarizeWithClaude("Fallback content here", "system")
    expect(result.summary).toBe("Fallback content here")
    expect(result.tags).toBe("")
  })

  it("setSummarizer(null) restores the default", () => {
    const custom: Summarizer = {
      summarize: async () => ({ summary: "", tags: "" }),
      summarizeSession: async () => null,
    }
    setSummarizer(custom)
    expect(getSummarizer()).toBe(custom)
    setSummarizer(null)
    expect(getSummarizer()).toBe(claudeSummarizer)
  })
})

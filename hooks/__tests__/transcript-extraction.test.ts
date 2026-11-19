import { describe, expect, it } from "bun:test"
import {
  collectAllAssistantText,
  collectChangedFiles,
  collectExecutionStats,
  countRealPrompts,
  type ExecutionStats,
  extractConclusionText,
  extractFirstExchange,
  extractLastAssistantText,
  extractLaterTurnReply,
  selectDoneText,
  type TranscriptEntry,
} from "../transcript.ts"
import { assistantEntry, humanEntry, slashCommandEntry } from "./helpers/transcript-helpers.ts"

describe("extractLastAssistantText", () => {
  it("returns text from last assistant message", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "First text" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Last text" }],
        },
      },
    ]
    expect(extractLastAssistantText(entries, 0)).toBe("Last text")
  })

  it("joins multiple text blocks with double newline", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Part 1" },
            { type: "tool_use", name: "Read" },
            { type: "text", text: "Part 2" },
          ],
        },
      },
    ]
    expect(extractLastAssistantText(entries, 0)).toBe("Part 1\n\nPart 2")
  })

  it("ignores tool_use blocks", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", name: "Edit" },
            { type: "text", text: "Result" },
          ],
        },
      },
    ]
    expect(extractLastAssistantText(entries, 0)).toBe("Result")
  })

  it("returns empty string when no text blocks found", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "Edit" }],
        },
      },
    ]
    expect(extractLastAssistantText(entries, 0)).toBe("")
  })

  it("only searches after the given index", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Before" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
    ]
    // afterIdx=1, nothing after it
    expect(extractLastAssistantText(entries, 1)).toBe("")
  })

  it("skips human entries when walking backwards", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "The answer" }],
        },
      },
      { type: "human", message: { role: "user", content: "thanks" } },
    ]
    expect(extractLastAssistantText(entries, 0)).toBe("The answer")
  })
})

describe("collectChangedFiles", () => {
  it("extracts file paths from Edit tool_use blocks", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              name: "Edit",
              input: { file_path: "/src/app.ts" },
            },
          ],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              name: "Write",
              input: { file_path: "/src/new.ts" },
            },
          ],
        },
      },
    ]
    expect(collectChangedFiles(entries, 0)).toEqual(["/src/app.ts", "/src/new.ts"])
  })

  it("deduplicates files edited multiple times", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              name: "Edit",
              input: { file_path: "/src/app.ts" },
            },
          ],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              name: "Edit",
              input: { file_path: "/src/app.ts" },
            },
          ],
        },
      },
    ]
    expect(collectChangedFiles(entries, 0)).toEqual(["/src/app.ts"])
  })

  it("ignores Bash and Read tool blocks", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              name: "Bash",
              input: { command: "git status" },
            },
          ],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              name: "Read",
              input: { file_path: "/src/app.ts" },
            },
          ],
        },
      },
    ]
    expect(collectChangedFiles(entries, 0)).toEqual([])
  })

  it("returns empty array when no file tools after index", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
    ]
    expect(collectChangedFiles(entries, 0)).toEqual([])
  })

  it("only checks entries after afterIdx", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              name: "Edit",
              input: { file_path: "/before.ts" },
            },
          ],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
    ]
    expect(collectChangedFiles(entries, 1)).toEqual([])
  })
})

describe("collectAllAssistantText", () => {
  it("collects text from ALL assistant entries after index", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Editing files now" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "All done" }],
        },
      },
    ]
    expect(collectAllAssistantText(entries, 0)).toBe("Editing files now\n\nAll done")
  })

  it("skips human entries", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Working" }],
        },
      },
      { type: "human", message: { role: "user", content: "ok" } },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Done" }],
        },
      },
    ]
    expect(collectAllAssistantText(entries, 0)).toBe("Working\n\nDone")
  })

  it("returns empty string when no text blocks after index", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "Edit" }],
        },
      },
    ]
    expect(collectAllAssistantText(entries, 0)).toBe("")
  })

  it("only searches after the given index", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Before" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
    ]
    expect(collectAllAssistantText(entries, 1)).toBe("")
  })
})

describe("collectExecutionStats", () => {
  it("returns all fields populated", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Editing now" },
            {
              type: "tool_use",
              name: "Edit",
              input: { file_path: "/src/app.ts" },
            },
          ],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "All done" }],
        },
      },
    ]
    const stats = collectExecutionStats(entries, 0)
    expect(stats.filesChanged).toEqual(["/src/app.ts"])
    expect(stats.allAssistantText).toBe("Editing now\n\nAll done")
    expect(stats.lastAssistantText).toBe("All done")
    expect(stats.conclusionText).toBe("Editing now\n\nAll done")
  })

  it("handles empty transcript after ExitPlanMode", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
    ]
    const stats = collectExecutionStats(entries, 0)
    expect(stats.filesChanged).toEqual([])
    expect(stats.allAssistantText).toBe("")
    expect(stats.lastAssistantText).toBe("")
    expect(stats.conclusionText).toBe("")
  })
})

describe("extractConclusionText", () => {
  it("collects text from last 3 assistant entries", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Step 1" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Step 2" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Final summary" }],
        },
      },
    ]
    expect(extractConclusionText(entries, 0)).toBe("Step 1\n\nStep 2\n\nFinal summary")
  })

  it("skips tool-only assistant entries", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Working on it" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "TaskUpdate" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Here is what was fixed" }],
        },
      },
    ]
    expect(extractConclusionText(entries, 0)).toBe("Working on it\n\nHere is what was fixed")
  })

  it("skips human entries", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "First" }],
        },
      },
      { type: "human", message: { role: "user", content: "ok" } },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Second" }],
        },
      },
    ]
    expect(extractConclusionText(entries, 0)).toBe("First\n\nSecond")
  })

  it("returns text in chronological order", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "A" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "B" }],
        },
      },
    ]
    // Should be A then B, not B then A
    expect(extractConclusionText(entries, 0)).toBe("A\n\nB")
  })

  it("respects maxEntries parameter", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Old" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Recent" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Latest" }],
        },
      },
    ]
    // maxEntries=1 should only get the last one
    expect(extractConclusionText(entries, 0, 1)).toBe("Latest")
    // maxEntries=2 should get last two
    expect(extractConclusionText(entries, 0, 2)).toBe("Recent\n\nLatest")
  })

  it("returns empty string when no text entries after index", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "Edit" }],
        },
      },
    ]
    expect(extractConclusionText(entries, 0)).toBe("")
  })

  it("only searches after the given index", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Before" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
    ]
    expect(extractConclusionText(entries, 1)).toBe("")
  })

  it("joins multiple text blocks within a single entry", () => {
    const entries: TranscriptEntry[] = [
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", name: "ExitPlanMode" }],
        },
      },
      {
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Part 1" },
            { type: "tool_use", name: "Read" },
            { type: "text", text: "Part 2" },
          ],
        },
      },
    ]
    expect(extractConclusionText(entries, 0)).toBe("Part 1\n\nPart 2")
  })
})

describe("extractFirstExchange", () => {
  it("returns typed prompt, its timestamp, and last assistant text of turn 1", () => {
    const entries: TranscriptEntry[] = [
      humanEntry({
        message: { role: "user", content: "fix the bug" },
        timestamp: "2026-11-19T09:14:00.000Z",
      }),
      assistantEntry({
        message: { role: "assistant", content: [{ type: "text", text: "looking" }] },
      }),
      assistantEntry({
        message: { role: "assistant", content: [{ type: "text", text: "fixed it" }] },
      }),
      humanEntry({ message: { role: "user", content: "thanks" } }),
      assistantEntry({
        message: { role: "assistant", content: [{ type: "text", text: "turn 2" }] },
      }),
    ]
    expect(extractFirstExchange(entries)).toEqual({
      prompt: "fix the bug",
      promptAt: "2026-11-19T09:14:00.000Z",
      reply: "fixed it",
    })
  })

  it("renders a slash command as /name args", () => {
    const result = extractFirstExchange([
      slashCommandEntry("superpowers:brainstorming", "Link sessions"),
    ])
    expect(result?.prompt).toBe("/superpowers:brainstorming Link sessions")
  })

  it("trims slash command args", () => {
    const result = extractFirstExchange([slashCommandEntry("code-review", "  2931142  ")])
    expect(result?.prompt).toBe("/code-review 2931142")
  })

  it("bare slash command has no trailing space", () => {
    expect(extractFirstExchange([slashCommandEntry("simplify")])?.prompt).toBe("/simplify")
  })

  it("skips isMeta, compact summary, local-command output, caveat, blank and tool-result-only entries", () => {
    const entries: TranscriptEntry[] = [
      humanEntry({ isMeta: true, message: { role: "user", content: "meta context" } }),
      humanEntry({
        isCompactSummary: true,
        message: { role: "user", content: "Summary of earlier work" },
      }),
      humanEntry({
        message: {
          role: "user",
          content: "<local-command-stdout>build ok</local-command-stdout>",
        },
      }),
      humanEntry({
        message: {
          role: "user",
          content:
            "Caveat: The messages below were generated by the user while running local commands.",
        },
      }),
      humanEntry({ message: { role: "user", content: "   " } }),
      humanEntry({ toolResults: [{ tool_use_id: "t1", content: "file contents" }] }),
      humanEntry({ message: { role: "user", content: "real prompt" } }),
    ]
    expect(extractFirstExchange(entries)?.prompt).toBe("real prompt")
  })

  it("strips system-reminder spans from typed text", () => {
    const entries: TranscriptEntry[] = [
      humanEntry({
        message: {
          role: "user",
          content: "<system-reminder>\nhook context\n</system-reminder>\n\nRefactor the loader",
        },
      }),
    ]
    expect(extractFirstExchange(entries)?.prompt).toBe("Refactor the loader")
  })

  it("skips a prompt that is only a system-reminder span", () => {
    const entries: TranscriptEntry[] = [
      humanEntry({
        message: {
          role: "user",
          content: "<system-reminder>only context</system-reminder>",
        },
      }),
      humanEntry({ message: { role: "user", content: "real prompt" } }),
    ]
    expect(extractFirstExchange(entries)?.prompt).toBe("real prompt")
  })

  it("reply is empty when turn 1 has no assistant text yet", () => {
    const entries: TranscriptEntry[] = [
      humanEntry({ message: { role: "user", content: "start" } }),
      assistantEntry({ tools: [{ name: "Read" }] }),
      humanEntry({ message: { role: "user", content: "next" } }),
      assistantEntry({
        message: { role: "assistant", content: [{ type: "text", text: "turn 2" }] },
      }),
    ]
    const result = extractFirstExchange(entries)
    expect(result?.prompt).toBe("start")
    expect(result?.reply).toBe("")
  })

  it("joins multiple text blocks of the final reply entry", () => {
    const entries: TranscriptEntry[] = [
      humanEntry({ message: { role: "user", content: "explain" } }),
      assistantEntry({
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Part 1" },
            { type: "tool_use", name: "Read" },
            { type: "text", text: "Part 2" },
          ],
        },
      }),
    ]
    expect(extractFirstExchange(entries)?.reply).toBe("Part 1\n\nPart 2")
  })

  it("omits promptAt when the prompt entry has no timestamp", () => {
    const entries: TranscriptEntry[] = [
      humanEntry({ timestamp: undefined, message: { role: "user", content: "no clock" } }),
    ]
    expect(extractFirstExchange(entries)?.promptAt).toBeUndefined()
  })

  it("skips a local slash command and uses the next typed prompt", () => {
    const entries: TranscriptEntry[] = [
      slashCommandEntry("clear"),
      humanEntry({
        message: {
          role: "user",
          content: "<local-command-stdout></local-command-stdout>",
        },
      }),
      humanEntry({ message: { role: "user", content: "real prompt" } }),
      assistantEntry({
        message: { role: "assistant", content: [{ type: "text", text: "that reply" }] },
      }),
    ]
    expect(extractFirstExchange(entries)).toEqual({
      prompt: "real prompt",
      promptAt: "2026-03-30T14:01:00.000Z",
      reply: "that reply",
    })
  })

  it("keeps replies after an interrupt marker in turn 1", () => {
    const entries: TranscriptEntry[] = [
      humanEntry({ message: { role: "user", content: "fix it" } }),
      assistantEntry({
        message: { role: "assistant", content: [{ type: "text", text: "partial" }] },
      }),
      humanEntry({ message: { role: "user", content: "[Request interrupted by user]" } }),
      assistantEntry({
        message: { role: "assistant", content: [{ type: "text", text: "late reply" }] },
      }),
      humanEntry({ message: { role: "user", content: "next question" } }),
    ]
    expect(extractFirstExchange(entries)).toEqual({
      prompt: "fix it",
      promptAt: "2026-03-30T14:01:00.000Z",
      reply: "late reply",
    })
  })

  it("never uses an interrupt marker as the first prompt", () => {
    const entries: TranscriptEntry[] = [
      humanEntry({ message: { role: "user", content: "[Request interrupted by user]" } }),
      humanEntry({ message: { role: "user", content: "real prompt" } }),
    ]
    expect(extractFirstExchange(entries)?.prompt).toBe("real prompt")
  })

  it("skips bash-mode and notification entries as prompts", () => {
    const user = (content: string) => humanEntry({ message: { role: "user", content } })
    const entries: TranscriptEntry[] = [
      user("<bash-input>git status</bash-input>"),
      user("<bash-stdout>On branch main</bash-stdout><bash-stderr></bash-stderr>"),
      user("<user-memory-input>remember tabs</user-memory-input>"),
      user("fix the loader"),
      assistantEntry({
        message: { role: "assistant", content: [{ type: "text", text: "working" }] },
      }),
      user(
        "<task-notification><task-id>b1</task-id><status>completed</status></task-notification>",
      ),
      assistantEntry({
        message: { role: "assistant", content: [{ type: "text", text: "loader fixed" }] },
      }),
    ]
    expect(extractFirstExchange(entries)).toEqual({
      prompt: "fix the loader",
      promptAt: "2026-03-30T14:01:00.000Z",
      reply: "loader fixed",
    })
    expect(countRealPrompts(entries)).toBe(1)
  })

  it("returns null with no real prompt", () => {
    expect(extractFirstExchange([assistantEntry()])).toBeNull()
    expect(extractFirstExchange([])).toBeNull()
  })

  it("ignores sidechain entries", () => {
    const entries: TranscriptEntry[] = [
      humanEntry({
        isSidechain: true,
        message: { role: "user", content: "subagent prompt" },
      }),
      assistantEntry({
        isSidechain: true,
        message: { role: "assistant", content: [{ type: "text", text: "subagent reply" }] },
      }),
      humanEntry({ message: { role: "user", content: "real prompt" } }),
      assistantEntry({
        message: { role: "assistant", content: [{ type: "text", text: "real reply" }] },
      }),
      assistantEntry({
        isSidechain: true,
        message: { role: "assistant", content: [{ type: "text", text: "late subagent reply" }] },
      }),
    ]
    expect(extractFirstExchange(entries)).toEqual({
      prompt: "real prompt",
      promptAt: "2026-03-30T14:01:00.000Z",
      reply: "real reply",
    })
  })
})

describe("extractLaterTurnReply", () => {
  const user = (content: string) => humanEntry({ message: { role: "user", content } })
  const text = (t: string) =>
    assistantEntry({ message: { role: "assistant", content: [{ type: "text", text: t }] } })
  const toolOnly = () => assistantEntry({ tools: [{ name: "Read" }] })

  it("returns the final text of the first later turn that has any, skipping empty turns", () => {
    const entries: TranscriptEntry[] = [
      user("first"),
      text("turn 1 text is ignored"),
      user("second"),
      toolOnly(),
      user("third"),
      text("turn 3 draft"),
      text("turn 3 final"),
      user("fourth"),
      text("turn 4 text"),
    ]
    expect(extractLaterTurnReply(entries)).toBe("turn 3 final")
  })

  it("returns the reply of the last turn when it is the first with text", () => {
    const entries = [user("first"), toolOnly(), user("second"), text("turn 2 reply")]
    expect(extractLaterTurnReply(entries)).toBe("turn 2 reply")
  })

  it("returns empty when no later turn has assistant text yet", () => {
    expect(extractLaterTurnReply([user("first"), toolOnly(), user("second"), toolOnly()])).toBe("")
    expect(extractLaterTurnReply([user("only"), text("turn 1 reply")])).toBe("")
  })
})

describe("countRealPrompts", () => {
  it("counts only real prompts, skipping meta, interrupts, and sidechains", () => {
    const entries: TranscriptEntry[] = [
      humanEntry({ isMeta: true, message: { role: "user", content: "skill body" } }),
      humanEntry({ message: { role: "user", content: "first" } }),
      assistantEntry(),
      humanEntry({ message: { role: "user", content: "[Request interrupted by user]" } }),
      humanEntry({ isSidechain: true, message: { role: "user", content: "subagent" } }),
      humanEntry({ message: { role: "user", content: "second" } }),
    ]
    expect(countRealPrompts(entries)).toBe(2)
  })

  it("returns 0 for an empty transcript", () => {
    expect(countRealPrompts([])).toBe(0)
  })
})

describe("selectDoneText", () => {
  const longText = "A".repeat(60) // > MIN_DONE_LENGTH (50)
  const shortText = "short"

  const makeStats = (overrides: Partial<ExecutionStats> = {}): ExecutionStats => ({
    filesChanged: [],
    allAssistantText: "",
    lastAssistantText: "",
    conclusionText: "",
    ...overrides,
  })

  it("prefers payload when long enough", () => {
    const stats = makeStats({
      conclusionText: `conclusion ${longText}`,
      lastAssistantText: `last ${longText}`,
    })
    expect(selectDoneText(`payload ${longText}`, stats, "summary")).toBe(`payload ${longText}`)
  })

  it("falls through to conclusionText when payload is short", () => {
    const stats = makeStats({ conclusionText: `conclusion ${longText}` })
    expect(selectDoneText(shortText, stats, "summary")).toBe(`conclusion ${longText}`)
  })

  it("falls through to lastAssistantText when conclusionText is short", () => {
    const stats = makeStats({ lastAssistantText: `last ${longText}` })
    expect(selectDoneText(shortText, stats, "summary")).toBe(`last ${longText}`)
  })

  it("falls through to summary as last resort", () => {
    const stats = makeStats()
    expect(selectDoneText(shortText, stats, "Haiku summary")).toBe("Haiku summary")
  })

  it("uses payload even when transcript text is also long", () => {
    const stats = makeStats({
      conclusionText: `conclusion ${longText}`,
      lastAssistantText: `last ${longText}`,
    })
    expect(selectDoneText(`payload ${longText}`, stats, "summary")).toBe(`payload ${longText}`)
  })
})

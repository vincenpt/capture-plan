import { describe, expect, it } from "bun:test"
import {
  type CalloutBlock,
  ensureMarkerOnBlock,
  findCalloutBlock,
  formatEntryTimeLabel,
  formatSessionCallout,
  formatSessionMarker,
  insertRevisionIntoBlock,
  mergeSessionIntoBlock,
  type SessionCalloutEntry,
} from "../lib/journal-session.ts"

const entry: SessionCalloutEntry = {
  shortId: "3f78c7aa",
  title: "Fix duplicate capture dirs",
  summary: "Tightened the guard.",
  tags: "capture-dirs",
  host: "host-a",
  project: "capture-plan",
  modelLabel: "opus-5-5",
  sessionDocPath: "Claude/Sessions/capture-plan/012-3f78c7aa",
  timeLabel: "9:14 AM",
}

function blockOf(lines: string[], q: { marker?: string; title?: string }): CalloutBlock {
  const b = findCalloutBlock(lines, q)
  if (!b) throw new Error("block not found")
  return b
}

describe("journal-session", () => {
  it("formats the marker", () => {
    expect(formatSessionMarker("3f78c7aa")).toBe("%%session:3f78c7aa%%")
  })

  it("formats a full session callout", () => {
    expect(formatSessionCallout(entry)).toBe(
      [
        "> [!session]+ 9:14 AM · Fix duplicate capture dirs",
        "> `capture-plan` · `host-a` · `opus-5-5` %%session:3f78c7aa%%",
        "> [[Claude/Sessions/capture-plan/012-3f78c7aa|session]]",
        "> Tightened the guard.",
        "> #capture-dirs",
      ].join("\n"),
    )
  })

  it("omits empty project/model and tag line", () => {
    expect(formatSessionCallout({ ...entry, project: "", modelLabel: "", tags: "" })).toBe(
      [
        "> [!session]+ 9:14 AM · Fix duplicate capture dirs",
        "> `host-a` %%session:3f78c7aa%%",
        "> [[Claude/Sessions/capture-plan/012-3f78c7aa|session]]",
        "> Tightened the guard.",
      ].join("\n"),
    )
  })

  it("time label adds date when prompt day differs", () => {
    expect(formatEntryTimeLabel(new Date(2026, 10, 17, 9, 14), new Date(2026, 10, 19))).toBe(
      "2026-11-17 9:14 AM",
    )
    expect(formatEntryTimeLabel(new Date(2026, 10, 19, 21, 5), new Date(2026, 10, 19))).toBe(
      "9:05 PM",
    )
  })

  it("finds block by marker even after header rename", () => {
    const lines = [
      "# Journal",
      "> [!plan]+ User renamed this",
      "> meta %%session:3f78c7aa%%",
      "> body",
      "",
      "> [!plan]+ Other",
      "> meta2",
    ]
    const b = findCalloutBlock(lines, { marker: "%%session:3f78c7aa%%", title: "Original Title" })
    expect(b).toEqual({ start: 1, metaIdx: 2, end: 3, type: "plan", title: "User renamed this" })
  })

  it("title fallback skips callouts carrying another session's marker", () => {
    const lines = [
      "> [!plan]+ Same Title",
      "> meta %%session:aaaaaaaa%%",
      "",
      "> [!plan]+ Same Title",
      "> meta",
      "> body",
    ]
    expect(
      findCalloutBlock(lines, { marker: "%%session:bbbbbbbb%%", title: "Same Title" })?.start,
    ).toBe(3)
  })

  it("title fallback without marker matches legacy unmarked block", () => {
    const lines = ["intro", "> [!plan]+ Legacy Plan ", "> meta", "> body", "", "tail"]
    expect(findCalloutBlock(lines, { title: "Legacy Plan" })).toEqual({
      start: 1,
      metaIdx: 2,
      end: 3,
      type: "plan",
      title: "Legacy Plan",
    })
  })

  it("matches CRLF header lines by marker and by title", () => {
    // A CRLF journal split on LF keeps a trailing CR on every line
    const lines =
      "intro\r\n> [!plan]+ CRLF Plan\r\n> meta %%session:3f78c7aa%%\r\n> body\r\n".split("\n")
    const expected = { start: 1, metaIdx: 2, end: 3, type: "plan", title: "CRLF Plan" }
    expect(findCalloutBlock(lines, { marker: "%%session:3f78c7aa%%" })).toEqual(expected)
    const legacy = "> [!plan]+ CRLF Plan\r\n> meta\r\n> body\r\n".split("\n")
    expect(findCalloutBlock(legacy, { title: "CRLF Plan" })?.title).toBe("CRLF Plan")
  })

  it("returns null when marker was deleted and no title given", () => {
    const lines = ["> [!plan]+ Some Plan", "> meta", "> body"]
    expect(findCalloutBlock(lines, { marker: "%%session:3f78c7aa%%" })).toBeNull()
  })

  const header = "9:10 AM · Fix duplicate capture dirs"
  const planLines = [
    `> [!plan]+ ${header}`,
    "> `capture-plan` · `host-a`",
    "> plan summary",
    "",
    "next",
  ]

  it("merge adds host/model to meta and inserts link+summary after meta", () => {
    const merged = mergeSessionIntoBlock(planLines, blockOf(planLines, { title: header }), {
      ...entry,
      host: "host-b",
    })
    expect(merged).toEqual([
      `> [!plan]+ ${header}`,
      "> `capture-plan` · `host-a` · `host-b` · `opus-5-5` %%session:3f78c7aa%%",
      "> [[Claude/Sessions/capture-plan/012-3f78c7aa|session]] · 9:14 AM",
      "> Tightened the guard.",
      "> #capture-dirs",
      "> plan summary",
      "",
      "next",
    ])
  })

  it("merge does not duplicate host already in meta", () => {
    const merged = mergeSessionIntoBlock(planLines, blockOf(planLines, { title: header }), entry)
    expect(merged[1]).toBe("> `capture-plan` · `host-a` · `opus-5-5` %%session:3f78c7aa%%")
  })

  it("merge does not duplicate model already in meta", () => {
    const lines = [`> [!plan]+ ${header}`, "> `capture-plan` · `host-a` · `opus-5-5`", "> s"]
    const merged = mergeSessionIntoBlock(lines, blockOf(lines, { title: header }), {
      ...entry,
      host: "host-b",
    })
    expect(merged[1]).toBe(
      "> `capture-plan` · `host-a` · `opus-5-5` · `host-b` %%session:3f78c7aa%%",
    )
  })

  it("merge with empty modelLabel adds no model segment", () => {
    const merged = mergeSessionIntoBlock(planLines, blockOf(planLines, { title: header }), {
      ...entry,
      host: "host-b",
      modelLabel: "",
    })
    expect(merged[1]).toBe("> `capture-plan` · `host-a` · `host-b` %%session:3f78c7aa%%")
  })

  it("merge is idempotent", () => {
    const merged = mergeSessionIntoBlock(planLines, blockOf(planLines, { title: header }), entry)
    const again = mergeSessionIntoBlock(
      merged,
      blockOf(merged, { marker: "%%session:3f78c7aa%%" }),
      entry,
    )
    expect(again).toEqual(merged)
    // Same-reference contract: an unchanged merge returns the input array itself
    expect(again).toBe(merged)
    expect(merged).not.toBe(planLines)
  })

  it("insertRevisionIntoBlock appends after last > line, not after a blank line", () => {
    const lines = ["> [!plan]+ T", "> meta", "> body", "", "after"]
    const out = insertRevisionIntoBlock(lines, blockOf(lines, { title: "T" }), "> rev 1\n> rev 2")
    expect(out).toEqual(["> [!plan]+ T", "> meta", "> body", "> rev 1", "> rev 2", "", "after"])
    expect(lines).toHaveLength(5)
  })

  it("ensureMarkerOnBlock appends marker once and does not add a second", () => {
    const lines = ["> [!plan]+ T", "> meta", "> body"]
    const out = ensureMarkerOnBlock(lines, blockOf(lines, { title: "T" }), "%%session:3f78c7aa%%")
    expect(out[1]).toBe("> meta %%session:3f78c7aa%%")
    const again = ensureMarkerOnBlock(
      out,
      blockOf(out, { marker: "%%session:3f78c7aa%%" }),
      "%%session:zzzzzzzz%%",
    )
    expect(again).toEqual(out)
    // Same-reference contract: unchanged ⇒ the input array itself
    expect(again).toBe(out)
    expect(out).not.toBe(lines)
  })
})

// summarizer.ts — Injectable summarization seam
//
// The public delegators (summarizeWithClaude / summarizeSession) forward to a pluggable
// Summarizer. The default (claudeSummarizer) shells out to the `claude` CLI; the OpenCode
// plugin swaps in its own summarizer via setSummarizer. The CAPTURE_PLAN_MOCK_SUMMARIZE
// branch and the text-extraction fallback live in the delegators so every summarizer gets
// the same safety net.

import { SESSION_SYSTEM_PROMPT } from "./prompts.ts"
import { runCommand } from "./spawn.ts"
import { filterNoiseTags } from "./text.ts"

const SUMMARIZE_TIMEOUT_MS = 30_000
/** Session-summary budget: shorter than SUMMARIZE_TIMEOUT_MS so it plus the done capture's own
 *  summarizeWithClaude call fit inside the 60 s Stop hook timeout. */
const SESSION_SUMMARY_TIMEOUT_MS = 15_000

/** Title, summary and tags for a session journal entry. */
export interface SessionSummary {
  title: string
  summary: string
  tags: string
}

/** Pluggable summarization backend. */
export interface Summarizer {
  summarize(content: string, systemPrompt: string): Promise<{ summary: string; tags: string }>
  summarizeSession(prompt: string, reply: string): Promise<SessionSummary | null>
}

/** Run Claude Haiku once with the given system prompt. Returns trimmed stdout, or null on non-zero exit, timeout, "not logged in", or empty output. */
async function runHaiku(
  content: string,
  systemPrompt: string,
  timeoutMs: number = SUMMARIZE_TIMEOUT_MS,
): Promise<string | null> {
  try {
    const proc = runCommand(
      [
        "claude",
        "-p",
        "--bare",
        "--max-turns",
        "1",
        "--model",
        "claude-haiku-4-5-20251001",
        "--output-format",
        "text",
        "--system-prompt",
        systemPrompt,
        "Summarise and tag this content:",
      ],
      { input: content },
    )
    const timeout = new Promise<never>((_, reject) => {
      setTimeout(() => {
        proc.kill()
        reject(new Error("summarize timed out"))
      }, timeoutMs)
    })
    const result = await Promise.race([
      (async () => {
        const output = await new Response(proc.stdout).text()
        const exitCode = await proc.exited
        return { output, exitCode }
      })(),
      timeout,
    ])
    if (result.exitCode !== 0 || result.output.toLowerCase().includes("not logged in")) return null
    return result.output.trim() || null
  } catch {
    return null
  }
}

const SESSION_LABEL_RE = /^(?:title|summary|tags)\s*:\s*/i

/** Parse the three-line Haiku session output. Returns null when there are fewer than two non-empty lines. */
export function parseSessionSummaryOutput(output: string): SessionSummary | null {
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
  if (lines.length < 2) return null
  const clean = (l: string) => l.replace(SESSION_LABEL_RE, "").trim()
  return {
    title: clean(lines[0]).slice(0, 60),
    summary: clean(lines[1]).slice(0, 200),
    tags: lines[2] ? filterNoiseTags(clean(lines[2])) : "",
  }
}

/** Default summarizer: shells out to the `claude` CLI (Haiku). */
export const claudeSummarizer: Summarizer = {
  async summarize(
    content: string,
    systemPrompt: string,
  ): Promise<{ summary: string; tags: string }> {
    const output = await runHaiku(content, systemPrompt)
    if (output === null) return { summary: "", tags: "" }
    const lines = output.split("\n").filter(Boolean)
    let summary = ""
    let tags = ""
    if (lines.length >= 1) summary = lines[0].trim()
    if (lines.length >= 2) tags = filterNoiseTags(lines[lines.length - 1].trim())
    return { summary, tags }
  },
  async summarizeSession(prompt: string, reply: string): Promise<SessionSummary | null> {
    const output = await runHaiku(
      `Initial prompt:\n${prompt.slice(0, 2000)}\n\nFirst reply:\n${reply.slice(0, 3000)}`,
      SESSION_SYSTEM_PROMPT,
      SESSION_SUMMARY_TIMEOUT_MS,
    )
    return output === null ? null : parseSessionSummaryOutput(output)
  },
}

let activeSummarizer: Summarizer = claudeSummarizer

/** Replace the active summarizer. Passing null restores the default claudeSummarizer. */
export function setSummarizer(s: Summarizer | null): void {
  activeSummarizer = s ?? claudeSummarizer
}

/** Return the active summarizer (defaults to claudeSummarizer). */
export function getSummarizer(): Summarizer {
  return activeSummarizer
}

/** Summarize content using the active summarizer, returning a short summary and comma-separated tags. Falls back to text extraction on failure or timeout. */
export async function summarizeWithClaude(
  content: string,
  systemPrompt: string,
): Promise<{ summary: string; tags: string }> {
  if (process.env.CAPTURE_PLAN_MOCK_SUMMARIZE) {
    const stub = content
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/\s+/g, " ")
      .trim()
    return { summary: stub || "Mock summary", tags: "e2e-test" }
  }

  let summary = ""
  let tags = ""
  try {
    const result = await getSummarizer().summarize(content, systemPrompt)
    summary = result.summary
    tags = result.tags
  } catch {
    summary = ""
    tags = ""
  }

  if (!summary) {
    summary = content
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/^(?:#+\s*|\|.*\|$|\s*[-*]\s+)/gm, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200)
    if (!summary) summary = "Captured from Claude Code session."
  }
  if (!tags) tags = ""
  summary = summary.replace(/\n/g, " ").trim()
  return { summary, tags }
}

/** Summarise a session from its initial prompt and first reply. Returns null when the summarizer fails, so callers can retry later. */
export async function summarizeSession(
  prompt: string,
  reply: string,
): Promise<SessionSummary | null> {
  if (process.env.CAPTURE_PLAN_MOCK_SUMMARIZE) {
    return {
      title: prompt.slice(0, 60),
      summary: reply.replace(/\s+/g, " ").trim().slice(0, 200) || "Mock summary",
      tags: "e2e-test",
    }
  }
  try {
    return await getSummarizer().summarizeSession(prompt, reply)
  } catch {
    return null
  }
}

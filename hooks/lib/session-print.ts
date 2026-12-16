// session-print.ts — Harness-neutral transcript section shared by the Claude CLI and OpenCode
// session-print reports.

import type { TranscriptStats } from "../transcript.ts"

/** The `transcript` object of a session-print report: token, tool and MCP totals. */
export interface SessionTranscriptSection {
  turns: number
  tokens: {
    input: number
    output: number
    cacheRead: number
    cacheCreate: number
    total: number
  }
  peakTurnContext: number
  subagentCount: number
  tools: Array<{ name: string; calls: number; errors: number }>
  mcpServers: Array<{ name: string; tools: string[]; calls: number }>
  totalToolCalls: number
  totalErrors: number
}

/** Build the transcript stats section from collected transcript statistics. */
export function buildTranscriptSection(stats: TranscriptStats): SessionTranscriptSection {
  return {
    turns: stats.tools.reduce((sum, t) => sum + t.calls, 0) > 0 ? stats.tools.length : 0,
    tokens: {
      input: stats.tokens.input,
      output: stats.tokens.output,
      cacheRead: stats.tokens.cache_read,
      cacheCreate: stats.tokens.cache_create,
      total:
        stats.tokens.input +
        stats.tokens.output +
        stats.tokens.cache_read +
        stats.tokens.cache_create,
    },
    peakTurnContext: stats.peakTurnContext,
    subagentCount: stats.subagentCount,
    tools: stats.tools.map((t) => ({ name: t.name, calls: t.calls, errors: t.errors })),
    mcpServers: stats.mcpServers.map((s) => ({ name: s.name, tools: s.tools, calls: s.calls })),
    totalToolCalls: stats.totalToolCalls,
    totalErrors: stats.totalErrors,
  }
}

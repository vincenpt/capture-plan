// session-report.ts — Session-print report for the live OpenCode session
//
// Built from `ctx.session.get` / `ctx.session.context` (via `collectOpenCodeCapture`)
// instead of the Claude JSONL transcript. Mirrors the shape the Claude `print-session`
// hook emits, minus the hook-event counters OpenCode does not have.

import { loadConfig } from "../hooks/lib/config.ts"
import { formatDuration } from "../hooks/lib/dates.ts"
import {
  buildTranscriptSection,
  type SessionTranscriptSection,
} from "../hooks/lib/session-print.ts"
import { getProjectName, shortSessionId } from "../hooks/lib/text.ts"
import {
  collectOpenCodeCapture,
  firstOpenCodeMessageModel,
  normalizeOpenCodeModel,
  type OpenCodeMessage,
} from "./ingest.ts"

/** The slice of the OpenCode plugin context the report reads. */
export interface SessionReportContext {
  app: { version?: string }
  session: {
    get(o: { sessionID: string }): Promise<unknown>
    context(o: { sessionID: string }): Promise<unknown>
  }
}

/** Output shape for the OpenCode session-print skill. */
export interface SessionPrintReport {
  session: {
    id: string
    shortId: string
    project: string
    model: string
    harness: "opencode"
    version: string
    source: "opencode"
    started: string
    durationHuman: string
    contextCap: number | null
    sessionEnabled: boolean
  }
  events: null
  transcript: SessionTranscriptSection | null
  error: string | null
}

/** A property bag read from an unknown payload value. */
type Raw = Record<string, unknown>

/** Narrow an unknown value to a plain object, else null. */
function asRecord(value: unknown): Raw | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Raw)
    : null
}

/** Narrow the raw `ctx.session.context()` result (an array, or an object wrapping one
 *  under `.messages`/`.data`) onto a defensive `OpenCodeMessage[]`. */
function toMessages(raw: unknown): OpenCodeMessage[] {
  let list: unknown[] = []
  if (Array.isArray(raw)) {
    list = raw
  } else {
    const record = asRecord(raw)
    if (Array.isArray(record?.messages)) list = record.messages
    else if (Array.isArray(record?.data)) list = record.data
  }
  return list.filter((item): item is OpenCodeMessage => asRecord(item) !== null)
}

/** Read `Session.Info.time.created` as epoch ms, or null when absent/invalid. */
function readCreatedMs(info: Raw | null): number | null {
  const created = asRecord(info?.time)?.created
  return typeof created === "number" && Number.isFinite(created) ? created : null
}

/** Read the session-level model id (`Session.Info.model.id`), normalized; "" when absent. */
function readSessionModel(info: Raw | null): string {
  const id = asRecord(info?.model)?.id
  return typeof id === "string" ? normalizeOpenCodeModel(id) : ""
}

/**
 * Build the session-print report for a live OpenCode session.
 *
 * Never throws: when the session cannot be read (`get` or `context` rejects) the report
 * carries a non-empty `error` and a null `transcript`. A session with nothing to capture
 * (no execution tools, no assistant text) is not an error: `error` is null and `transcript`
 * is null, with the session header still populated.
 */
export async function buildSessionPrintReport(
  ctx: SessionReportContext,
  sessionID: string,
  directory: string,
): Promise<SessionPrintReport> {
  const version = ctx.app.version ?? ""
  try {
    const config = await loadConfig(directory)
    const info = asRecord(await ctx.session.get({ sessionID }))
    const messages = toMessages(await ctx.session.context({ sessionID }))

    const createdMs = readCreatedMs(info)
    // The session's own model (`Session.Info.model`) drives the stats model; ingestion falls
    // back to the first message's model when the session carries none.
    const sessionModel = readSessionModel(info)
    const capture = collectOpenCodeCapture(messages, {
      model: sessionModel,
      startedAt: createdMs ?? undefined,
    })

    // A session on the default model stores none of its own; fall back to the messages'.
    const model = capture?.stats.model || sessionModel || firstOpenCodeMessageModel(messages)
    let durationMs = capture?.stats.durationMs ?? 0
    if (durationMs <= 0 && createdMs !== null) durationMs = Math.max(0, Date.now() - createdMs)

    return {
      session: {
        id: sessionID,
        shortId: shortSessionId(sessionID),
        project: getProjectName(directory, config.project_name),
        model,
        harness: "opencode",
        version,
        source: "opencode",
        started: createdMs !== null ? new Date(createdMs).toISOString() : "",
        durationHuman: formatDuration(durationMs),
        contextCap: config.context_cap ?? null,
        sessionEnabled: config.session.enabled ?? false,
      },
      events: null,
      transcript: capture ? buildTranscriptSection(capture.stats) : null,
      error: null,
    }
  } catch (err) {
    return {
      session: {
        id: sessionID,
        shortId: shortSessionId(sessionID),
        project: "",
        model: "",
        harness: "opencode",
        version,
        source: "opencode",
        started: "",
        durationHuman: "0s",
        contextCap: null,
        sessionEnabled: false,
      },
      events: null,
      transcript: null,
      error: err instanceof Error && err.message ? err.message : "Failed to read OpenCode session",
    }
  }
}

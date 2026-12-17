// ingest.ts — OpenCode session-message ingestion (pure)
//
// Maps the items returned by OpenCode's `ctx.session.context({ sessionID })` onto the
// neutral `TranscriptStats` / `ToolLog` shapes that the Claude Code hooks already
// produce, so the shared execution-capture writer can emit the same vault notes for an
// OpenCode session.
//
// This module is pure: it never spawns a process, reads a file, or touches the vault.
// Every field read is structurally guarded (`typeof`, `Array.isArray`, optional
// chaining) because the exact OpenCode message payload is only pinned by schema *names*
// (`Session.Message.User`, `Session.Message.Assistant.Text`, `.Tool`,
// `Session.Message.ToolState.Completed | Error`, `Session.Message.Skill`,
// `TokenUsage.Info`). Tolerating an unexpected shape beats throwing: a missing field
// degrades to a zero/empty value, never to an exception.

import { normalizeModelId } from "../hooks/lib/text.ts"
import {
  type McpServerInfo,
  type SuperpowersWrite,
  superpowersWriteTitle,
  type TokenUsage,
  type ToolLog,
  type ToolLogEntry,
  type ToolUseRecord,
  type TranscriptStats,
  type TurnLogEntry,
} from "../hooks/transcript.ts"

/** Tool names (lowercase) that indicate real execution activity rather than read-only exploration.
 *  OpenCode's equivalents of the Claude `EXECUTION_TOOLS` set (`Edit`/`Write`/`Bash`/...). */
export const OPENCODE_EXECUTION_TOOLS: ReadonlySet<string> = new Set([
  "edit",
  "write",
  "patch",
  "bash",
  "shell",
])

/** `SessionMessageInfo` types (OpenCode 2.x) that the harness authors rather than the model.
 *  Skill messages still contribute their skill name (read before this filter applies). */
const NON_ASSISTANT_MESSAGE_TYPES: ReadonlySet<string> = new Set([
  "synthetic",
  "system",
  "idle",
  "agent-switched",
  "model-switched",
  "location-switched",
  "shell",
  "compaction",
  "skill",
])

/** Tool names (lowercase) whose input names a file the agent wrote, used for `filesChanged`. */
const OPENCODE_FILE_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "patch"])

/** Token counters as reported by OpenCode's `TokenUsage.Info` (both flat and nested cache forms). */
export interface OpenCodeTokenUsage {
  input?: number
  output?: number
  /** Flat cache-read counter (some payloads report it alongside `input`/`output`). */
  cacheRead?: number
  /** Flat cache-write counter. */
  cacheWrite?: number
  /** Nested cache counters used by `TokenUsage.Info`. */
  cache?: {
    read?: number
    write?: number
  }
}

/** Message timing as reported by OpenCode (`Session.Message.Info.time`), in epoch milliseconds. */
export interface OpenCodeMessageTime {
  created?: number
  completed?: number
  updated?: number
}

/** The provider/model pair an OpenCode message was produced with. */
export interface OpenCodeModelRef {
  providerID?: string
  modelID?: string
}

/**
 * One content part of an OpenCode message (`Session.Message.Assistant.Text`, `.Tool`,
 * tool-result, or skill). All fields are optional and unknown extra keys are tolerated:
 * the real payload is read defensively, never cast to a fixed type.
 */
export interface OpenCodeMessagePart {
  /** Part discriminator: `text`, `tool`, `tool-result`, `tool-error`, `skill`, `reasoning`, ... */
  type?: string
  text?: string
  /** Tool name on a tool-use part (OpenCode uses `tool`; some payloads use `toolName`/`toolID`). */
  tool?: string
  toolName?: string
  toolID?: string
  /** Call identity, used to match a `Session.Message.ToolState` result back to its tool use. */
  callID?: string
  callId?: string
  toolCallId?: string
  tool_call_id?: string
  id?: string
  name?: string
  /** Skill name on a `Session.Message.Skill`-shaped part. */
  skill?: string
  /** Tool arguments (some payloads put them directly on the part). */
  input?: unknown
  args?: unknown
  /** `Session.Message.ToolState.Completed | Error` — carries `status`, `input`, `output`/`error`. */
  state?: unknown
  error?: unknown
  result?: unknown
  isError?: boolean
  is_error?: boolean
  status?: string
  [key: string]: unknown
}

/**
 * A loosely-typed OpenCode session message. Task 8 maps `ctx.session.context()` items
 * onto this shape; every read at ingestion time is guarded, so a partially-matching
 * payload is still usable.
 *
 * Roughly, a session context contains:
 * - user messages: `{ role: "user", parts: [{ type: "text", text }] }` or `{ type: "user", text }`
 * - assistant messages: `{ role: "assistant", parts: [{ type: "text" }, { type: "tool", tool, state, id }], tokens, model }`
 * - tool-state messages: `{ role: "tool", parts: [{ type: "tool-result", toolID, error/result }] }`
 * - skill messages: `{ type: "skill", skill }`
 */
export interface OpenCodeMessage {
  id?: string
  role?: string
  /** Message kind when `role` is absent (`user`, `assistant`, `tool`, `skill`, ...). */
  type?: string
  /** Inline text for single-part user messages (`{ type: "user", text }`). */
  text?: string
  parts?: readonly OpenCodeMessagePart[]
  content?: readonly OpenCodeMessagePart[] | string
  /** Per-message token usage (`TokenUsage.Info`). */
  tokens?: OpenCodeTokenUsage
  usage?: OpenCodeTokenUsage
  model?: string | OpenCodeModelRef
  modelID?: string
  providerID?: string
  time?: OpenCodeMessageTime
  timestamp?: number | string
  createdAt?: number | string
  created?: number | string
  /** Skill name on a `Session.Message.Skill`-shaped message. */
  skill?: string
  name?: string
}

/** Options for {@link collectOpenCodeCapture}. */
export interface OpenCodeCaptureOptions {
  /** Model id from the session (`ctx` or message); normalized via {@link normalizeOpenCodeModel}. */
  model: string
  /** Context window size, if known (carried for the caller; not part of the neutral stats). */
  contextCap?: number
  /** Epoch-ms start of the capture window, used for `stats.durationMs`. */
  startedAt?: number
}

/** Neutral capture payload computed from an OpenCode session's messages. */
export interface OpenCodeCapture {
  /** First non-empty user prompt text. */
  firstPrompt: string
  /** Assistant text of the last assistant message that produced any. */
  lastReply: string
  /** All assistant text parts, joined in chronological order. */
  narrativeText: string
  /** Unique file paths written by `edit`/`write`/`patch`-like tools. */
  filesChanged: string[]
  /** Full-session aggregate stats (same shape the Claude hooks produce). */
  stats: TranscriptStats
  /** Chronological log of tool-using assistant turns. */
  toolLog: ToolLog
  /** Distinct skill names invoked during the session. */
  skillNames: string[]
}

/** A property bag read from an unknown payload value. */
type Raw = Record<string, unknown>

/** Part classification used by every pass below. */
type PartKind = "text" | "tool" | "tool-result" | "skill" | "other"

/** One assistant message that may carry text, tools, tokens, and skills. */
interface MessageTurn {
  /** Index of the source message in the input list (for next-message lookups). */
  index: number
  /** Epoch-ms start of the message, or null when it carries no timestamp. */
  timestampMs: number | null
  /** Raw parts, in order — justification needs "text parts before the first tool part". */
  parts: Raw[]
  usage: TokenUsage
  skills: string[]
}

/** A single tool use flattened out of a turn, so results can be matched onto it. */
interface FlatToolUse {
  turn: MessageTurn
  name: string
  input: Raw
  callId: string | null
  isError: boolean
}

const ZERO_TOKENS: TokenUsage = { input: 0, output: 0, cache_read: 0, cache_create: 0 }

/**
 * Normalize an OpenCode model id into a bare model name.
 *
 * Strips the `providerID/` prefix, any vendor namespace segment (`openrouter/deepseek/...`),
 * a trailing `#variant` (`claude-opus-4-6#fast`), a trailing date/variant digit suffix
 * (`-\d{4,8}`, e.g. the `-1017` in `deepseek-v4.1-flash-1017`), and finally a context-cap
 * suffix (`[1m]`) via {@link normalizeModelId}.
 *
 * @example normalizeOpenCodeModel("openrouter/deepseek/deepseek-v4.1-flash-1017") // "deepseek-v4.1-flash"
 * @example normalizeOpenCodeModel("anthropic/claude-opus-4-6#fast") // "claude-opus-4-6"
 */
export function normalizeOpenCodeModel(model: string): string {
  const withoutVariant = model.trim().replace(/#[^/]*$/, "")
  const segments = withoutVariant.split("/").filter(Boolean)
  const bare = segments.length > 0 ? segments[segments.length - 1] : ""
  const withoutDateSuffix = bare.replace(/-\d{4,8}$/, "")
  return normalizeModelId(withoutDateSuffix)
}

/**
 * Map an OpenCode session's messages onto the neutral capture shapes.
 *
 * Returns `null` when the session contains neither an execution-tool use nor any
 * non-empty assistant text — i.e. nothing worth a done/skill note. Every field read is
 * defensive: a missing, renamed, or wrongly-typed field degrades to a zero/empty value.
 */
export function collectOpenCodeCapture(
  messages: readonly OpenCodeMessage[],
  opts: OpenCodeCaptureOptions,
): OpenCodeCapture | null {
  if (!Array.isArray(messages)) return null

  const turns: MessageTurn[] = []
  const messageTimestamps: (number | null)[] = []
  const errorResultIds: string[] = []
  const narrativeTexts: string[] = []
  const skillNames: string[] = []
  const seenSkills = new Set<string>()
  const firstMessageModels: string[] = []

  let firstPrompt = ""
  let lastReply = ""
  let lastEndMs: number | null = null
  let sawExecutionTool = false

  for (let index = 0; index < messages.length; index++) {
    const record = asRecord(messages[index])
    if (!record) {
      messageTimestamps.push(null)
      continue
    }

    const startMs = messageStartMillis(record)
    messageTimestamps.push(startMs)
    const endMs = messageEndMillis(record)
    if (endMs !== null) lastEndMs = endMs

    const messageModel = readMessageModel(record)
    if (messageModel) firstMessageModels.push(messageModel)

    const role = messageRole(record)
    const parts = messageParts(record)

    const messageSkill = readMessageSkill(record, role)
    if (messageSkill) addSkill(skillNames, seenSkills, messageSkill)

    for (const part of parts) {
      if (partKind(part) === "tool-result" && toolResultIsError(part)) {
        const id = toolResultId(part)
        if (id) errorResultIds.push(id)
      }
    }

    if (role === "user" || role === "human") {
      if (!firstPrompt) firstPrompt = firstNonEmptyText(parts) ?? ""
      for (const skill of readMentionedSkills(record)) addSkill(skillNames, seenSkills, skill)
      continue
    }
    // Tool-state messages carry results only; their errors were collected above.
    if (role === "tool" || role === "tool-result") continue
    // Harness-authored messages (loaded instructions, notices, idle markers, agent/model
    // switches, user `!` shell runs, compactions, skill loads) are not assistant output:
    // their `text` must not become narrative, the last reply, or a turn.
    if (NON_ASSISTANT_MESSAGE_TYPES.has(role)) continue

    // Everything else is an assistant turn (including messages with no role at all).
    const turn: MessageTurn = {
      index,
      timestampMs: startMs,
      parts,
      usage: readUsage(record),
      skills: [],
    }
    const turnSkillSeen = new Set<string>()
    for (const part of parts) {
      const skill = readPartSkill(part)
      if (skill) {
        addSkill(turn.skills, turnSkillSeen, skill)
        addSkill(skillNames, seenSkills, skill)
      }
      if (partKind(part) === "tool") {
        const name = toolPartName(part)
        if (name && OPENCODE_EXECUTION_TOOLS.has(name.toLowerCase())) sawExecutionTool = true
      }
    }
    turns.push(turn)

    const text = turnText(turn)
    if (text) {
      narrativeTexts.push(text)
      lastReply = text
    }
  }

  if (!sawExecutionTool && narrativeTexts.length === 0) return null

  // Flatten tool uses in chronological order so tool results can be matched onto them.
  const flatTools: FlatToolUse[] = []
  for (const turn of turns) {
    for (const part of turn.parts) {
      if (partKind(part) !== "tool") continue
      const name = toolPartName(part)
      if (!name) continue
      flatTools.push({
        turn,
        name,
        input: toolPartInput(part),
        callId: toolPartCallId(part),
        isError: toolPartIsError(part),
      })
    }
  }

  for (const id of errorResultIds) markToolError(flatTools, id)

  // Aggregate token usage across every assistant turn.
  const tokens: TokenUsage = { ...ZERO_TOKENS }
  let peakTurnContext = 0
  for (const turn of turns) {
    tokens.input += turn.usage.input
    tokens.output += turn.usage.output
    tokens.cache_read += turn.usage.cache_read
    tokens.cache_create += turn.usage.cache_create
    const turnContext = turn.usage.input + turn.usage.cache_read
    if (turnContext > peakTurnContext) peakTurnContext = turnContext
  }

  const tools = tallyTools(flatTools)
  const mcpServers = tallyMcpServers(flatTools)
  const totalToolCalls = flatTools.length
  const totalErrors = flatTools.filter((tool) => tool.isError).length

  const filePaths: string[] = []
  const seenFiles = new Set<string>()
  for (const tool of flatTools) {
    if (!OPENCODE_FILE_TOOLS.has(tool.name.toLowerCase())) continue
    const filePath = toolFilePath(tool.input)
    if (filePath && !seenFiles.has(filePath)) {
      seenFiles.add(filePath)
      filePaths.push(filePath)
    }
  }

  const startedAt = Number.isFinite(opts.startedAt) ? (opts.startedAt ?? null) : null
  const durationMs =
    startedAt !== null && lastEndMs !== null ? Math.max(0, lastEndMs - startedAt) : 0

  const stats: TranscriptStats = {
    model: resolveModel(opts.model, firstMessageModels),
    durationMs,
    tokens,
    peakTurnContext,
    // OpenCode subagent detection is out of scope for ingestion.
    subagentCount: 0,
    tools,
    mcpServers,
    totalToolCalls,
    totalErrors,
  }

  return {
    firstPrompt,
    lastReply,
    narrativeText: narrativeTexts.join("\n\n"),
    filesChanged: filePaths,
    stats,
    toolLog: buildToolLog(turns, flatTools, messageTimestamps),
    skillNames,
  }
}

const DEFAULT_SPEC_PATTERN = "/superpowers/specs/"
const DEFAULT_PLAN_PATTERN = "/superpowers/plans/"

/**
 * Find `write` tool calls that target a superpowers spec or plan path.
 *
 * Mirrors the Claude-side `findSuperpowersWrites`: `write` only (an `edit` to a plan is
 * plan *execution*, e.g. ticking checkboxes, not authoring), plan pattern checked before
 * spec. OpenCode on Windows reports backslash paths, so matching runs on a `/`-normalized
 * copy while `filePath` keeps the original. A `write` whose own tool state reports an error
 * is skipped. `index` is the message's index in `messages`.
 */
export function findOpenCodeSuperpowersWrites(
  messages: readonly OpenCodeMessage[],
  specPattern?: string,
  planPattern?: string,
): SuperpowersWrite[] {
  const sp = specPattern || DEFAULT_SPEC_PATTERN
  const pp = planPattern || DEFAULT_PLAN_PATTERN
  const results: SuperpowersWrite[] = []
  if (!Array.isArray(messages)) return results

  for (let index = 0; index < messages.length; index++) {
    const record = asRecord(messages[index])
    if (!record) continue
    for (const part of messageParts(record)) {
      if (partKind(part) !== "tool") continue
      if (toolPartName(part)?.toLowerCase() !== "write") continue
      // A failed write never reached disk, so it authored no spec/plan.
      if (toolPartIsError(part)) continue
      const input = toolPartInput(part)
      const filePath = toolFilePath(input)
      if (!filePath || typeof input.content !== "string") continue

      const normalized = filePath.replace(/\\/g, "/")
      let type: "spec" | "plan" | null = null
      if (normalized.includes(pp)) type = "plan"
      else if (normalized.includes(sp)) type = "spec"
      if (!type) continue

      results.push({
        index,
        type,
        filePath,
        title: superpowersWriteTitle(filePath, input.content),
        content: input.content,
      })
    }
  }

  return results
}

/** Build the chronological tool log: one turn per assistant message with tool parts. */
function buildToolLog(
  turns: readonly MessageTurn[],
  flatTools: readonly FlatToolUse[],
  timestamps: readonly (number | null)[],
): ToolLog {
  const logTurns: TurnLogEntry[] = []
  let seq = 0
  let turnNumber = 0
  let totalErrors = 0

  for (const turn of turns) {
    const turnTools = flatTools.filter((tool) => tool.turn === turn)
    if (turnTools.length === 0) continue
    turnNumber++

    const justificationParts: string[] = []
    for (const part of turn.parts) {
      if (partKind(part) === "tool") break
      if (partKind(part) !== "text") continue
      const text = asString(part.text)
      if (text) justificationParts.push(text)
    }

    const entries: ToolLogEntry[] = []
    for (const tool of turnTools) {
      seq++
      if (tool.isError) totalErrors++
      entries.push({
        seq,
        name: tool.name,
        input: tool.input,
        isError: tool.isError,
        ...(tool.callId ? { blockId: tool.callId } : {}),
      })
    }

    const nextStart = timestamps[turn.index + 1] ?? null
    logTurns.push({
      turnNumber,
      timestamp: turn.timestampMs === null ? "" : new Date(turn.timestampMs).toISOString(),
      durationMs:
        turn.timestampMs !== null && nextStart !== null
          ? Math.max(0, nextStart - turn.timestampMs)
          : 0,
      tokensIn: turn.usage.input + turn.usage.cache_read,
      tokensOut: turn.usage.output,
      justification: justificationParts.join("\n\n"),
      tools: entries,
      isSidechain: false,
    })
  }

  return { turns: logTurns, totalToolCalls: seq, totalErrors }
}

/** Aggregate per-tool call/error counts, sorted by call count (then name) descending. */
function tallyTools(flatTools: readonly FlatToolUse[]): ToolUseRecord[] {
  const counts = new Map<string, ToolUseRecord>()
  for (const tool of flatTools) {
    const record = counts.get(tool.name) ?? { name: tool.name, calls: 0, errors: 0 }
    record.calls++
    if (tool.isError) record.errors++
    counts.set(tool.name, record)
  }
  return [...counts.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
}

const MCP_PREFIX = "mcp__"

/** Parse an `mcp__server__tool` name into its server and tool parts (mirrors `transcript.ts`). */
function parseMcpToolName(toolName: string): { server: string; tool: string } | null {
  if (!toolName.startsWith(MCP_PREFIX)) return null
  const rest = toolName.slice(MCP_PREFIX.length)
  const sepIdx = rest.indexOf("__")
  if (sepIdx === -1) return { server: rest, tool: rest }
  return { server: rest.slice(0, sepIdx), tool: rest }
}

/** Aggregate MCP server participation from `mcp__server__tool` tool names. */
function tallyMcpServers(flatTools: readonly FlatToolUse[]): McpServerInfo[] {
  const servers = new Map<string, { tools: Set<string>; calls: number }>()
  for (const tool of flatTools) {
    const parsed = parseMcpToolName(tool.name)
    if (!parsed) continue
    const server = servers.get(parsed.server) ?? { tools: new Set<string>(), calls: 0 }
    server.tools.add(parsed.tool)
    server.calls++
    servers.set(parsed.server, server)
  }
  return [...servers.entries()]
    .map(([name, info]) => ({ name, tools: [...info.tools], calls: info.calls }))
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
}

/**
 * Mark the tool use an error result belongs to.
 *
 * OpenCode's tool-state messages can identify the failed call either by call id
 * (`callID`) or only by tool name (`toolID`), so an exact id match is tried first and
 * then the most recent not-yet-failed use of that tool name.
 */
function markToolError(flatTools: FlatToolUse[], errorId: string): void {
  for (let i = flatTools.length - 1; i >= 0; i--) {
    const tool = flatTools[i]
    if (tool && tool.callId === errorId) {
      tool.isError = true
      return
    }
  }
  const lower = errorId.toLowerCase()
  for (let i = flatTools.length - 1; i >= 0; i--) {
    const tool = flatTools[i]
    if (tool && !tool.isError && tool.name.toLowerCase() === lower) {
      tool.isError = true
      return
    }
  }
}

/** The normalized model of the first message that carries one, else "". */
export function firstOpenCodeMessageModel(messages: readonly OpenCodeMessage[]): string {
  for (const message of messages) {
    const record = asRecord(message)
    const model = record ? readMessageModel(record) : null
    const normalized = model ? normalizeOpenCodeModel(model) : ""
    if (normalized) return normalized
  }
  return ""
}

/** Resolve the stats model: the caller's model, else the first per-message model, else "unknown". */
function resolveModel(model: string, messageModels: readonly string[]): string {
  const fromOpts = normalizeOpenCodeModel(model)
  if (fromOpts) return fromOpts
  const fallback = messageModels[0]
  if (fallback) {
    const normalized = normalizeOpenCodeModel(fallback)
    if (normalized) return normalized
  }
  return "unknown"
}

/** Read a message's model id, joining `providerID`/`modelID` when it arrives as an object. */
function readMessageModel(record: Raw): string | null {
  const direct = asString(record.model)
  if (direct) return direct
  const modelRef = asRecord(record.model)
  // OpenCode 2.x `Model.Ref` is `{ id, providerID, variant? }`; `modelID` is the older spelling.
  const modelId = asString(modelRef?.id) ?? asString(modelRef?.modelID) ?? asString(record.modelID)
  if (!modelId) return null
  const providerId = asString(modelRef?.providerID) ?? asString(record.providerID)
  return providerId ? `${providerId}/${modelId}` : modelId
}

/** Lowercased message role (`role`, falling back to `type`); "" when neither is present. */
function messageRole(record: Raw): string {
  const role = asString(record.role) ?? asString(record.type)
  return role ? role.toLowerCase() : ""
}

/** The message's content parts, tolerating a parts array, a content array, or inline text. */
function messageParts(record: Raw): Raw[] {
  const fromParts = asRecords(record.parts)
  if (fromParts.length > 0) return fromParts
  const fromContent = asRecords(record.content)
  if (fromContent.length > 0) return fromContent
  const inlineText = asString(record.text) ?? asString(record.content)
  if (inlineText) return [{ type: "text", text: inlineText }]
  return []
}

/** Skill name carried on the message itself (`Session.Message.Skill`-shaped messages). */
function readMessageSkill(record: Raw, role: string): string | null {
  const direct = asString(record.skill)
  if (direct) return direct
  if (role === "skill") return asString(record.name)
  return null
}

/** Skill name carried on a part (a `skill` field, or a skill-shaped part's name). */
function readPartSkill(part: Raw): string | null {
  const direct = asString(part.skill)
  if (direct) return direct
  const kind = partKind(part)
  if (kind === "skill") return asString(part.name)
  const name = toolPartName(part)
  if (name && name.toLowerCase() === "skill") {
    const input = toolPartInput(part)
    // OpenCode 2.x's `skill` tool takes `{ id }`.
    return asString(input.id) ?? asString(input.skill) ?? asString(input.name)
  }
  return null
}

/** Skill ids attached to a user message by `@skill` mentions (`skills: [{ id, name }]`). */
function readMentionedSkills(record: Raw): string[] {
  const skills: string[] = []
  for (const attachment of asRecords(record.skills)) {
    const id = asString(attachment.id) ?? asString(attachment.name)
    if (id) skills.push(id)
  }
  return skills
}

/** Append a skill name to a list when it is new for that list's seen-set. */
function addSkill(list: string[], seen: Set<string>, skill: string): void {
  if (seen.has(skill)) return
  seen.add(skill)
  list.push(skill)
}

/** Join a turn's text parts in order ("" when it has none). */
function turnText(turn: MessageTurn): string {
  const texts: string[] = []
  for (const part of turn.parts) {
    if (partKind(part) !== "text") continue
    const text = asString(part.text)
    if (text) texts.push(text)
  }
  return texts.join("\n\n")
}

/** First non-empty text part of a part list, or null. */
function firstNonEmptyText(parts: readonly Raw[]): string | null {
  for (const part of parts) {
    if (partKind(part) !== "text") continue
    const text = asString(part.text)
    if (text) return text
  }
  return null
}

/** File path named by a file-writing tool's input (`file_path`, `path`, or `filePath`). */
function toolFilePath(input: Raw): string | null {
  return asString(input.file_path) ?? asString(input.path) ?? asString(input.filePath)
}

/** Classify a part by its discriminator, before falling back to its shape. */
function partKind(part: Raw): PartKind {
  const type = (asString(part.type) ?? "").toLowerCase()
  if (type.includes("result") || type.includes("error")) return "tool-result"
  if (type.includes("skill")) return "skill"
  if (type === "tool" || type === "tool_use" || type === "tool-use" || type === "toolcall") {
    return "tool"
  }
  if (type === "text") return "text"
  if (type) return "other"
  if (toolPartName(part)) return "tool"
  return asString(part.text) ? "text" : "other"
}

/** Tool name from a tool-use part (`tool`, `toolName`, `toolID`, or `name`). */
function toolPartName(part: Raw): string | null {
  return (
    asString(part.tool) ?? asString(part.toolName) ?? asString(part.toolID) ?? asString(part.name)
  )
}

/** Call identity of a tool-use part, used to match a tool-state result back onto it. */
function toolPartCallId(part: Raw): string | null {
  const state = asRecord(part.state)
  return (
    asString(part.callID) ??
    asString(part.callId) ??
    asString(part.toolCallId) ??
    asString(part.tool_call_id) ??
    asString(part.id) ??
    asString(state?.callID)
  )
}

/** Arguments of a tool-use part (`state.input`, else `input`, else `args`). */
function toolPartInput(part: Raw): Raw {
  const state = asRecord(part.state)
  return asRecord(state?.input) ?? asRecord(part.input) ?? asRecord(part.args) ?? {}
}

/** True when a tool-use part's own state reports failure. */
function toolPartIsError(part: Raw): boolean {
  if (part.isError === true || part.is_error === true) return true
  const state = asRecord(part.state)
  if (hasErrorValue(state?.error) || hasErrorValue(part.error)) return true
  const status = (asString(state?.status) ?? asString(part.status) ?? "").toLowerCase()
  return status === "error" || status === "failed"
}

/** True when a tool-result part reports failure. */
function toolResultIsError(part: Raw): boolean {
  if (part.isError === true || part.is_error === true) return true
  if (hasErrorValue(part.error)) return true
  const state = asRecord(part.state)
  if (hasErrorValue(state?.error)) return true
  const status = (asString(state?.status) ?? asString(part.status) ?? "").toLowerCase()
  if (status === "error" || status === "failed") return true
  return (asString(part.type) ?? "").toLowerCase().includes("error")
}

/** Identity a tool-result part points at (call id, or possibly the tool name). */
function toolResultId(part: Raw): string | null {
  const state = asRecord(part.state)
  return (
    asString(part.callID) ??
    asString(part.callId) ??
    asString(part.toolCallId) ??
    asString(part.tool_call_id) ??
    asString(part.toolID) ??
    asString(part.id) ??
    asString(state?.callID)
  )
}

/** True when a value carries an error (anything but null/undefined/false/blank). */
function hasErrorValue(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false
  if (typeof value === "string") return value.trim().length > 0
  return true
}

/** Per-message token usage mapped onto the neutral `TokenUsage`. */
function readUsage(record: Raw): TokenUsage {
  const usage = asRecord(record.tokens) ?? asRecord(record.usage) ?? {}
  const cache = asRecord(usage.cache) ?? {}
  return {
    input: asNumber(usage.input) ?? 0,
    output: asNumber(usage.output) ?? 0,
    cache_read:
      asNumber(usage.cacheRead) ?? asNumber(usage.cache_read) ?? asNumber(cache.read) ?? 0,
    cache_create:
      asNumber(usage.cacheWrite) ??
      asNumber(usage.cache_write) ??
      asNumber(usage.cache_creation_input_tokens) ??
      asNumber(cache.write) ??
      0,
  }
}

/** Epoch-ms start of a message (`time.created`, else a top-level timestamp). */
function messageStartMillis(record: Raw): number | null {
  const time = asRecord(record.time)
  return (
    toMillis(time?.created) ??
    toMillis(record.timestamp) ??
    toMillis(record.createdAt) ??
    toMillis(record.created)
  )
}

/** Epoch-ms end of a message (`time.completed`/`updated`, falling back to its start). */
function messageEndMillis(record: Raw): number | null {
  const time = asRecord(record.time)
  return toMillis(time?.completed) ?? toMillis(time?.updated) ?? messageStartMillis(record)
}

/** Coerce an epoch timestamp (ms or seconds) or ISO string to epoch milliseconds. */
function toMillis(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    // Sub-1e12 values are second-precision epochs (1e12 ms is 2001); values above are ms.
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value)
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

/** Narrow an unknown value to a non-array property bag. */
function asRecord(value: unknown): Raw | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Raw)
    : null
}

/** Narrow an unknown value to an array of property bags (dropping non-object items). */
function asRecords(value: unknown): Raw[] {
  if (!Array.isArray(value)) return []
  const records: Raw[] = []
  for (const item of value as unknown[]) {
    const record = asRecord(item)
    if (record) records.push(record)
  }
  return records
}

/** Non-blank string, or null. */
function asString(value: unknown): string | null {
  if (typeof value !== "string") return null
  return value.trim().length > 0 ? value : null
}

/** Finite number, or null. */
function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

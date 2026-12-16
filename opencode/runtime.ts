// runtime.ts — OpenCode runtime tools and skills (config-print, session-print, session)
//
// Registers three tools (`capture_config`, `capture_session_print`, `capture_session_toggle`)
// and three skills that tell the model how to call them and render their JSON. Each tool runs
// against the *invoking* session's project directory, not the plugin location. Tool names are
// deliberately not namespaced (`ToolEditor.namespace()` is unused: the effective namespaced
// name is unverified), so the skill bodies can name the tools exactly.

import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { buildConfigReport } from "../hooks/lib/config-report.ts"
import { setSessionEnabled } from "../hooks/lib/session-toggle.ts"
import { buildSessionPrintReport, type SessionReportContext } from "./session-report.ts"
import { resolveSessionTarget } from "./session-target.ts"

/** The slice of a tool-definition editor (`ToolEditor`) this module uses. */
interface ToolEditorLike {
  add(tool: ToolDefinition): void
}

/** The slice of a skill editor (`SkillEditor`) this module uses. */
interface SkillEditorLike {
  add(skill: SkillDefinition): void
}

/** A tool as passed to `ToolEditor.add`. */
interface ToolDefinition {
  name: string
  description: string
  input: Record<string, unknown>
  execute(
    input: Record<string, unknown>,
    toolCtx: { sessionID: string },
  ): Promise<{ content: string }>
}

/** A skill as passed to `SkillEditor.add`. */
interface SkillDefinition {
  id: string
  name: string
  description: string
  path: string
  content: string
}

/** Plugin context slice needed to register the runtime tools and skills. */
export interface RuntimeContext extends SessionReportContext {
  location: { directory: string }
  tool: { transform(cb: (editor: ToolEditorLike) => void): Promise<unknown> }
  skill: { transform(cb: (editor: SkillEditorLike) => void): Promise<unknown> }
}

/** Id, description and body file of one runtime skill. */
interface SkillSpec {
  id: string
  description: string
}

const SKILLS: SkillSpec[] = [
  {
    id: "capture-plan-config-print",
    description:
      "Display all capture-plan configuration options with their effective value and which config layer set them.",
  },
  {
    id: "capture-plan-session-print",
    description:
      "Display current session details including ID, duration, token usage, and tool stats.",
  },
  {
    id: "capture-plan-session",
    description:
      "Toggle capture-plan session document capture on or off. Mention with on, off, or nothing to toggle.",
  },
]

/** The directory the invoking session works in, falling back to the plugin location. */
async function sessionDirectory(ctx: RuntimeContext, sessionID: string): Promise<string> {
  return (await resolveSessionTarget(ctx, sessionID)).directory ?? ctx.location.directory
}

/** Wrap a JSON-serializable result as a tool result. */
function asContent(result: unknown): { content: string } {
  return { content: JSON.stringify(result) }
}

/** Read and validate the toggle scope from a tool input. */
function readScope(input: Record<string, unknown>): "project" | "user" {
  if (input.scope === "project" || input.scope === "user") return input.scope
  throw new Error('scope must be "project" or "user"')
}

/** Read and validate the toggle value from a tool input: a real boolean, never coerced (a
 *  string `"true"` would otherwise silently write `false`). */
function readEnabled(input: Record<string, unknown>): boolean {
  if (typeof input.enabled === "boolean") return input.enabled
  throw new Error("enabled must be a boolean")
}

/** Build the three tool definitions bound to the plugin context. */
function buildTools(ctx: RuntimeContext): ToolDefinition[] {
  return [
    {
      name: "capture_config",
      description:
        "Return the effective capture-plan configuration: every option with its value and source layer, the resolved config file paths, and any warnings.",
      input: { type: "object", properties: {} },
      async execute(_input, toolCtx) {
        const dir = await sessionDirectory(ctx, toolCtx.sessionID)
        return asContent(await buildConfigReport(dir))
      },
    },
    {
      name: "capture_session_print",
      description:
        "Return details for the current session: id, project, model, duration, token usage, top tools and MCP servers.",
      input: { type: "object", properties: {} },
      async execute(_input, toolCtx) {
        const dir = await sessionDirectory(ctx, toolCtx.sessionID)
        return asContent(await buildSessionPrintReport(ctx, toolCtx.sessionID, dir))
      },
    },
    {
      name: "capture_session_toggle",
      description:
        "Turn capture-plan session document capture on or off, writing the setting to the project or user config file. Returns the written path and the effective value.",
      input: {
        type: "object",
        properties: {
          scope: { type: "string", enum: ["project", "user"] },
          enabled: { type: "boolean" },
        },
        required: ["scope", "enabled"],
      },
      async execute(input, toolCtx) {
        const directory = await sessionDirectory(ctx, toolCtx.sessionID)
        const result = await setSessionEnabled({
          scope: readScope(input),
          enabled: readEnabled(input),
          directory,
          projectDir: ".opencode",
        })
        return asContent(result)
      },
    },
  ]
}

/** Load the skill bodies from the sibling `skills/` directory. */
function buildSkills(): SkillDefinition[] {
  return SKILLS.map(({ id, description }) => {
    const path = fileURLToPath(new URL(`./skills/${id}.md`, import.meta.url))
    return { id, name: id, description, path, content: readFileSync(path, "utf8") }
  })
}

/** Handle for the runtime registrations: `dispose` removes the tools and skills again. */
export interface RuntimeRegistration {
  dispose(): Promise<void>
}

/** The `dispose` of a transform's `Registration`, or null when the result carries none. */
function disposerOf(registration: unknown): (() => Promise<void>) | null {
  if (typeof registration !== "object" || registration === null) return null
  const dispose = (registration as { dispose?: unknown }).dispose
  return typeof dispose === "function" ? () => Promise.resolve(dispose.call(registration)) : null
}

/** Dispose every registration, settling all of them even if one fails. */
async function disposeAll(disposers: readonly (() => Promise<void>)[]): Promise<void> {
  const results = await Promise.allSettled(disposers.map((dispose) => dispose()))
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected")
  if (failed) throw failed.reason
}

/**
 * Register the capture-plan runtime tools and skills with OpenCode.
 *
 * Returns a handle whose `dispose` removes them (the plugin's cleanup calls it, so a reload
 * does not leave stale or duplicate tools). Rejects if registration fails, after disposing
 * whatever was already registered; the caller decides whether that is fatal.
 */
export async function registerRuntime(ctx: RuntimeContext): Promise<RuntimeRegistration> {
  const tools = buildTools(ctx)
  const skills = buildSkills()
  const disposers: (() => Promise<void>)[] = []
  try {
    const toolRegistration = await ctx.tool.transform((editor) => {
      for (const tool of tools) editor.add(tool)
    })
    const disposeTools = disposerOf(toolRegistration)
    if (disposeTools) disposers.push(disposeTools)
    const skillRegistration = await ctx.skill.transform((editor) => {
      for (const skill of skills) editor.add(skill)
    })
    const disposeSkills = disposerOf(skillRegistration)
    if (disposeSkills) disposers.push(disposeSkills)
  } catch (err) {
    await disposeAll(disposers).catch(() => {})
    throw err
  }
  return { dispose: () => disposeAll(disposers) }
}

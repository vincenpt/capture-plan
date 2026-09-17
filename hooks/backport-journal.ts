#!/usr/bin/env bun
// backport-journal.ts — Import plans from Claude Code's plans dir into Obsidian vault + journal
// CLI script (not a hook). Run via: bun hooks/backport-journal.ts [options]

import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import {
  appendOrCreateCallout,
  type Config,
  claudeConfigDir,
  createVaultNote,
  extractTitle,
  formatJournalRevision,
  formatTagsYaml,
  getDatePartsFor,
  getDayName,
  getJournalPathForDate,
  getPlanDatePath,
  getProjectLabel,
  getProjectName,
  isDir,
  isPlanDir,
  listVaultMarkdownFiles,
  loadConfig,
  nextCounter,
  padCounter,
  readVaultProperty,
  safeReaddir,
  stripTitleLine,
  summarizeWithClaude,
  toSlug,
  updateJournalFrontmatter,
  vaultIsAccessible,
} from "./shared.ts"

/** Metadata for a plan file discovered in `<config-dir>/plans/`, including import status. */
export interface PlanInfo {
  sourceSlug: string // e.g., "abundant-juggling-petal"
  sourcePath: string // <config-dir>/plans/abundant-juggling-petal.md
  title: string // First # heading
  date: string // YYYY-MM-DD from file birthtime
  time: string // HH:MM from file birthtime
  ampmTime: string // "2:30 PM"
  projectCwd: string // /Users/k/src/perforce/cto/p4c-backoffice
  projectLabel: string // cto/p4c-backoffice
  isImported: boolean // true if source_slug already in vault
}

/** Summary of a backport run: counts of scanned, skipped, and created plans plus any errors. */
export interface BackportResult {
  scanned: number
  skipped: number
  created: number
  errors: string[]
  details: Array<{
    planDir: string
    title: string
    status: "created" | "skipped" | "error"
    reason?: string
  }>
}

interface CliArgs {
  list: boolean
  all: boolean
  from?: string
  to?: string
  plans?: string[] // source slugs
  project?: string // project label substring filter
  dryRun: boolean
  skipSummarize: boolean
  cwd?: string
}

let PLANS_DIR = join(claudeConfigDir(), "plans")
let PROJECTS_DIR = join(claudeConfigDir(), "projects")

/** @internal Test-only setter for plans directory */
export function _setPlansDirForTest(dir: string): void {
  PLANS_DIR = dir
}

/** @internal Test-only setter for projects directory */
export function _setProjectsDirForTest(dir: string): void {
  PROJECTS_DIR = dir
}

/** Parse CLI arguments into structured options for the backport command. */
export function parseArgs(argv: string[]): CliArgs {
  const args: CliArgs = { list: false, all: false, dryRun: false, skipSummarize: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--list") args.list = true
    else if (arg === "--all") args.all = true
    else if (arg === "--dry-run") args.dryRun = true
    else if (arg === "--skip-summarize") args.skipSummarize = true
    else if (arg.startsWith("--from=")) args.from = arg.slice(7)
    else if (arg.startsWith("--to=")) args.to = arg.slice(5)
    else if (arg.startsWith("--cwd=")) args.cwd = arg.slice(6)
    else if (arg.startsWith("--plans=")) args.plans = arg.slice(8).split(",")
    else if (arg.startsWith("--project=")) args.project = arg.slice(10)
  }
  return args
}

/** Scan JSONL session files to build a map from plan slug to its originating project cwd. */
export function buildSlugProjectMap(): Map<string, string> {
  const map = new Map<string, string>()
  for (const dir of safeReaddir(PROJECTS_DIR)) {
    const dirPath = join(PROJECTS_DIR, dir)
    if (!isDir(dirPath)) continue
    for (const file of safeReaddir(dirPath)) {
      if (!file.endsWith(".jsonl")) continue
      try {
        const content = readFileSync(join(dirPath, file), "utf-8")
        for (const line of content.split("\n")) {
          if (!line.includes('"slug"')) continue
          try {
            const entry = JSON.parse(line)
            if (entry.slug && entry.cwd && !map.has(entry.slug)) {
              map.set(entry.slug, entry.cwd)
              break
            }
          } catch {
            /* skip malformed lines */
          }
        }
      } catch {
        /* skip unreadable files */
      }
    }
  }
  return map
}

/** Scan existing vault plan notes to collect source_slug values, used to deduplicate
 *  imports. One recursive CLI listing finds every `plan.md` under the plan root,
 *  regardless of date scheme; each one's `source_slug` is then read as a property.
 *
 *  A bulk `search:context` over the tree would need only a single round trip, but it
 *  depends on Obsidian's search index being current. A missed hit here silently
 *  re-imports an already-imported plan, so the per-note property reads are preferred. */
export function getImportedSlugs(planPathRelative: string, vault?: string): Set<string> {
  const imported = new Set<string>()
  for (const relPath of listVaultMarkdownFiles(planPathRelative, vault)) {
    if (!relPath.endsWith("/plan.md")) continue
    // Require an NNN-slug parent so unrelated notes never cost a round trip.
    const planDirName = relPath.split("/").at(-2)
    if (!planDirName || !isPlanDir(planDirName)) continue
    const slug = readVaultProperty(relPath, "source_slug", vault)
    if (slug) imported.add(slug.trim())
  }
  return imported
}

/** Discover all plan files in `<config-dir>/plans/`, resolving their project and import status. */
export function discoverPlans(planPathRelative: string, vault?: string): PlanInfo[] {
  const slugProjectMap = buildSlugProjectMap()
  const importedSlugs = getImportedSlugs(planPathRelative, vault)

  const plans: PlanInfo[] = []
  for (const file of safeReaddir(PLANS_DIR)) {
    if (!file.endsWith(".md") || file.includes("-agent-")) continue

    const slug = file.replace(/\.md$/, "")
    const fullPath = join(PLANS_DIR, file)

    let content: string
    try {
      content = readFileSync(fullPath, "utf-8")
    } catch {
      continue
    }

    const title = extractTitle(content)
    const stat = statSync(fullPath)
    const birthtime = stat.birthtime
    const { dateKey, timeStr, ampmTime } = getDatePartsFor(birthtime)

    const cwd = slugProjectMap.get(slug) || ""

    plans.push({
      sourceSlug: slug,
      sourcePath: fullPath,
      title,
      date: dateKey,
      time: timeStr,
      ampmTime,
      projectCwd: cwd,
      projectLabel: getProjectLabel(cwd),
      isImported: importedSlugs.has(slug),
    })
  }

  plans.sort((a, b) => a.date.localeCompare(b.date) || a.sourceSlug.localeCompare(b.sourceSlug))
  return plans
}

/** Apply date range, project, and slug filters to a list of discovered plans. */
export function filterPlans(plans: PlanInfo[], args: CliArgs): PlanInfo[] {
  let filtered = plans

  if (args.from) {
    const from = args.from
    filtered = filtered.filter((p) => p.date >= from)
  }
  if (args.to) {
    const to = args.to
    filtered = filtered.filter((p) => p.date <= to)
  }
  if (args.project) {
    const proj = args.project.toLowerCase()
    filtered = filtered.filter((p) => p.projectLabel.toLowerCase().includes(proj))
  }
  if (args.plans) {
    const slugSet = new Set(args.plans)
    filtered = filtered.filter((p) => slugSet.has(p.sourceSlug))
  }

  return filtered
}

const PLAN_SYSTEM_PROMPT = `You are a concise note-taking assistant. Given an engineering plan, output exactly two lines:
Line 1: A 1-2 sentence summary (max 200 chars). Be specific about what will be built or changed.
Line 2: 1-2 lowercase kebab-case tags relevant to the plan topic (comma-separated, no # prefix).
Output ONLY these two lines.`

function fallbackSummary(content: string): string {
  return (
    content
      .replace(/^---[\s\S]*?---/, "")
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/^(?:#+\s*|\|.*\|$|\s*[-*]\s+)/gm, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200) || "Captured from Claude Code session."
  )
}

/** Import selected plans into the Obsidian vault, creating notes and journal entries. Skips already-imported plans. */
export async function backportPlans(
  plans: PlanInfo[],
  config: Config,
  options: { dryRun: boolean; skipSummarize: boolean },
): Promise<BackportResult> {
  const result: BackportResult = {
    scanned: plans.length,
    skipped: 0,
    created: 0,
    errors: [],
    details: [],
  }

  for (const plan of plans) {
    if (plan.isImported) {
      result.skipped++
      result.details.push({
        planDir: plan.sourceSlug,
        title: plan.title,
        status: "skipped",
        reason: "Already imported",
      })
      continue
    }

    try {
      const content = readFileSync(plan.sourcePath, "utf-8")
      const title = plan.title
      const slug = toSlug(title)
      const dateParts = getDatePartsFor(new Date(`${plan.date}T12:00:00`))
      const dateDirRelative = getPlanDatePath(config, dateParts)
      const counter = nextCounter(dateDirRelative, config.vault)

      const planDir = `${dateDirRelative}/${padCounter(counter)}-${slug}`
      const planPath = `${planDir}/plan`

      const birthtime = new Date(`${plan.date}T${plan.time || "12:00"}`)
      const journalPath = getJournalPathForDate(config, birthtime)
      const { datetime } = getDatePartsFor(birthtime)

      let summary: string
      let tags: string
      if (options.skipSummarize) {
        summary = fallbackSummary(content)
        tags = ""
      } else {
        const res = await summarizeWithClaude(content, PLAN_SYSTEM_PROMPT)
        summary = res.summary
        tags = res.tags
      }

      const project = getProjectName(plan.projectCwd, config.project_name)
      const tagsYaml = formatTagsYaml(tags)

      const noteContent = `---
created: "[[${journalPath}|${datetime}]]"${project ? `\nproject: ${project}` : ""}
source_slug: ${plan.sourceSlug}${tagsYaml ? `\ntags:\n${tagsYaml}` : ""}
---
# ${title}

${stripTitleLine(content)}
`

      const revision = formatJournalRevision(
        plan.ampmTime || "Plan",
        planPath,
        "plan",
        "",
        summary,
        tags,
      )

      if (!options.dryRun) {
        createVaultNote(planPath, noteContent, config.vault)
        await appendOrCreateCallout(
          title,
          revision,
          project,
          "plan-mode",
          journalPath,
          config.vault,
        )

        updateJournalFrontmatter(
          journalPath,
          { date: plan.date, day: getDayName(new Date(`${plan.date}T12:00:00`)), project, tags },
          config.vault,
        )
      }

      result.created++
      result.details.push({
        planDir: plan.sourceSlug,
        title: plan.title,
        status: "created",
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      result.errors.push(`${plan.sourceSlug}: ${msg}`)
      result.details.push({
        planDir: plan.sourceSlug,
        title: plan.title,
        status: "error",
        reason: msg,
      })
    }
  }

  return result
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const config = await loadConfig(args.cwd)

  if (!vaultIsAccessible(config.vault)) {
    console.error(
      JSON.stringify({ error: "Cannot reach the vault. Check your capture-plan.toml config." }),
    )
    process.exit(1)
  }

  const plans = discoverPlans(config.plan.path, config.vault)

  if (args.list) {
    const filtered = filterPlans(plans, args)
    console.log(JSON.stringify(filtered, null, 2))
    process.exit(0)
  }

  if (!args.all && !args.from && !args.to && !args.plans && !args.project) {
    console.error(
      JSON.stringify({
        error: "Specify --all, --from/--to, --project, or --plans to select plans for import.",
      }),
    )
    process.exit(1)
  }

  const selected = filterPlans(plans, args)
  const result = await backportPlans(selected, config, {
    dryRun: args.dryRun,
    skipSummarize: args.skipSummarize,
  })

  console.log(JSON.stringify(result, null, 2))
}

if (import.meta.main) main()

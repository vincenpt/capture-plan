import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, hostname, tmpdir } from "node:os"
import { join } from "node:path"
import {
  claudeConfigDir,
  DEFAULT_CONFIG,
  findTranscriptPath,
  getUserConfigDir,
  isSessionJournalEnabled,
  loadConfig,
  loadProjectConfigLayers,
  loadToml,
  parseSessionSummaryOutput,
  projectSlug,
  resolveHostLabel,
  sessionScanRoots,
  summarizeSession,
  userGlobalConfigPath,
} from "../lib/config.ts"

/** Save an env var in beforeEach and restore it in afterEach, so a failing
 *  assertion mid-test can't leak mutated env state into later tests. */
function preserveEnv(name: string): void {
  let original: string | undefined
  beforeEach(() => {
    original = process.env[name]
  })
  afterEach(() => {
    if (original === undefined) delete process.env[name]
    else process.env[name] = original
  })
}

describe("claudeConfigDir", () => {
  preserveEnv("CLAUDE_CONFIG_DIR")

  it("returns CLAUDE_CONFIG_DIR when set", () => {
    process.env.CLAUDE_CONFIG_DIR = "/Users/testuser/.claude-work"
    expect(claudeConfigDir()).toBe("/Users/testuser/.claude-work")
  })

  it("trims surrounding whitespace from CLAUDE_CONFIG_DIR", () => {
    process.env.CLAUDE_CONFIG_DIR = " /Users/testuser/.claude-work "
    expect(claudeConfigDir()).toBe("/Users/testuser/.claude-work")
  })

  it("falls back to ~/.claude when unset", () => {
    delete process.env.CLAUDE_CONFIG_DIR
    expect(claudeConfigDir()).toBe(join(homedir(), ".claude"))
  })

  it("falls back to ~/.claude when set to an empty or blank string", () => {
    process.env.CLAUDE_CONFIG_DIR = "  "
    expect(claudeConfigDir()).toBe(join(homedir(), ".claude"))
  })
})

describe("getUserConfigDir", () => {
  preserveEnv("LOCALAPPDATA")

  it("returns LOCALAPPDATA path on win32 when LOCALAPPDATA is set", () => {
    process.env.LOCALAPPDATA = "C:\\Users\\testuser\\AppData\\Local"
    expect(getUserConfigDir("win32")).toBe(
      join("C:\\Users\\testuser\\AppData\\Local", "capture-plan"),
    )
  })

  it("returns AppData\\Local fallback on win32 when LOCALAPPDATA is unset", () => {
    delete process.env.LOCALAPPDATA
    expect(getUserConfigDir("win32")).toBe(join(homedir(), "AppData", "Local", "capture-plan"))
  })

  it("returns ~/.config/capture-plan on non-Windows", () => {
    const result = getUserConfigDir("linux")
    expect(result).toBe(join(homedir(), ".config", "capture-plan"))
  })
})

describe("userGlobalConfigPath", () => {
  it("appends config.toml to getUserConfigDir()", () => {
    const configDir = getUserConfigDir()
    expect(userGlobalConfigPath()).toBe(join(configDir, "config.toml"))
  })
})

describe("findTranscriptPath", () => {
  it("returns null when cwd is not provided", () => {
    const result = findTranscriptPath("session-123")
    expect(result).toBeNull()
  })

  it("handles forward slashes in cwd path", () => {
    expect(projectSlug("/home/user/projects/my-project")).toBe("--home-user-projects-my-project")
  })

  it("handles backslashes in cwd path (Windows)", () => {
    expect(projectSlug("C:\\Users\\testuser\\projects\\my-project")).toBe(
      "-C-Users-testuser-projects-my-project",
    )
  })

  it("removes drive letter colon on Windows paths", () => {
    const slug = projectSlug("C:\\Users\\testuser\\projects")
    expect(slug).toBe("-C-Users-testuser-projects")
    expect(slug.includes(":")).toBe(false)
  })

  it("handles mixed separators", () => {
    expect(projectSlug("C:\\Users/testuser\\projects/my-project")).toBe(
      "-C-Users-testuser-projects-my-project",
    )
  })
})

describe("loadConfig project_name", () => {
  function writeProjectToml(contents: string): string {
    const cwd = mkdtempSync(join(tmpdir(), "cp-project-name-"))
    mkdirSync(join(cwd, ".claude"), { recursive: true })
    writeFileSync(join(cwd, ".claude", "capture-plan.toml"), contents)
    return cwd
  }

  it("resolves project_name from project-local TOML", async () => {
    const cwd = writeProjectToml('project_name = "my-custom-project"\n')
    try {
      const config = await loadConfig(cwd)
      expect(config.project_name).toBe("my-custom-project")
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it("trims whitespace from project_name", async () => {
    const cwd = writeProjectToml('project_name = "  padded  "\n')
    try {
      const config = await loadConfig(cwd)
      expect(config.project_name).toBe("padded")
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it("falls back to undefined when project_name is an empty string", async () => {
    const cwd = writeProjectToml('project_name = ""\n')
    try {
      const config = await loadConfig(cwd)
      expect(config.project_name).toBeUndefined()
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})

describe("CONFIG_DEBUG_LOG path", () => {
  it("uses platform-aware temp directory, not hardcoded /tmp", async () => {
    // CONFIG_DEBUG_LOG is module-private, so check the source directly:
    // the debug log path must be built with tmpdir(), never a hardcoded /tmp prefix.
    // (tmpdir() itself may legitimately return "/tmp" on Linux.)
    const source = await Bun.file(join(import.meta.dir, "..", "lib", "config.ts")).text()
    const definition = source.split("\n").find((line) => line.includes("CONFIG_DEBUG_LOG ="))
    expect(definition).toBeDefined()
    expect(definition).toContain("tmpdir()")
    expect(definition).not.toContain('"/tmp')
  })
})

describe("DEFAULT_CONFIG skills field", () => {
  it("has path 'Claude/Skills'", () => {
    expect(DEFAULT_CONFIG.skills.path).toBe("Claude/Skills")
  })

  it("has date_scheme 'calendar'", () => {
    expect(DEFAULT_CONFIG.skills.date_scheme).toBe("calendar")
  })
})

function makeProjectDir(suffix: string, toml: string): string {
  const dir = join(tmpdir(), `capture-plan-test-${Date.now()}-${suffix}`)
  const claudeDir = join(dir, ".claude")
  mkdirSync(claudeDir, { recursive: true })
  writeFileSync(join(claudeDir, "capture-plan.toml"), toml, "utf8")
  return dir
}

describe("loadConfig – skills resolution", () => {
  it("uses explicit [skills].path from project TOML", async () => {
    const dir = makeProjectDir(
      "skills-path",
      '[skills]\npath = "Custom/Activity"\ndate_scheme = "calendar"\n',
    )
    const config = await loadConfig(dir)
    expect(config.skills.path).toBe("Custom/Activity")
  })

  it("uses explicit [skills].date_scheme over inherited plan scheme", async () => {
    const dir = makeProjectDir(
      "skills-scheme-wins",
      '[plan]\ndate_scheme = "compact"\n[skills]\npath = "Custom/Activity"\ndate_scheme = "flat"\n',
    )
    const config = await loadConfig(dir)
    expect(config.skills.date_scheme).toBe("flat")
    expect(config.plan.date_scheme).toBe("compact")
  })

  it("inherits plan date_scheme when [skills] omits date_scheme", async () => {
    const dir = makeProjectDir(
      "skills-inherits-plan",
      '[plan]\ndate_scheme = "compact"\n[skills]\npath = "Custom/Activity"\n',
    )
    const config = await loadConfig(dir)
    expect(config.skills.date_scheme).toBe("compact")
  })

  it("inherits calendar when plan date_scheme is calendar and [skills] omits date_scheme", async () => {
    const dir = makeProjectDir(
      "skills-inherits-calendar",
      '[plan]\ndate_scheme = "calendar"\n[skills]\npath = "Custom/Activity"\n',
    )
    const config = await loadConfig(dir)
    expect(config.skills.date_scheme).toBe("calendar")
  })

  it("capture_skills nested under [skills] table is read correctly", async () => {
    const dir = makeProjectDir(
      "capture-skills-nested",
      'vault = "Test"\n[plan]\npath = "X"\n[skills]\npath = "Y"\ncapture_skills = ["simplify", "code-review"]\n',
    )
    const config = await loadConfig(dir)
    expect(config.capture_skills).toEqual(["simplify", "code-review"])
  })

  it("capture_skills appearing after [plan] table is still recovered", async () => {
    const dir = makeProjectDir(
      "capture-skills-after-plan",
      'vault = "T"\n[plan]\npath = "X"\ncapture_skills = ["test-only-skill-plan"]\n',
    )
    const config = await loadConfig(dir)
    expect(config.capture_skills).toEqual(["test-only-skill-plan"])
  })

  it("capture_skills appearing after [journal] table is still recovered", async () => {
    // Mirrors the actual main-win bug: key placed after [journal] gets scoped as journal.capture_skills
    const dir = makeProjectDir(
      "capture-skills-after-journal",
      'vault = "T"\n[plan]\npath = "X"\n[journal]\npath = "Y"\ncapture_skills = ["test-only-skill-journal","code-review"]\n',
    )
    const config = await loadConfig(dir)
    expect(config.capture_skills).toEqual(["test-only-skill-journal", "code-review"])
  })

  it("capture_skills appearing after [session] table is still recovered", async () => {
    const dir = makeProjectDir(
      "capture-skills-after-session",
      'vault = "T"\n[session]\nenabled = true\ncapture_skills = ["test-only-skill-session"]\n',
    )
    const config = await loadConfig(dir)
    expect(config.capture_skills).toEqual(["test-only-skill-session"])
  })

  it("falls back to calendar (not plan's scheme) when [skills].date_scheme is invalid", async () => {
    // resolveScheme("not-a-valid-scheme") returns "calendar" — the hardcoded default,
    // NOT the plan's scheme ("monthly"). This is intentional: invalid values are
    // treated as if the key were absent, but the fallback is always "calendar",
    // not the inherited plan scheme.
    const dir = makeProjectDir(
      "skills-invalid-scheme",
      '[plan]\ndate_scheme = "monthly"\n[skills]\npath = "Custom/Activity"\ndate_scheme = "not-a-valid-scheme"\n',
    )
    const config = await loadConfig(dir)
    expect(config.skills.date_scheme).toBe("calendar")
  })
})

describe("loadConfig – stray top-level scalar recovery", () => {
  it("vault key placed under [journal] is still recovered as top-level", async () => {
    const dir = makeProjectDir("stray-vault", '[journal]\npath = "J"\nvault = "VaultX"\n')
    const config = await loadConfig(dir)
    expect(config.vault).toBe("VaultX")
  })

  it("context_cap key placed under [journal] is still recovered as top-level", async () => {
    const dir = makeProjectDir(
      "stray-context-cap",
      'vault = "T"\n[journal]\npath = "J"\ncontext_cap = 500000\n',
    )
    const config = await loadConfig(dir)
    expect(config.context_cap).toBe(500000)
  })

  it("superpowers_spec_pattern key placed under [journal] is still recovered as top-level", async () => {
    const dir = makeProjectDir(
      "stray-spec-pattern",
      'vault = "T"\n[journal]\npath = "J"\nsuperpowers_spec_pattern = "/sp-specs/"\n',
    )
    const config = await loadConfig(dir)
    expect(config.superpowers_spec_pattern).toBe("/sp-specs/")
  })

  it("superpowers_plan_pattern key placed under [journal] is still recovered as top-level", async () => {
    const dir = makeProjectDir(
      "stray-plan-pattern",
      'vault = "T"\n[journal]\npath = "J"\nsuperpowers_plan_pattern = "/sp-plans/"\n',
    )
    const config = await loadConfig(dir)
    expect(config.superpowers_plan_pattern).toBe("/sp-plans/")
  })
})

describe("loadConfig – session journal keys", () => {
  // Isolate from the developer's real user-global config: [session] is deep-merged across
  // layers, so a machine-wide `journal = true` would otherwise leak into the "off" case.
  preserveEnv("LOCALAPPDATA")
  preserveEnv("HOME")
  let isolatedUserDir = ""
  beforeEach(() => {
    isolatedUserDir = mkdtempSync(join(tmpdir(), "capture-plan-no-user-config-"))
    process.env.LOCALAPPDATA = isolatedUserDir
    process.env.HOME = isolatedUserDir
  })
  afterEach(() => {
    rmSync(isolatedUserDir, { recursive: true, force: true })
  })

  it("reads the user-global layer from the environment in effect at call time", async () => {
    const userDir = getUserConfigDir()
    expect(userDir.startsWith(isolatedUserDir)).toBe(true)
    mkdirSync(userDir, { recursive: true })
    writeFileSync(join(userDir, "config.toml"), "[session]\nenabled = true\njournal = true\n")
    const config = await loadConfig(makeProjectDir("sj-user", "[session]\nenabled = true\n"))
    expect(config.session.journal).toBe(true)
  })

  it("session.journal resolves true only when explicitly set", async () => {
    const on = await loadConfig(
      makeProjectDir("sj-on", "[session]\nenabled = true\njournal = true\n"),
    )
    expect(on.session.journal).toBe(true)
    expect(isSessionJournalEnabled(on)).toBe(true)
    const off = await loadConfig(makeProjectDir("sj-off", "[session]\nenabled = true\n"))
    expect(off.session.journal).toBe(false)
    expect(isSessionJournalEnabled(off)).toBe(false)
  })

  it("journal without enabled is not active", () => {
    expect(
      isSessionJournalEnabled({ ...DEFAULT_CONFIG, session: { path: "S", journal: true } }),
    ).toBe(false)
  })

  it("resolveHostLabel prefers host_label, else short hostname", () => {
    expect(resolveHostLabel({ path: "S", host_label: "laptop" })).toBe("laptop")
    expect(resolveHostLabel({ path: "S" })).toBe(hostname().split(".")[0])
  })

  it("sessionScanRoots dedupes and always includes path", () => {
    expect(
      sessionScanRoots({
        path: "Claude/Win/Sessions",
        scan_paths: ["Claude\\Win\\Sessions", "Claude/WSL/Sessions/"],
      }),
    ).toEqual(["Claude/Win/Sessions", "Claude/WSL/Sessions"])
  })

  it("non-array scan_paths is ignored", async () => {
    const cfg = await loadConfig(makeProjectDir("sj-scan-bad", '[session]\nscan_paths = "x"\n'))
    expect(cfg.session.scan_paths).toBeUndefined()
  })

  it("reads host_label and scan_paths", async () => {
    const cfg = await loadConfig(
      makeProjectDir("sj-scan", '[session]\nhost_label = "wsl"\nscan_paths = ["A/B"]\n'),
    )
    expect(cfg.session.host_label).toBe("wsl")
    expect(cfg.session.scan_paths).toEqual(["A/B"])
  })
})

describe("loadConfig – opencode project layer", () => {
  /** Create a temp project cwd with the given `<dir>/capture-plan.toml` files. */
  function makeDir(layers: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), "capture-plan-opencode-"))
    for (const [layerDir, toml] of Object.entries(layers)) {
      mkdirSync(join(dir, layerDir), { recursive: true })
      writeFileSync(join(dir, layerDir, "capture-plan.toml"), toml, "utf8")
    }
    return dir
  }

  it("reads .opencode/capture-plan.toml when it is the only project layer", async () => {
    const dir = makeDir({
      ".opencode":
        'vault = "X"\nsummarize_model = "openrouter/deepseek/deepseek-v4.1-flash-1017"\n',
    })
    try {
      const config = await loadConfig(dir)
      expect(config.vault).toBe("X")
      expect(config.summarize_model).toBe("openrouter/deepseek/deepseek-v4.1-flash-1017")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("prefers .opencode over .claude on conflicting top-level keys", async () => {
    const dir = makeDir({
      ".claude": 'vault = "claude-vault"\nproject_name = "claude-project"\n',
      ".opencode": 'vault = "opencode-vault"\n',
    })
    try {
      const config = await loadConfig(dir)
      expect(config.vault).toBe("opencode-vault")
      // Non-conflicting keys from the earlier layer survive.
      expect(config.project_name).toBe("claude-project")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("deep-merges [session] tables with .opencode winning conflicts", async () => {
    const dir = makeDir({
      ".claude":
        '[session]\nenabled = true\nhost_label = "claude-host"\npath = "Claude/ClaudeSessions"\n',
      ".opencode": '[session]\npath = "Claude/OpenCodeSessions"\n',
    })
    try {
      const config = await loadConfig(dir)
      expect(config.session.enabled).toBe(true)
      expect(config.session.host_label).toBe("claude-host")
      expect(config.session.path).toBe("Claude/OpenCodeSessions")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("deep-merges [bases] tables with .opencode winning conflicts", async () => {
    const dir = makeDir({
      ".claude": "[bases]\nenabled = false\n",
      ".opencode": '[bases]\npath = "Claude/OpenCodeBases"\n',
    })
    try {
      const config = await loadConfig(dir)
      expect(config.bases.enabled).toBe(false)
      expect(config.bases.path).toBe("Claude/OpenCodeBases")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("leaves the project layer empty when neither file exists", async () => {
    const dir = makeDir({})
    try {
      // Assert only the project-local layer, so this never depends on the machine's
      // real user-global config (which may set project_name, misplaced keys, etc.).
      expect(await loadProjectConfigLayers(dir)).toEqual([null, null])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("loadToml", () => {
  it("parses a real TOML file into an object", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-load-toml-"))
    const path = join(dir, "capture-plan.toml")
    writeFileSync(path, 'vault = "V"\n[plan]\npath = "P"\n', "utf8")
    try {
      expect(await loadToml(path)).toEqual({ vault: "V", plan: { path: "P" } })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("returns null for a malformed TOML file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-load-toml-bad-"))
    const path = join(dir, "capture-plan.toml")
    writeFileSync(path, "vault = [unclosed\n", "utf8")
    try {
      expect(await loadToml(path)).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("returns null when the file does not exist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cp-load-toml-missing-"))
    try {
      expect(await loadToml(join(dir, "nope.toml"))).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("session summary", () => {
  preserveEnv("CAPTURE_PLAN_MOCK_SUMMARIZE")

  it("parses three lines", () => {
    expect(
      parseSessionSummaryOutput(
        "Fix capture dirs\nTightened the Stop guard.\ncapture-dirs, hooks\n",
      ),
    ).toEqual({
      title: "Fix capture dirs",
      summary: "Tightened the Stop guard.",
      tags: "capture-dirs,hooks",
    })
  })

  it("strips leading labels", () => {
    expect(parseSessionSummaryOutput("Title: A\nSummary: B.\nTags: x")).toEqual({
      title: "A",
      summary: "B.",
      tags: "x",
    })
  })

  it("returns null on one line or empty", () => {
    expect(parseSessionSummaryOutput("only a title")).toBeNull()
    expect(parseSessionSummaryOutput("")).toBeNull()
  })

  it("yields empty tags when the third line is absent", () => {
    expect(parseSessionSummaryOutput("T\nS.")?.tags).toBe("")
  })

  it("truncates title to 60 and summary to 200", () => {
    const parsed = parseSessionSummaryOutput(`${"t".repeat(100)}\n${"s".repeat(300)}\nx`)
    expect(parsed?.title).toHaveLength(60)
    expect(parsed?.summary).toHaveLength(200)
  })

  it("mock mode returns deterministic summary", async () => {
    process.env.CAPTURE_PLAN_MOCK_SUMMARIZE = "1"
    const result = await summarizeSession("fix the bug", "fixed\n  it")
    expect(result).toEqual({ title: "fix the bug", summary: "fixed it", tags: "e2e-test" })
  })

  it("mock mode falls back to Mock summary for an empty reply", async () => {
    process.env.CAPTURE_PLAN_MOCK_SUMMARIZE = "1"
    expect((await summarizeSession("p", ""))?.summary).toBe("Mock summary")
  })
})

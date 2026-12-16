#!/usr/bin/env bun
// set-session-enabled.ts — Set session.enabled in a TOML config file
// Usage: bun hooks/set-session-enabled.ts <scope> <enabled>
//   scope: "project" | "user"
//   enabled: "true" | "false"

import { setSessionEnabled } from "./lib/session-toggle.ts"

const [scope, enabledStr] = process.argv.slice(2)

if ((scope !== "project" && scope !== "user") || !enabledStr) {
  console.error("Usage: set-session-enabled.ts <project|user> <true|false>")
  process.exit(1)
}

const result = await setSessionEnabled({
  scope,
  enabled: enabledStr === "true",
  directory: process.env.CLAUDE_CWD ?? process.cwd(),
  projectDir: ".claude",
})

console.log(JSON.stringify(result))

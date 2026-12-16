#!/usr/bin/env bun
// print-config.ts — Print full plugin configuration with per-option provenance

import { buildConfigReport } from "./lib/config-report.ts"

console.log(JSON.stringify(await buildConfigReport(process.env.CLAUDE_CWD)))

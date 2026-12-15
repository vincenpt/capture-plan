# Cache-status Prompt Indicator Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A TUI plugin that adds a compact prompt-cache readout (`cache 63k hit · 3m ago · ttl 5m`) to the OpenCode prompt footer, showing hit/miss, read tokens, age, and — only when the route honestly supports it — the cache TTL.

**Architecture:** A discovered OpenCode plugin (server part + TUI part) whose display logic lives in a pure, bun-testable TypeScript module. The TUI wrapper fetches `experimental.session.contextUsage` plus the current model's `cache.ttl`, computes a status object through the pure module, and renders one `<text>` element appended to `prompt.footer`.

**Tech Stack:** TypeScript, Bun (runtime + `bun test`), `@opencode/plugin` (server/tui), `@opentui/solid` + `solid-js` (JSX). No npm install of dependencies — `@opencode/plugin/tui` is resolved by the host at load time.

**Spec:** `docs/superpowers/specs/2026-12-14-cache-status-plugin-design.md`

## Global Constraints

- TUI-only; no server/core changes. `opencode run` / `opencode mini` do not load TUI slots.
- Never guess a TTL: hide the `ttl` segment when the route is unsupported (DeepSeek, Gemini, Grok, Moonshot, Groq, Z.AI, pre-5.6 OpenAI all hide it).
- Data source is `client.experimental.session.contextUsage` — an experimental client surface that can change between releases.
- TTL is a static label, never a countdown.
- Install location: `~/.config/opencode/plugins/cache-status/` (auto-discovered; no config file edit).
- Compact output; render nothing on narrow terminals (gate on `showDetails`) and in shell mode.
- Pure logic module must not import `@opencode/*` so `bun test` runs it standalone.

## Review Focus

The five failure modes the spec implies but a green suite could miss, most likely first:

1. **Configured TTL on an unsupported route must still hide.** A `settings.cache.ttl` set on DeepSeek/Gemini/pre-5.6-OpenAI is ignored by the provider — showing it misleads. → pinned by `resolveTtl` test 11 in Task 1.
2. **Older OpenAI (GPT-5.5 and earlier) must not show `30m`/`12h`.** Writes are free and there is no settable lifetime below GPT-5.6. → pinned by `resolveTtl` test 7 in Task 1.
3. **`~`-prefixed / auto-routed OpenRouter slugs resolve by family, not by a concrete provider string.** → pinned by `resolveTtl` tests 3 and 8 in Task 1.
4. **Fresh session (no assistant message yet) still renders hit/miss and tokens, with age omitted.** → pinned by `computeStatus`/`formatStatus` test in Task 2.
5. **Token abbreviation boundaries (`999` vs `1000`, exactly `1_000_000`) compact without breaking the string.** → pinned by `formatTokens` tests in Task 2.

---

### Task 1: Scaffold + TTL support/resolution (`resolveTtl`)

**Files:**
- Create: `~/.config/opencode/plugins/cache-status/package.json`
- Create: `~/.config/opencode/plugins/cache-status/src/status.ts`
- Test: `~/.config/opencode/plugins/cache-status/src/status.test.ts`

**Interfaces:**
- Produces (used by Tasks 2–3):
```ts
export interface ModelLike {
  id: string                     // catalog id, e.g. "~deepseek/deepseek-flash-latest"
  providerID: string             // e.g. "openrouter"
  cacheFormat?: "anthropic" | "alibaba" | undefined  // compatibility.cacheFormat
  cacheTtl?: string              // merged settings.cache.ttl (model or provider)
}
export function resolveTtl(model: ModelLike): string | undefined
```

- [ ] **Step 1: Write the failing tests** in `src/status.test.ts`

```ts
import { test, expect } from "bun:test"
import { resolveTtl } from "./status"

test("anthropic direct defaults to 5m", () =>
  expect(resolveTtl({ providerID: "anthropic", id: "claude-sonnet-5.5" })).toBe("5m"))

test("openrouter anthropic prefix defaults to 5m", () =>
  expect(resolveTtl({ providerID: "openrouter", id: "anthropic/claude-sonnet-5.5" })).toBe("5m"))

test("openrouter tilde anthropic prefix defaults to 5m", () =>
  expect(resolveTtl({ providerID: "openrouter", id: "~anthropic/claude-sonnet-latest" })).toBe("5m"))

test("configured ttl overrides default on a supported route", () =>
  expect(resolveTtl({ providerID: "anthropic", id: "claude-sonnet-5.5", cacheTtl: "1h" })).toBe("1h"))

test("cacheFormat anthropic marks the route supported", () =>
  expect(resolveTtl({ providerID: "litellm", id: "claude-sonnet-5-5", cacheFormat: "anthropic" })).toBe("5m"))

test("openai gpt-5.6 and later defaults to 30m", () =>
  expect(resolveTtl({ providerID: "openai", id: "gpt-5.6-sol" })).toBe("30m"))

test("openrouter openai gpt-6 supports a configured 12h", () =>
  expect(resolveTtl({ providerID: "openrouter", id: "openai/gpt-6.1-sol", cacheTtl: "12h" })).toBe("12h"))

test("openai before gpt-5.6 is unsupported", () =>
  expect(resolveTtl({ providerID: "openai", id: "gpt-5.5" })).toBeUndefined())

test("deepseek via openrouter is unsupported", () =>
  expect(resolveTtl({ providerID: "openrouter", id: "~deepseek/deepseek-flash-latest" })).toBeUndefined())

test("gemini is unsupported", () =>
  expect(resolveTtl({ providerID: "openrouter", id: "google/gemini-2.5-pro" })).toBeUndefined())

test("configured ttl on an unsupported route still hides", () =>
  expect(resolveTtl({ providerID: "openrouter", id: "openai/gpt-5.5", cacheTtl: "30m" })).toBeUndefined())
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test` in `~/.config/opencode/plugins/cache-status/`
Expected: FAIL — `Cannot find module './status'` (or `resolveTtl is not exported`).

- [ ] **Step 3: Create `package.json`** (minimal; discovered plugins need no dependencies)

```json
{ "name": "cache-status", "private": true, "version": "0.1.0" }
```

- [ ] **Step 4: Implement `resolveTtl` in `src/status.ts`**

Support is the gate; config only changes the value among supported routes. Rules, in order:
1. Determine Anthropic route: `providerID ∈ {anthropic, bedrock, vertex, azure}` OR `cacheFormat === "anthropic"` OR (`providerID === "openrouter"` and id matches `/^(~?)anthropic\//`).
2. Determine OpenAI route: (`providerID === "openai"` OR (`providerID === "openrouter"` and id matches `/^(~?)openai\//`)) AND the first `/gpt-(?:(\d+)(?:\.(\d+))?)/` in `id` resolves to major > 5, or major = 5 with minor ≥ 6.
3. Return `undefined` if neither route supports TTL.
4. Return `cacheTtl` if set.
5. Return `"5m"` for Anthropic, `"30m"` for OpenAI.

- [ ] **Step 5: Run tests to verify they pass**

Run: `bun test`
Expected: PASS — all 11 resolveTtl tests.

- [ ] **Step 6: Commit**

```bash
git init
git add -A
git commit -m "add cache-status scaffold and TTL resolution"
```
(Run in `~/.config/opencode/plugins/cache-status/`; this is an independent repo, not the capture-plan repo.)

---

### Task 2: Status computation and formatting (`computeStatus`, `formatStatus`)

**Files:**
- Modify: `~/.config/opencode/plugins/cache-status/src/status.ts`
- Test: `~/.config/opencode/plugins/cache-status/src/status.test.ts`

**Interfaces:**
- Consumes: `ModelLike`, `resolveTtl` (Task 1).
- Produces (used by Task 3):
```ts
export interface CacheStatus {
  readTokens: number
  hit: boolean
  ageSeconds: number | undefined
  ttl: string | undefined
}
export interface StatusInput {
  cache: { session: { cacheRead: number }, last: { cacheRead: number } }
  lastCompletedAt: number | undefined   // ms since epoch; latest assistant time.completed
  now: number                           // ms since epoch
  model: ModelLike
}
export function computeStatus(input: StatusInput): CacheStatus
export function formatTokens(n: number): string
export function formatAge(seconds: number): string
export function formatStatus(status: CacheStatus): string
```

- [ ] **Step 1: Write the failing tests** (append to `src/status.test.ts`)

```ts
import { computeStatus, formatTokens, formatAge, formatStatus } from "./status"

test("computeStatus: cache hit", () => {
  const s = computeStatus({
    cache: { session: { cacheRead: 691840 }, last: { cacheRead: 63232 } },
    lastCompletedAt: 1_000_000, now: 1_000_180,
    model: { providerID: "anthropic", id: "claude-sonnet-5.5" },
  })
  expect(s.readTokens).toBe(691840)
  expect(s.hit).toBe(true)
  expect(s.ageSeconds).toBe(180)
  expect(s.ttl).toBe("5m")
})

test("computeStatus: cache miss and unknown age", () => {
  const s = computeStatus({
    cache: { session: { cacheRead: 0 }, last: { cacheRead: 0 } },
    lastCompletedAt: undefined, now: 5000,
    model: { providerID: "openrouter", id: "~deepseek/deepseek-flash-latest" },
  })
  expect(s.hit).toBe(false)
  expect(s.ageSeconds).toBeUndefined()
  expect(s.ttl).toBeUndefined()
})

test("formatTokens abbreviates at boundaries", () => {
  expect(formatTokens(999)).toBe("999")
  expect(formatTokens(1000)).toBe("1k")
  expect(formatTokens(63232)).toBe("63k")
  expect(formatTokens(1_500_000)).toBe("1.5m")
})

test("formatAge renders seconds, minutes, hours", () => {
  expect(formatAge(45)).toBe("45s")
  expect(formatAge(180)).toBe("3m")
  expect(formatAge(5400)).toBe("1.5h")
})

test("formatStatus full line", () =>
  expect(formatStatus({ readTokens: 691840, hit: true, ageSeconds: 180, ttl: "5m" }))
    .toBe("cache 692k hit · 3m ago · ttl 5m"))

test("formatStatus omits age and ttl when absent", () =>
  expect(formatStatus({ readTokens: 0, hit: false, ageSeconds: undefined, ttl: undefined }))
    .toBe("cache 0 miss"))

test("formatStatus omits only age when ttl present", () =>
  expect(formatStatus({ readTokens: 63232, hit: true, ageSeconds: undefined, ttl: "30m" }))
    .toBe("cache 63k hit · ttl 30m"))
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test`
Expected: FAIL — `computeStatus is not exported` / `Cannot find name`.

- [ ] **Step 3: Implement the four functions in `src/status.ts`**

- `computeStatus`: `readTokens = cache.session.cacheRead`; `hit = cache.last.cacheRead > 0`; `ageSeconds = lastCompletedAt === undefined ? undefined : Math.max(0, Math.floor((now - lastCompletedAt) / 1000))`; `ttl = resolveTtl(model)`.
- `formatTokens`: `>= 1_000_000` → `"${Math.round(n / 1_000_00) / 10}m"` with trailing `.0` stripped (`1.5m`); `>= 1000` → `"${Math.round(n / 100) / 10}k"` with trailing `.0` stripped (`63k`, `692k`); else the integer as-is (`999`).
- `formatAge`: `>= 3600` → hours with one decimal (`1.5h`); `>= 60` → `Xm`; else `Xs` (integers).
- `formatStatus`: join present parts with `" · "`: `cache ${formatTokens(readTokens)} ${hit ? "hit" : "miss"}`, `${formatAge(ageSeconds)} ago` (only when `ageSeconds !== undefined`), `ttl ${ttl}` (only when `ttl !== undefined`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test`
Expected: PASS — all Task 1 and Task 2 tests.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "add cache status computation and formatting"
```

---

### Task 3: TUI wrapper (`index.ts` + `tui.tsx`)

**Files:**
- Create: `~/.config/opencode/plugins/cache-status/index.ts`
- Create: `~/.config/opencode/plugins/cache-status/tui.tsx`

**Interfaces:**
- Consumes: `computeStatus`, `formatStatus`, `ModelLike` (Tasks 1–2); `@opencode/plugin/tui`; `@opentui/solid` JSX (`<text>`, `<box>`).
- Produces: the plugin as auto-discovered (id `cache-status`).

- [ ] **Step 1: Create `index.ts`** — trivial server part so the plugin loads server-side

```ts
import { Plugin } from "@opencode/plugin"
export default Plugin.define({ id: "cache-status", name: "Cache status", setup() {} })
```

- [ ] **Step 2: Create `tui.tsx`** — register the footer segment

Structure (body left to the implementer; the API calls below are the contract):
- `export default Plugin.define({ id: "cache-status", setup(context) { ... } })` with `import { Plugin } from "@opencode/plugin/tui"`.
- In `setup`, `context.ui.slot({ append: "prompt.footer", render: (input) => ... })`; return the slot's unregister function.
- The `render` body must:
  - Return `null` when `!input.showDetails || input.mode !== "normal" || !input.sessionID`.
  - Hold a Solid `createSignal<CacheStatus | undefined>()`; compute the value inside a reactive `createEffect` keyed on `input.sessionID`.
  - Fetch data: `await context.client.experimental.session.contextUsage({ sessionID })` → `cache`.
  - Get last assistant completion: `await context.data.session.message.sync(sessionID)`, then find the newest message with `type === "assistant"` and a `time.completed`; use it as `lastCompletedAt`.
  - Resolve the model: `context.ui.model.current()` → `{ providerID, modelID }`; find the matching entry in `context.data.location.model.list(location)` (match `providerID` and `id === modelID || modelID === current.modelID`); build `ModelLike` with `id`, `providerID`, `cacheFormat = info.compatibility?.cacheFormat`, and `cacheTtl` = `info.settings?.cache.ttl` (fall back to the provider's `settings.cache.ttl` via `context.data.location.provider.list(location)`).
  - Call `computeStatus({ cache, lastCompletedAt, now: Date.now(), model })`.
  - Keep a second signal that `setInterval` bumps every 1000 ms and include it in the effect's dependency so the `Xm ago` text rolls; `clearInterval` on cleanup.
  - Render `<text wrapMode="none" truncate fg={context.theme.text.muted}>` with `formatStatus(status())`, or `null` when `status()` is `undefined`.

- [ ] **Step 3: Confirm the pure module still tests green**

Run: `bun test` (in `~/.config/opencode/plugins/cache-status/`)
Expected: PASS — unchanged, since `tui.tsx` is not imported by `status.test.ts`.

- [ ] **Step 4: Manual verification in the TUI**

Run: `opencode`, then `/reload`.
Expected:
- A fresh prompt in a `normal`-mode session shows a muted footer segment starting `cache ` after the first response.
- For the current DeepSeek session it renders `cache 692k hit · <n>m ago` (no `ttl`).
- Selecting a Claude model over a normal (non-proxy) Anthropic route adds `· ttl 5m` (or the configured value).
- The segment disappears in shell mode and on terminals narrower than 80 columns.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "add cache status TUI plugin"
```
# Cache-status prompt indicator — design

## Intent / why

Show, in the OpenCode prompt footer (the row where cost and context usage already
appear), the live prompt-cache state of the current session: whether the last
request hit or missed the cache, how many tokens were served from it, how long
since the last request that would have refreshed it, and — only when the model's
route honestly supports and publishes it — the cache TTL.

## Goals

- One compact footer segment: `cache 63k hit · 3m ago · ttl 5m`.
- Truthful for every provider: hit/miss, read tokens, and age are always shown.
- Show the TTL only when it is both known and actually honored; never guess.

## Non-goals

- No server-side or core OpenCode changes.
- Not a live countdown — the TTL is a static label.
- Not a cache warming / keep-alive mechanism.
- No billing-accuracy guarantees: best-effort read of what the API reports.

## Anti-goals (what would make this a failure)

- Showing a countdown or TTL that misleads about a provider's real expiry.
- Displaying a TTL for a provider that ignores it (e.g. DeepSeek implicit caching).
- Breaking or cluttering the footer on narrow terminals.

## Constraints

- TUI-only: `opencode run` / `opencode mini` do not load TUI slots.
- Depends on `experimental.session.contextUsage` and
  `ExperimentalSessionContextUsageInput` — a surface that can change between releases.
- "Age" comes from the latest assistant message's `time.completed`; there is no
  server-side "expires at" timestamp.
- OpenRouter aggregates providers: TTL support is a property of the upstream route
  a request lands on, not of the model weights.

## Approaches

1. **TUI plugin reading `contextUsage` + `ModelInfo` (chosen).** One file, uses data
   the host already computes; no core changes.
2. **Server plugin + RPC.** Richer access to provider internals, but overkill and
   couples to more internal APIs. Rejected.
3. **CLI-only script.** Not visible in the interactive prompt row. Rejected.

## Decisions (as agreed)

- Display: `cache <session-read-tokens> <hit|miss> · <age> ago`, plus
  `· ttl <value>` only when known + supported.
- `hit` when the last request's `cache.read > 0`, else `miss`.
- Age = now − latest assistant message `time.completed`.
- TTL precedence: configured `settings.cache.ttl` (model or provider) wins; else a
  conservative default table (Anthropic route → `5m`, OpenAI GPT-5.6 → `30m`);
  else hidden.
- Static TTL label, not a countdown.
- Install as `~/.config/opencode/plugins/cache-status/`, registered in the global
  `opencode.json` `plugins` array.

## Left to the builder

- Exact slot: `append` to `prompt.footer`; compact formatting and truncation for
  narrow widths.
- The small support/version table keyed on provider + model family; hide on doubt.
- Refresh wiring: fetch on mount and after `session.execution.succeeded`, with a
  1 s tick to roll the age text.
- Empty/unknown states (no assistant message yet, or `contextUsage` unavailable)
  → render nothing.
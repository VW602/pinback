# pinback

Keep project decisions from disappearing when Claude Code compacts a long session.

When auto-compact or `/compact` runs, constraints you set earlier in the session (like "don't touch `db/migrations/`" or "validate Stripe webhooks with raw bytes") often get left out of the summary. `pinback` stores the rules you explicitly pin in `.pinback/decisions.md`, re-injects them after compaction via Claude Code hooks, and writes a receipt showing which ones survived the summary and which ones were dropped.

No API keys, no LLM calls, no runtime dependencies. Runs locally on Node.js 18+.

```text
PinBack Compaction Drop Receipt #3
────────────────────────────────────────────────────────────
Session:   sess-9f31a2  (auto)
Timestamp: 2026-12-18T22:14:09.112Z
Summary:   post-compact (1842 chars)
Results:   3 DROPPED  1 PARTIAL  1 PRESERVED
Restored:  5/5 verbatim (812 / 8500 chars)

  [DROPPED]   D-001 (  0%)  Never modify database migration files under db/migrations/.
  [PRESERVED] D-002 (100%)  Use PostgreSQL advisory locks for billing worker deduplication.
  [PARTIAL]   D-003 ( 50%)  Keep HTTP webhook handler latency below 250ms by enqueueing jobs.
  [DROPPED]   D-004 (  0%)  All public CLI flags must remain backwards-compatible with v1.
  [DROPPED]   D-005 ( 14%)  Always validate Stripe webhook signatures using raw request body bytes.
```

## Setup

```bash
npx pinback init
npx pinback pin "Never modify database migration files under db/migrations/." --tag db
npx pinback pin "Always validate Stripe webhook signatures using raw request body bytes." --tag security
npx pinback doctor
```

`init` creates `.pinback/decisions.md`, adds three slash commands (`/pin`, `/unpin`, `/pins`) under `.claude/commands/`, and merges the compaction hooks into `.claude/settings.json` without touching your existing hooks.

After a `/compact` or auto-compaction, check what was dropped:

```bash
npx pinback receipt
```

If you want faster hook startup without `npx` overhead, install it globally and point `init` at the binary:

```bash
npm install -g pinback
pinback init --bin pinback
```

## CLAUDE.md or pinback?

`CLAUDE.md` is the right place for permanent project rules. `pinback` is for the temporary constraints you give Claude in the middle of a session, like "don't touch auth" or "keep the API response shape as-is". Those aren't worth editing into `CLAUDE.md` every few minutes, and a `/compact` summary can soften or drop them.

## Why explicit pins instead of auto-extraction

Regex extractors that scrape chat logs for words like `"never"` or `"don't"` end up saving throwaway comments ("don't worry about CSS yet") and old instructions you already changed your mind about. Since Claude Code caps `SessionStart` hook output at 10,000 characters, filling that budget with noisy guesses hurts more than it helps.

`pinback` only re-injects decisions you pinned yourself (default cap: 8,500 chars, with a warning if you go over). If you want help finding rules you forgot to pin, run `pinback audit <transcript.jsonl>`. It prints candidate `pinback pin` commands to stdout and never modifies `.pinback/decisions.md`.

## How the hooks work

`pinback init` adds entries for `PreCompact`, `SessionStart` (`matcher: "compact"`), and `PostCompact` in `.claude/settings.json`, each tagged with `# pinback` so `init`, `doctor`, and `uninstall` can find them regardless of `--bin`. A backup of `settings.json` is written only when the file actually changes.

1. `PreCompact` records active pin IDs and the current transcript offset. It never blocks compaction.
2. `SessionStart` (`compact`) injects all active pins verbatim through `hookSpecificOutput.additionalContext`.
3. `PostCompact` receives `compact_summary` and classifies each pin as `PRESERVED`, `PARTIAL`, or `DROPPED`.

One quirk we hit testing on Claude Code 2.1.339: `SessionStart(compact)` fires about 50 ms before `PostCompact`. `pinback` handles both orders. When `SessionStart` runs first, it re-injects your pins right away and writes a provisional receipt (`PENDING`); when `PostCompact` arrives right after, it classifies the pins and updates that same receipt file in place. When `compact_summary` includes both `<analysis>` and `<summary>` blocks, only `<summary>` is checked so scratchpad notes don't count as preserved.

If stdin is malformed or a transcript is missing, hook commands log a warning to `stderr` and exit `0` so they never stall a session.

## Using `--bin`

`--bin` sets the command prefix written into both `.claude/settings.json` and the generated `/pin`, `/unpin`, `/pins` slash commands. Default is `npx -y pinback`.

```bash
pinback init                                                     # npx -y pinback
pinback init --bin pinback                                       # global install
pinback init --bin "node /abs/path/to/pinback/dist/src/cli.js"   # local checkout
```

Running `init` again with a new `--bin` updates the hooks and slash commands in place. Any command file in `.claude/commands/` that wasn't created by `pinback` is left alone.

## Commands

| Command | What it does |
| --- | --- |
| `pinback init [--bin <cmd>]` | Initialize `.pinback/decisions.md`, slash commands, and `.claude/settings.json` hooks. |
| `pinback pin "<text>" [--tag <tag>] [--supersedes <ID>]` | Pin a decision verbatim. |
| `pinback unpin <ID>` | Mark a pin inactive (kept in history, no longer re-injected). |
| `pinback supersede <OLD_ID> "<text>" [--tag <tag>]` | Replace an older pin with a new one in one step. |
| `pinback list [--all] [--json]` | Show active (or all) pins and character budget usage. |
| `pinback receipt [--latest] [--json] [--no-color]` | Print the latest compaction drop receipt. |
| `pinback audit <transcript.jsonl> [--json]` | Read-only scan of a session transcript for unpinned rules. |
| `pinback doctor [--json]` | Verify store, hooks, slash commands, budget, and latest receipt. |
| `pinback uninstall [--purge]` | Remove hooks and generated slash commands. |

## Uninstall

```bash
pinback uninstall          # removes hooks and generated slash commands; keeps .pinback/
pinback uninstall --purge  # also removes .pinback/ (decisions, receipts, state)
```

Other hooks in `.claude/settings.json` and any `settings.json.pinback-backup-*` files are left untouched.

## Notes

- Uses only Node built-ins (`node:fs`, `node:path`, `node:os`). `"dependencies": {}` in `package.json`.
- Makes no network requests and collects no telemetry. Everything lives in `.pinback/` inside your repo.

## License

MIT, Gabriel Sanchez ([VW602](https://github.com/VW602)).

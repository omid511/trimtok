# trimtok

Cut coding-agent token usage and API/subscription cost by **30–60%** using two lightweight, zero-dependency CLI tools (`hedit` + `ctx`) paired with native hooks and rules for **Claude Code**, **Codex CLI**, **Antigravity (AGY)**, **Pi**, and **Oh My Pi (OMP)**.

## Why CLI tooling + native hooks?

In long coding sessions, most wasted tokens come from four structural leaks:
1. **Full-file overwrites & large block echoes** — burning high-cost output tokens re-emitting unchanged lines.
2. **Unbounded reads of large logs, journals, and docs** — dumping 30–50 KB into context and re-reading it on every subsequent turn.
3. **Redundant unchanged re-reads** — pulling the exact same file slices into history multiple times.
4. **Extra tool-schema overhead** — lightweight CLI binaries (`hedit`, `ctx`) require no background daemon or per-turn tool-schema declarations, keeping Turn-1 context slim and working uniformly across every coding harness.

## Measured A/B Results

Live A/B benchmarks on `gemini-4-neon` (uninstructed agent with `trimtok` vs native file tools only):

| Task | Output Tokens | Peak Context | Total Tokens | Wall Time |
| :--- | :---: | :---: | :---: | :---: |
| **Large single-file refactor** *(77L replace + 104L delete)* | **-49.9%** *(edit turn: -75.4%)* | -27.2% | **-28.6%** | **-25%** |
| **Multi-file repo explore + bug fix + 120L refactor** | **-36.1%** *(edit turn: -68.4%)* | -10.5% | - | **-9.8%** |
| **3 scattered lookups in 980-line (47 KB) journal** | +13.6% | **-56.8%** | **-61.5%** | **-1 turn** |

## Quick Start (Single Command)

Requires **Node.js ≥ 22.5** (uses built-in `node:sqlite` FTS5 — zero native addons, zero runtime npm dependencies) or **Bun ≥ 1.1**.

### Interactive install (humans)
```bash
npx trimtok install
```
Auto-detects installed harnesses on your machine and opens an interactive checklist (`↑/↓`, `space`, `a`, `enter`) so you choose exactly which harnesses to optimize.

### Non-interactive install (agents / scripts / dotfiles)
```bash
# Auto-detect and install on all detected harnesses
npx trimtok install --all --yes

# Or pick specific harnesses explicitly
npx trimtok install --targets claude,codex,agy,pi,omp --yes

# Include recommended Oh My Pi config optimizations (with --dry-run preview available)
npx trimtok install --targets omp --tune --yes
```

Or install globally so `trimtok`, `hedit`, and `ctx` are always on your `PATH`:
```bash
npm i -g trimtok
trimtok install
```

### Status & Clean Uninstall
```bash
trimtok status           # Health check (CLIs, SQLite FTS5, per-harness status, RTK check)
trimtok status --json    # Machine-readable status for agents/CI
trimtok uninstall        # Cleanly removes managed hooks, plugins, and rule blocks
```

## What Gets Installed Per Harness

| Harness | Rules | Native Hooks / Extensions | Notes |
| :--- | :--- | :--- | :--- |
| **Claude Code** (`claude`) | Managed block in `~/.claude/CLAUDE.md` | `PreToolUse` (`Write` & `Read` guard) in `~/.claude/settings.json` | Preserves all existing hooks (e.g. RTK) & rules |
| **Codex CLI** (`codex`) | Managed block in `~/.codex/AGENTS.md` | `PreToolUse` guard in `~/.codex/hooks.json` *(when hooks enabled)* | Non-destructive merge with `.bak` backup |
| **Antigravity** (`agy`) | Native plugin `plugins/trimtok/rules/AGENTS.md` | `PreToolUse` guard + `PostToolUse` compaction-aware read deduplicator | Auto-detects `~/.gemini/config` & T3 Code AGY profiles |
| **Pi** (`pi`) | Managed block in `~/.pi/agent/AGENTS.md` | `~/.pi/agent/extensions/trimtok-guard.ts` (`write`/`read` guard + `session_compact`-aware read deduplicator) | Works with both `@mariozechner/pi-coding-agent` and `@earendil-works/pi-coding-agent` |
| **Oh My Pi** (`omp`) | `~/.omp/agent/rules/trimtok.md` (`ctx` + `hedit m`) | `~/.omp/agent/extensions/trimtok-guard.ts` (`write` guard) | Complements OMP's native hashline `edit` & `supersedeReads`; optional `trimtok tune` |

All edits to existing config files are atomic, idempotent, create a one-time `.trimtok.bak` backup, and revert cleanly on `trimtok uninstall`.

## Included CLI Tools

### `hedit` — Hash-anchored navigation, repo maps & atomic patching
- `hedit o <file>` — Symbol outline with `start#hh..end#hh` spans (Python, TS/JS, Go, Rust, C/Java, Markdown)
- `hedit m [dir] [max_lines]` — Compact repo-wide symbol map (zero LLM tokens)
- `hedit r <file> 1-15,120-145` — Multi-range anchored reads (`LINE#HH|text`) in one command
- `hedit g [-i] [-C N] <regex> <path>` — Anchored regex search (`file:LINE#HH|text`)
- `hedit e <file> <<'EOF'` — Atomic multi-hunk patcher (`@start#hh..end#hh` replace, `!` delete, `+` insert after, `^` insert before) with stale-hash rejection and CRLF preservation

### `ctx` — SQLite FTS5 BM25 search & command-output spill
- `ctx ask <file> "<terms>" [-n 5]` — Auto-index (mtime/size cached in XDG private cache) + BM25 search in 1 call
- `ctx run [--cap 50] -- <cmd...>` — Prints head+tail for noisy commands and spills full output to FTS5 for `ctx q`
- `ctx idx <file>` / `ctx q "<terms>" [--src <id>]` / `ctx ls` / `ctx prune`

Compatible out of the box with [RTK](https://github.com/rtk-ai/rtk) (`rtk rewrite` passes `hedit` and `ctx` through untouched).

## License

MIT

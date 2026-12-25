# Changelog

All notable changes to **Helix for Antigravity** are documented in this file.

## [2.4.0] - 2026-12-25

### Added
- **Sliding-Window `read_file` Overlap & Subrange Trimming** (`bin/pre_tool_use.c`, `plugin/hooks/pre-tool-use.mjs`): Automatically trims already-read prefix/suffix lines on overlapping sliding-window reads (`1..200` followed by `140..340` $\to$ `201..340`) with zero lines lost, and collapses contained subranges (`30..120` inside `1..200` at unchanged `mtime`) to 15-line anchors.
- **Cross-Command Byte-Exact Output Deduplication** (`bin/helix-fast-lean.mjs`): Tracks recent normalized stdout+stderr SHA-256 digests per conversation and collapses byte-identical repeat command outputs (`>=420B`) into a 1-line reference receipt with full `helix raw` archive access.
- **`cat <code_file>` AST Skeleton Projection** (`src/helix-lean-switch.mjs`): Shell `cat` dumps on large source or Markdown files emit structural AST/TOC skeletons instead of blind head/tail line slices while retaining 100% raw bytes in encrypted local storage.
- **Expanded Command Flag Tightening** (`src/helix-command-tightener.mjs`, `bin/pre_tool_use.c`): Added deterministic flag tightening for `pytest` (`-q --tb=short`), `cargo test|check|build|clippy` (`--color never`), and `npm install|ci` (`--no-fund --no-audit --no-progress`), plus richer Node/JS `AssertionError` diff context in `[test]` receipts.
- **Semantic 1-Line Transcript Anchors & 64 KB Mid-Session Window** (`src/helix2-transcript-shaper.mjs`): Historical folded steps retain a 1-line semantic digest (`<summary> [helix:raw]`) to prevent historical step amnesia while compacting transcripts above 64 KB.

### Improved
- **Zero Duplicate AST & Delta-Gated Git Pre-Analysis** (`src/helix2-context-sharpener.mjs`, `src/helix2-speculative-pre-analyzer.mjs`): Skips redundant pre-analyzer target extraction when Universal AST v3 already resolved the symbol, delta-gates unchanged working-tree git diffs across consecutive turns (`[unchanged]`), isolates `.syntax_error` checks per conversation, and suppresses prompt-echo memory fragments.
- **Prefix & MCP Schema Diet** (`plugin/mcp/*`, `plugin/rules/AGENTS.md`, `scripts/install-antigravity.mjs`): Compacted MCP schema descriptions and `AGENTS.md` (`<650B`), and made `plugin/hooks.json` / `plugin/mcp_config.json` 100% portable templates materialized with `os.homedir()` at install time.

## [2.3.0] - 2026-12-20

### Added
- **Universal AST v3 Integration** (`src/helix2-ast-inliner.mjs`, `src/helix2-skeleton-index.mjs`, `src/helix2-ast-indexer.mjs`): Ported Repo-IDF + Co-Locus blind natural-language symbol resolution, Structural Class Skeletons (`>55` lines), 1-Hop Callers, Ranked Candidate Tests, and full C/C++, Objective-C/C++ (`.m`/`.mm`), Metal (`.metal`), and Swift support.
- **One-Shot Remaining-File AST Skeletons & `SKILL.md` Section Maps** (`plugin/hooks/post-tool-use.mjs`, `plugin/hooks/pre-invocation.mjs`): Partial `read_file` calls queue a one-shot outline of unread symbols or Markdown `##`/`###` TOC spans so models jump directly to `Lstart-Lend` without multi-turn pagination; added `~/.gemini/config/skills/` indexing in `Helix2LazyManager`.
- **Byte-Density `read_file` Ceiling**: Dynamically clamps dense files to a `9.2 KB` per-call byte budget in `<0.05ms` across both C and JS `PreToolUse` hooks.
- **27-Filter RTK `ultra-compact` + JSON/JSONL Schema Distiller** (`src/helix-lean-switch.mjs`): Expanded `rtk pipe --ultra-compact --filter` routing to all 27 filters, added `git status` $\to$ `git status -sb`, fixed multi-line `\` shell continuation parsing, and added 95–98% lossless-backed JSON/JSONL schema + sample distillation.
- **Web Search Loop Breaker, Compact Subagent Returns & Mid-Session Transcript Compaction**: Added `search_web` whitespace normalization and `>=85%` overlap dedup alerts, `<=220`-word factual return contracts on `browser`/`research` `invoke_subagent` calls (with `verbatim` exemption), `swarm` `add` board hygiene, and mid-session `PostToolUse` transcript shaping.

## [2.2.0] - 2026-12-04

### Added
- **Native C `PreToolUse` Binary** (`bin/pre_tool_use.c`): Sub-millisecond native C hook (~14.9x faster than Node cold spawn) with automatic Node fallback.
- **Live Rust RTK Integration, `mtime`-Cached AST Skeletons (`helix skeleton`), Shell Flag Tightener, Multi-Language Syntax Pre-Flight, JIT Plugin Diet & Reboot Daemon Auto-Heal**.

## [2.1.0] - 2026-12-04

### Added
- **Gemini 4 Smart Subagent Routing, `--b64` Quoting-Safe Lean Switch Runner, `mtime` Duplicate-Read Invalidation, Honest SQLite Token & Tool Savings Ledgers (`helix stats`, `helix doctor`), and `/telemetry` Daemon Endpoint**.

## [2.0.0] - 2026-11-16

### Added
- **Initial Antigravity Desktop & CLI Release**: SWE-bench NEW50 empirical qualification (20/50 verified solves vs 11/50 Vanilla, 98.40% total processed token reduction, 90.39% billable uncached token savings).

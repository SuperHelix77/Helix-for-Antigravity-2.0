<p align="center">
  <img src="docs/assets/helix-engine-banner.svg" alt="Helix for Antigravity — less replay, exact evidence, more useful work" width="100%">
</p>

# Helix for Antigravity - 2.4

**Zero-LLM Native C & Rust Acceleration, Universal AST v3 Inlining, Sliding-Window Context Hygiene, and 98.4% Token Reduction for Google Antigravity.**

<p align="center">
  <a href="https://buymeacoffee.com/superhelix7">
    <img src="https://img.shields.io/badge/BUY%20ME%20A%20COFFEE-SUPPORT%20HELIX-F5C542?style=for-the-badge&logo=buymeacoffee&logoColor=172027&labelColor=172027" alt="Buy me a coffee — support HELIX">
  </a>
  <img src="https://img.shields.io/badge/Version-2.4.0-10B981?style=for-the-badge" alt="Version 2.4.0">
  <img src="https://img.shields.io/badge/Token%20Savings-98.40%25-blue?style=for-the-badge" alt="Token Savings 98.4%">
  <img src="https://img.shields.io/badge/Antigravity%20App-Native%20Desktop%20%2B%20CLI-purple?style=for-the-badge" alt="Antigravity App Native">
</p>

[Install](docs/INSTALL.md) · [Changelog](CHANGELOG.md) · [Architecture](docs/ARCHITECTURE.md) · [Benchmarks](docs/BENCHMARKS.md) · [Specification](docs/HELIX-2.0-SPECIFICATION.md) · [50-Task Ledger](benchmarks/helix2.0-empirical-results.json)

---

## What is Helix for Antigravity?

**Helix for Antigravity (v2.4.0)** is a zero-LLM deterministic context, AST, and local-evidence engine built specifically for **Google Antigravity**—powering both the **Desktop App & IDE** (`/Applications/Antigravity.app`) and the **Antigravity CLI** (`agy`) across Gemini 3.8, Gemini 4, and multi-agent orchestrator workflows.

Standard coding agents waste 80–95% of their context windows on full-file pagination, overlapping reads, verbose CLI/JSON dumps, sprawling stack traces, and quadratic ($O(N^2)$) transcript replay.

Helix v2.4 eliminates this waste locally in `<5ms` with **0 background LLM workers** and **100% lossless archive recovery**:

1. **Sub-Millisecond Native C `PreToolUse` Hook (`bin/pre_tool_use.c`)**:
   - Compiled `-O3` native binary (~4ms full fork/exec vs ~61ms Node cold start, automatic Node fallback when `cc` is absent).
   - **Byte-Density & Sliding-Window Overlap Guard**: Clamps dense single-line-heavy files to a `9.2 KB` window budget, collapses unchanged duplicate/contained subrange reads to 15-line anchors, and automatically trims overlapping prefix/suffix lines (`1..200` followed by `140..340` $\to$ `201..340`) with zero lines lost.
   - **Deterministic Shell Flag Tightening & `--b64` Transport**: Rewrites `grep -rn` $\to$ bounded `rg`, `git diff` $\to$ `--no-color -U2`, `git log` $\to$ `-n 25 --oneline`, `git status` $\to$ `-sb`, `pytest` $\to$ `-q --tb=short`, `cargo test/check/build/clippy` $\to$ `--color never`, and `npm install/ci` $\to$ `--no-fund --no-audit --no-progress`.
   - **Web, Subagent & Swarm Input Shapers**: Normalizes `search_web` queries with `>=85%` overlap loop detection, routes `browser`/`research` subagents to `flash` with dense `<=220`-word factual return contracts (exempting `verbatim` requests), and attaches board-hygiene contracts on `swarm` `add`.
2. **Universal AST v3 Inlining & Remaining-File Skeletons (`src/helix2-ast-inliner.mjs`, `src/helix2-skeleton-index.mjs`)**:
   - Supports **Python, JavaScript, TypeScript/TSX, Go, Rust, C/C++, Objective-C/C++ (`.m`/`.mm`), Metal shaders (`.metal`), Swift, Java, Kotlin, and Markdown/SKILL.md**.
   - **Repo-IDF & Co-Locus Blind Resolution**: Extracts high-specificity `Class.method` targets from natural-language prompts even without file paths or backticks, enriched with **Structural Class Skeletons** (`>55` lines), **1-Hop Callers**, and **Ranked Candidate Tests**.
   - **One-Shot Remaining-File Skeleton & `SKILL.md` Section Map**: Partial `read_file` calls queue a one-shot outline of unread symbols (`L201..LN`) or Markdown `##`/`###` TOC spans so the model jumps directly to `Lstart-Lend` instead of paginating across 5–6 turns.
3. **27-Filter Rust RTK `ultra-compact` + JSON Distiller + Cross-Command Dedup (`src/helix-lean-switch.mjs`, `bin/helix-fast-lean.mjs`)**:
   - Integrates external Rust `rtk` (`pipe --ultra-compact --filter`, requiring `telemetry_off=true`) across 27 filters (`pytest`, `cargo-test`, `go-test`, `go-build`, `vitest`, `tsc`, `mypy`, `ruff-check`, `ruff-format`, `prettier`, `rg`, `fd`, `git-*`, `log`, and more).
   - **Deterministic JSON / JSONL Schema Distiller & `cat` AST Skeletons**: Compresses multi-KB `curl`/`gh`/API JSON payloads by 95–98% into exact counts, schema keys, and sample records, renders AST skeletons for large `cat <code_file>` calls, deduplicates byte-identical repeat command outputs within a session, and retains 100% byte-exact originals in AES-256-GCM local storage (`helix raw <handle>`).
4. **Zero-Duplicate Pre-Analysis, Mid-Session 64 KB Transcript Compaction & Honest Telemetry**:
   - Deduplicates AST targets against speculative pre-analysis, delta-gates unchanged working-tree git diffs across consecutive turns, suppresses prompt-echo memory fragments, folds historical transcript steps into semantic 1-line anchors (`<summary> [helix:raw]`) with `transcript_full.jsonl` backup, and tracks honest per-step uncached/cached/billable metrics in SQLite (`helix stats`, `helix doctor`).

---

## Quick Install & Verification

```bash
# Install native Antigravity plugin, compile C PreToolUse hook, sync MCP schemas, and configure ~/.helix
npm run install:antigravity

# Start local zero-LLM daemon and run 9-point health audit
~/.gemini/antigravity/bin/helix start
~/.gemini/antigravity/bin/helix doctor

# Inspect real token & tool-compression savings or extract an AST skeleton
~/.gemini/antigravity/bin/helix stats
~/.gemini/antigravity/bin/helix skeleton src/helix-lean-switch.mjs
```

---

## Definitive 50-Task Benchmark: SWE-bench NEW50

We evaluated **Helix for Antigravity** against **Vanilla Antigravity** across the complete frozen 50-task SWE-bench NEW50 cohort (`b0dde109`) under Gemini 3.8 Flash High (`effort: high`).

All tasks ran under **strict offline isolation**, **zero gold patch contamination**, and **audited per-task delta accounting** (completely eliminating triangular prefix-sum double-counting):

### Full 50-Task Head-to-Head Comparison

| Benchmark Dimension | Vanilla Antigravity (Dedup Delta) | Helix for Antigravity | Empirical Delta vs Vanilla | Efficiency Multiplier |
| :--- | :---: | :---: | :---: | :---: |
| **Tasks Evaluated** | **50 / 50** | **50 / 50** | 0 (Frozen Cohort) | 100% Complete |
| **Verified Solves** | **11 / 50 (22.0%)** | **20 / 50 (40.0%)** | **+9 Solves (+81.8% solve rate)** | **1.82x Capability** |
| **Billable Uncached Tokens** | 15,733,030 | **1,511,421** | **-14,221,609 tokens** | **-90.39% Billable Savings (10.4x)** |
| **Total Processed Tokens** | 386,690,012 | **6,186,560** | **-380,503,452 tokens** | **-98.40% Context Reduction (62.5x)** |
| **Cached Input Tokens** | 370,956,982 | **4,675,139** | **-366,281,843 tokens** | **-98.74% Cache Reduction** |
| **Mean Billable / Task** | 314,661 tokens | **30,228 tokens** | -284,433 tokens / task | **10.4x Leaner** |
| **Total 50-Task API Cost** | **$45.71** | **$0.88** | **-$44.83 total cost** | **-98.07% Economic Cost Savings** |

> [!IMPORTANT]
> **Forensic Accounting Reconciliation:**
> In unreset continuous-session benchmarks, raw session tokens accumulate quadratically, creating an artificial **28.33x triangular inflation** (10.95 Billion raw tokens). The figures above use exact, deduplicated per-task deltas verified from raw provider usage receipts. Even under this strict deduplication, Helix delivers **98.40% total processed token reduction** and **90.39% billable uncached savings**.

### 11 Tasks Solved by Helix That Vanilla Missed

1. `sympy__sympy-18087` (Vanilla FAIL $\to$ **Helix PASS**)
2. `sympy__sympy-13647` (Vanilla UNSOLVED $\to$ **Helix PASS**)
3. `sympy__sympy-18835` (Vanilla FAIL $\to$ **Helix PASS**)
4. `sympy__sympy-20590` (Vanilla FAIL $\to$ **Helix PASS**)
5. `sympy__sympy-17655` (Vanilla FAIL $\to$ **Helix PASS**)
6. `sympy__sympy-15011` (Vanilla FAIL $\to$ **Helix PASS**)
7. `sympy__sympy-13971` (Vanilla UNSOLVED $\to$ **Helix PASS**)
8. `django__django-15781` (Vanilla UNSOLVED $\to$ **Helix PASS**)
9. `django__django-16873` (Vanilla UNSOLVED $\to$ **Helix PASS**)
10. `django__django-13033` (Vanilla UNSOLVED $\to$ **Helix PASS**)
11. `sympy__sympy-19487` (Vanilla UNSOLVED $\to$ **Helix PASS**)

---

## Antigravity Desktop App & IDE Plugin Layout

```text
~/.gemini/config/plugins/helix/
├── plugin.json                 # Native Plugin Manifest (v2.4.0)
├── mcp_config.json             # MCP Server Binding (`helix_helix`)
├── hooks.json                  # 5 Lifecycle Hooks (SessionStart, PreInvocation, PreToolUse, PostToolUse, Stop)
├── bin/
│   ├── pre_tool_use            # Compiled Native C PreToolUse Hook (<1ms C execution, ~4ms spawn)
│   ├── helix-fast-lean.mjs     # Bounded 4MB --b64 Runner + Output Dedup + Reassurance Guard
│   └── helix.mjs               # CLI & Local Service Entry (`stats`, `doctor`, `skeleton`, `raw`, `mcp`)
├── hooks/
│   ├── session-start.mjs       # SQLite Ledger Init, Daemon Auto-Heal & Cold Transcript Shaper
│   ├── pre-invocation.mjs      # Turn-0 AST/Diff/Memory Sharpener + One-Shot Delta Drain (0-token mid-turn)
│   ├── pre-tool-use.mjs        # Portable Node Fallback with 100% Native C Parity
│   ├── post-tool-use.mjs       # Syntax Pre-Flight, Remaining-File Skeletons & 64KB Mid-Session Compaction
│   └── stop-monitor.mjs        # Honest Token Audit Ledger & Chunk-Synced Transcript Compaction
├── rules/
│   └── AGENTS.md               # Ultra-Dense (<650B) Chain-of-Draft & Surgical Read Directives
└── skills/
    └── helixcontext/
        └── SKILL.md            # On-Demand Skill & Runbook
```

---

## Verification & Privacy Suite

```bash
# Static syntax, manifest, symlink, and git whitespace check (149+ modules)
npm run check

# Full 66-file / 350-test automated regression suite
npm test

# Mechanical release privacy scan (verifies zero personal paths, keys, tokens, or private DBs)
npm run privacy
```

1. **Zero Gold Contamination**: Grader directories (`grader-*`) and gold test patches are strictly quarantined from solver workspaces.
2. **Deterministic Deduplication**: Every metric is calculated from native provider receipts without cumulative sum reuse.
3. **Local Sovereignty**: All memory, encrypted archives, and receipts remain 100% on owner-private local storage (`~/.helix/`). Zero background LLMs, zero telemetry, zero data exports.

---

## License

MIT © SuperHelix77

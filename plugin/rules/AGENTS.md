# HELIX Rules

- **Thinking**: Telegraphic `state -> delta -> action`; never re-recite tool outputs or file lines in thoughts.
- **Surgical Reads**: Jump directly to `Lstart-Lend` from `[HELIX Remaining AST Skeleton]`, `[HELIX Section Map]`, or `[File Skeleton]`; never paginate.
- **Batch & Dedup**: Parallelize independent calls; avoid overlapping queries, board-polling loops, or reassurance re-runs after exit 0.
- **AST & Recovery**: Edit directly from `[HELIX UNIVERSAL 100% AST TARGET]`; inspect raw output via `helix raw <handle>` only when needed.
- **Sandbox**: Run commands via `run_command` (never MCP); omit internal handles/hashes from user prose.

import fs from 'node:fs';

const DEFAULT_RG_PATH = '/opt/homebrew/bin/rg';

function hasUnsafeShellSyntax(cmd) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && !inSingle) { escaped = true; continue; }
    if (ch === "'" && !inDouble) { inSingle = !inSingle; continue; }
    if (ch === '"' && !inSingle) { inDouble = !inDouble; continue; }
    if (!inSingle && !inDouble) {
      if (ch === '|' || ch === '&' || ch === ';' || ch === '\n' || ch === '>' || ch === '<' || ch === '`') {
        return true;
      }
      if (ch === '$' && cmd[i + 1] === '(') return true;
    }
  }
  return false;
}

/**
 * Deterministic zero-LLM shell flag tightener.
 * Bounds noisy commands before execution so multi-MB floods never happen.
 */
export function tightenCommandFlags(cmd, { rgPath = DEFAULT_RG_PATH, hasRg = fs.existsSync(rgPath) } = {}) {
  if (!cmd || typeof cmd !== 'string') return cmd;
  const trimmed = cmd.trim();
  if (!trimmed || hasUnsafeShellSyntax(trimmed)) return cmd;

  // Rule A: grep -rn / -r / -R <pattern> <path> -> bounded ripgrep
  if (hasRg) {
    const grepMatch = trimmed.match(/^grep\s+-(?:rn|nr|r|R)\s+("[^"\n]+"|'[^'\n]+'|[A-Za-z0-9_./:-]+)\s+([A-Za-z0-9_./-]+)$/);
    if (grepMatch) {
      return `${rgPath} -n --no-heading --color=never --max-columns=200 --max-columns-preview ${grepMatch[1]} ${grepMatch[2]}`;
    }
  }

  // Rule B: unbounded simple `git diff` -> `--no-color -U2`
  if (/^git\s+diff(?:\s+(?:HEAD(?:~\d+|\^+)?|--staged|--cached|[A-Za-z0-9_./-]+))?$/.test(trimmed)) {
    return `${trimmed} --no-color -U2`;
  }

  // Rule C: bare `git log` -> `--no-color -n 25 --oneline --decorate`
  if (/^git\s+log$/.test(trimmed)) {
    return 'git log --no-color -n 25 --oneline --decorate';
  }

  // Rule D: bare `git status` -> `git status -sb`
  if (/^git\s+status$/.test(trimmed)) {
    return 'git status -sb';
  }

  // Rule E: simple `pytest [paths]` without verbosity/tb flags -> `pytest -q --tb=short [paths]`
  if (/^pytest(?:\s+[A-Za-z0-9_./:][A-Za-z0-9_./:-]*)*$/.test(trimmed)) {
    const rest = trimmed.slice(6).trim();
    return rest ? `pytest -q --tb=short ${rest}` : 'pytest -q --tb=short';
  }

  // Rule F: simple `cargo (test|check|build|clippy)` without `--color` -> append `--color never`
  if (/^cargo\s+(?:test|check|build|clippy)(?:\s+[A-Za-z0-9_./=-]+)*$/.test(trimmed) && !trimmed.includes('--color') && !trimmed.includes(' -- ')) {
    return `${trimmed} --color never`;
  }

  // Rule G: simple `npm (install|ci)` without flags -> append `--no-fund --no-audit --no-progress`
  if (/^npm\s+(?:install|ci)(?:\s+[A-Za-z0-9_@./][A-Za-z0-9_@./=-]*)*$/.test(trimmed) && !trimmed.includes('--no-fund') && !trimmed.includes('--json')) {
    return `${trimmed} --no-fund --no-audit --no-progress`;
  }

  return cmd;
}

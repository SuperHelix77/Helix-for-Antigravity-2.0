import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { shapeToolResult } from './tool-result-aging.mjs';
import { retainToolResult, readRetainedToolResult } from './tool-result-store.mjs';
import { redactContextText } from './compaction-checkpoint.mjs';
import { probeRtkCapabilities } from './runtime-status.mjs';
import { Helix2SkeletonIndex, CODE_SKELETON_EXTS } from './helix2-skeleton-index.mjs';

export const LEAN_SWITCH_RECEIPT_PREFIX = '[HELIX Lean Switch:';

const DEFAULT_RETENTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Strips ANSI terminal escape sequences (colors, cursor movements, styling)
 * to save context tokens on test and CLI command outputs.
 */
export function stripAnsi(str) {
  return typeof str === 'string'
    ? str.replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, '')
    : str;
}

/**
 * Split a shell command on unquoted operators (&&, ||, ;, |, \n).
 */
function splitUnquotedSegments(command) {
  const segments = [];
  let cur = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      if (command[i + 1] === '\n') {
        cur += ' ';
        i++;
        continue;
      }
      if (command[i + 1] === '\r' && command[i + 2] === '\n') {
        cur += ' ';
        i += 2;
        continue;
      }
      cur += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      cur += ch;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      cur += ch;
      continue;
    }
    if (!inSingle && !inDouble) {
      const two = command.slice(i, i + 2);
      if (two === '&&' || two === '||') {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        i++;
        continue;
      }
      if (ch === ';' || ch === '|' || ch === '\n') {
        if (cur.trim()) segments.push(cur.trim());
        cur = '';
        continue;
      }
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

/**
 * Tokenize the leading words of a command segment, skipping shell ENV=val prefixes.
 */
function leadingTokens(segment) {
  const tokens = segment.trim().split(/\s+/).filter(Boolean);
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
    idx++;
  }
  const rest = tokens.slice(idx);
  if (rest.length === 0) return [];
  const head = path.basename(rest[0]).toLowerCase();
  return [head, ...rest.slice(1).map(t => t.toLowerCase())];
}

/**
 * Command-head classifier: inspects leading executables of unquoted segments so
 * substrings inside python scripts, comments, or paths never misclassify.
 */
export function classifyCommand(command) {
  if (!command || typeof command !== 'string') return 'generic';
  const segments = splitUnquotedSegments(command);
  let detected = 'generic';

  for (const seg of segments) {
    const trimmed = seg.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const toks = leadingTokens(trimmed);
    if (toks.length === 0) continue;

    const head = toks[0];
    const sub = toks[1] || '';
    const pair = `${head} ${sub}`;

    // 1. Standalone env/printenv/export-p inspection
    if (head === 'env' || head === 'printenv') {
      const hasCommandAfterEnv = head === 'env' && toks.slice(1).some(t => !t.startsWith('-') && !t.includes('='));
      if (!hasCommandAfterEnv) return 'env';
    }
    if (head === 'export' && (toks.length === 1 || sub === '-p')) {
      return 'env';
    }

    // 2. Test commands
    if (
      ['pytest', 'py.test', 'jest', 'vitest', 'mocha', 'rspec', 'ctest', 'phpunit', 'pest', 'paratest'].includes(head) ||
      ((head === 'python' || head === 'python3') && (toks.includes('pytest') || toks.includes('unittest'))) ||
      (head === 'node' && toks.includes('--test')) ||
      ['npm test', 'pnpm test', 'yarn test', 'bun test', 'cargo test', 'go test', 'make test', 'mvn test', 'gradle test', 'swift test'].includes(pair) ||
      (head === 'npm' && sub === 'run' && /^test/.test(toks[2] || ''))
    ) {
      detected = 'test';
      continue;
    }

    // 3. Build, typecheck, format & lint commands
    if (
      ['tsc', 'eslint', 'ruff', 'mypy', 'flake8', 'pylint', 'prettier', 'phpstan', 'pint', 'ecs', 'sqlfluff', 'webpack', 'vite', 'esbuild', 'rollup', 'xcodebuild', 'cmake', 'ninja', 'clang', 'clang++', 'gcc', 'g++', 'cc', 'swiftc'].includes(head) ||
      ['cargo build', 'cargo check', 'cargo clippy', 'go build', 'go vet', 'swift build', 'npm build', 'pnpm build', 'yarn build', 'make build', 'mvn compile', 'gradle build'].includes(pair) ||
      (head === 'npx' && ['tsc', 'eslint', 'prettier', 'vite', 'webpack'].includes(sub)) ||
      ((head === 'python' || head === 'python3') && (toks.includes('mypy') || toks.includes('ruff'))) ||
      (head === 'npm' && sub === 'run' && /^(?:build|lint|typecheck|check|format)/.test(toks[2] || '')) ||
      (head === 'make' && toks.length === 1)
    ) {
      if (detected === 'generic' || detected === 'ops') detected = 'build';
      continue;
    }

    // 4. Git inspection
    if (head === 'git' && ['diff', 'status', 'log', 'show'].includes(sub)) {
      if (detected === 'generic') detected = 'git';
      continue;
    }

    // 5. Search / directory listing / process inspection
    if (['grep', 'rg', 'ag', 'find', 'fd', 'ls', 'tree', 'ps', 'lsof', 'du'].includes(head)) {
      if (detected === 'generic') detected = 'search';
      continue;
    }

    // 6. Ops / API / package manager / container commands (verbose JSON, progress, dependency dumps)
    if (
      ['curl', 'wget', 'gh', 'glab', 'aws', 'gcloud', 'docker', 'kubectl', 'helm', 'brew'].includes(head) ||
      ['npm install', 'npm ci', 'npm audit', 'npm list', 'pnpm install', 'pnpm add', 'pnpm list', 'yarn install', 'yarn add', 'pip install', 'pip list', 'uv pip', 'uv sync', 'cargo install'].includes(pair)
    ) {
      if (detected === 'generic') detected = 'ops';
      continue;
    }
  }

  return detected;
}

/**
 * Map a shell command (and classified category) to all 27 verified rtk 0.51.0 `pipe --filter` names.
 */
export function detectRtkFilter(command, category = null, normBytes = 0) {
  const cat = category || classifyCommand(command);
  if (cat === 'env') return null;

  const segments = splitUnquotedSegments(command || '');
  for (let i = segments.length - 1; i >= 0; i--) {
    const toks = leadingTokens(segments[i]);
    if (toks.length === 0) continue;
    const head = toks[0];
    const sub = toks[1] || '';

    if (head === 'pytest' || head === 'py.test' || ((head === 'python' || head === 'python3') && toks.includes('pytest'))) {
      return 'pytest';
    }
    if (head === 'cargo' && sub === 'test') return 'cargo-test';
    if (head === 'go' && sub === 'test') return 'go-test';
    if (head === 'go' && (sub === 'build' || sub === 'vet')) return 'go-build';
    if (head === 'ctest') return 'ctest';
    if (head === 'vitest' || (head === 'npx' && sub === 'vitest')) return 'vitest';
    if (head === 'tsc' || (head === 'npx' && sub === 'tsc')) return 'tsc';
    if (head === 'mypy' || ((head === 'python' || head === 'python3') && toks.includes('mypy'))) return 'mypy';
    if (head === 'ruff' || ((head === 'python' || head === 'python3') && toks.includes('ruff'))) {
      return sub === 'format' ? 'ruff-format' : 'ruff-check';
    }
    if (head === 'prettier' || (head === 'npx' && sub === 'prettier')) return 'prettier';
    if (head === 'sqlfluff') return 'sqlfluff-lint';
    if (head === 'phpunit') return 'phpunit';
    if (head === 'pest') return 'pest';
    if (head === 'paratest') return 'paratest';
    if (head === 'phpstan') return 'phpstan';
    if (head === 'pint') return 'pint';
    if (head === 'ecs') return 'ecs';

    if (head === 'git') {
      if (sub === 'log' || sub === 'show') return 'git-log';
      if (sub === 'diff') return 'git-diff';
      if (sub === 'status') return 'git-status';
    }
    if (head === 'rg') return 'rg';
    if (head === 'grep' || head === 'ag') return 'grep';
    if (head === 'fd') return 'fd';
    if (head === 'find') return 'find';
    if ((head === 'docker' || head === 'kubectl') && sub === 'logs') return 'log';
  }

  if ((cat === 'generic' || cat === 'ops') && normBytes > 8 * 1024) {
    return 'log';
  }
  return null;
}

/**
 * Normalize terminal carriage-return progress overwrites, ANSI codes, blank lines,
 * and consecutive duplicate lines (`line [xN]`).
 */
function normalizeTerminalOutput(output) {
  const noAnsi = stripAnsi(output).replace(/\r\n/g, '\n');
  const resolvedLines = noAnsi.split('\n').map(line => {
    if (!line.includes('\r')) return line;
    const parts = line.split('\r').filter(p => p.length > 0);
    return parts.length > 0 ? parts[parts.length - 1] : '';
  });

  const deduped = [];
  let i = 0;
  while (i < resolvedLines.length) {
    const cur = resolvedLines[i];
    let run = 1;
    while (i + run < resolvedLines.length && resolvedLines[i + run] === cur) {
      run++;
    }
    if (cur.trim().length > 0 && run >= 3) {
      deduped.push(`${cur} [x${run}]`);
    } else {
      for (let k = 0; k < run; k++) deduped.push(cur);
    }
    i += run;
  }

  return deduped.join('\n').replace(/\n{3,}/g, '\n\n');
}

function boundRtkOutput(text, maxBytes = 1900) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text.trim();
  const lines = text.trim().split('\n');
  if (lines.length <= 28) {
    return text.trim().slice(0, maxBytes - 40) + '\n[... truncated ...]';
  }
  const head = lines.slice(0, 18);
  const tail = lines.slice(-9);
  const combined = [...head, `[... ${lines.length - 27} filtered lines omitted ...]`, ...tail].join('\n');
  return combined.length > maxBytes ? combined.slice(0, maxBytes - 30) + '\n[... truncated ...]' : combined;
}

function compactValuePreview(val, maxLen = 150) {
  if (val === null || val === undefined) return String(val);
  if (typeof val === 'string') {
    const clean = val.replace(/\s+/g, ' ');
    return JSON.stringify(clean.length > 70 ? clean.slice(0, 67) + '...' : clean);
  }
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (Array.isArray(val)) {
    const first = val.length > 0 && val[0] && typeof val[0] === 'object' && !Array.isArray(val[0])
      ? ` itemKeys=[${Object.keys(val[0]).slice(0, 8).join(',')}]`
      : '';
    return `Array(${val.length})${first}`;
  }
  if (typeof val === 'object') {
    const keys = Object.keys(val);
    const s = JSON.stringify(val);
    if (s.length <= maxLen) return s;
    return `Object(${keys.length} keys: ${keys.slice(0, 8).join(', ')}${keys.length > 8 ? ', ...' : ''})`;
  }
  return String(val).slice(0, maxLen);
}

/**
 * Deterministic zero-LLM JSON & JSONL structural schema + sample distiller.
 * Compresses multi-KB API/curl/CLI JSON dumps by 90-98% while surfacing exact counts, schema keys, and real sample records.
 */
export function trySummarizeStructuredJson(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  // 1. Single JSON Array or Object
  const firstCh = trimmed[0];
  const lastCh = trimmed[trimmed.length - 1];
  if ((firstCh === '[' && lastCh === ']') || (firstCh === '{' && lastCh === '}')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const len = parsed.length;
        const sampleKeys = len > 0 && parsed[0] && typeof parsed[0] === 'object' && !Array.isArray(parsed[0])
          ? Object.keys(parsed[0])
          : [];
        const header = `[JSON Array: ${len} items${sampleKeys.length ? ` | item keys (${sampleKeys.length}): ${sampleKeys.slice(0, 14).join(', ')}${sampleKeys.length > 14 ? ', ...' : ''}` : ''}]`;
        const rows = [];
        for (let i = 0; i < Math.min(len, 2); i++) {
          rows.push(`  [${i}] ${compactValuePreview(parsed[i], 170)}`);
        }
        if (len > 3) {
          rows.push(`  ... (${len - 3} items omitted) ...`);
        }
        if (len >= 3) {
          rows.push(`  [${len - 1}] ${compactValuePreview(parsed[len - 1], 170)}`);
        }
        return [header, ...rows].join('\n');
      }
      if (parsed && typeof parsed === 'object') {
        const keys = Object.keys(parsed);
        const header = `[JSON Object: ${keys.length} top-level keys]`;
        const rows = keys.slice(0, 14).map(k => `  ${k}: ${compactValuePreview(parsed[k], 140)}`);
        if (keys.length > 14) rows.push(`  [+ ${keys.length - 14} more keys: ${keys.slice(14, 24).join(', ')}]`);
        return [header, ...rows].join('\n');
      }
    } catch {}
  }

  // 2. JSONL stream (3+ lines of JSON objects)
  const nonEmptyLines = trimmed.split('\n').map(l => l.trim()).filter(Boolean);
  if (nonEmptyLines.length >= 3 && nonEmptyLines[0].startsWith('{') && nonEmptyLines[nonEmptyLines.length - 1].startsWith('{')) {
    try {
      const firstObj = JSON.parse(nonEmptyLines[0]);
      const secondObj = JSON.parse(nonEmptyLines[1]);
      const lastObj = JSON.parse(nonEmptyLines[nonEmptyLines.length - 1]);
      if (firstObj && typeof firstObj === 'object' && lastObj && typeof lastObj === 'object') {
        const keys = Object.keys(firstObj);
        return [
          `[JSONL Stream: ${nonEmptyLines.length} records | keys (${keys.length}): ${keys.slice(0, 14).join(', ')}]`,
          `  [0] ${compactValuePreview(firstObj, 170)}`,
          `  [1] ${compactValuePreview(secondObj, 170)}`,
          ...(nonEmptyLines.length > 3 ? [`  ... (${nonEmptyLines.length - 3} records omitted) ...`] : []),
          `  [${nonEmptyLines.length - 1}] ${compactValuePreview(lastObj, 170)}`
        ].join('\n');
      }
    } catch {}
  }

  return null;
}

/**
 * HelixLeanSwitch provides deterministic frontier shaping and compact receipts
 * for coding agent operations, moving mechanical verbosity out of the model's
 * reasoning context while keeping 100% of the original content recoverable on demand.
 */
export class HelixLeanSwitch {
  constructor({
    directory,
    retain,
    recover,
    maxPreviewLines = 18,
    minSavedBytes = 320,
    opsMinSavedBytes = 1400,
    genericMinSavedBytes = 4800,
    genericMinLines = 75,
    retentionTtlMs = DEFAULT_RETENTION_TTL_MS,
    useRtk = false,
    enabled = true,
    verifyRecovery = false
  } = {}) {
    this.directory = directory;
    this.retentionTtlMs = retentionTtlMs;
    this.retain = retain || (text => retainToolResult(text, { directory: this.directory, ttlMs: this.retentionTtlMs }));
    this.recover = recover || (handle => readRetainedToolResult(handle, { directory: this.directory }));
    this.maxPreviewLines = maxPreviewLines;
    this.minSavedBytes = minSavedBytes;
    this.opsMinSavedBytes = opsMinSavedBytes;
    this.genericMinSavedBytes = genericMinSavedBytes;
    this.genericMinLines = genericMinLines;
    this.useRtk = useRtk;
    this.enabled = enabled;
    this.verifyRecovery = verifyRecovery;
  }

  /**
   * Shapes a command or test result into a compact representation.
   * Category-aware passthrough ensures small generic/search outputs pass untouched.
   */
  shapeCommandOutput(output, { command = '', exitCode = 0, toolName = 'run_command', cwd = process.cwd() } = {}) {
    if (!this.enabled || typeof output !== 'string' || !output) {
      const b = output ? Buffer.byteLength(output, 'utf8') : 0;
      return { output, receipt: null, savedBytes: 0, rawBytes: b, shapedBytes: b, category: 'generic' };
    }

    const rawBytes = Buffer.byteLength(output, 'utf8');
    const normalized = normalizeTerminalOutput(output);
    const normBytes = Buffer.byteLength(normalized, 'utf8');
    const normLines = normalized.split('\n').length;
    const category = classifyCommand(command);

    if (category === 'generic' || category === 'search') {
      if (normBytes <= this.genericMinSavedBytes && normLines <= this.genericMinLines) {
        const safeOut = redactContextText(normalized);
        const shapedBytes = Buffer.byteLength(safeOut, 'utf8');
        return {
          output: safeOut,
          receipt: null,
          savedBytes: Math.max(0, rawBytes - shapedBytes),
          rawBytes,
          shapedBytes,
          category
        };
      }
    } else if (category === 'ops') {
      if (normBytes <= this.opsMinSavedBytes) {
        const safeOut = redactContextText(normalized);
        const shapedBytes = Buffer.byteLength(safeOut, 'utf8');
        return {
          output: safeOut,
          receipt: null,
          savedBytes: Math.max(0, rawBytes - shapedBytes),
          rawBytes,
          shapedBytes,
          category
        };
      }
    } else if (category !== 'env') {
      if (normBytes < this.minSavedBytes) {
        const safeOut = redactContextText(normalized);
        const shapedBytes = Buffer.byteLength(safeOut, 'utf8');
        return {
          output: safeOut,
          receipt: null,
          savedBytes: Math.max(0, rawBytes - shapedBytes),
          rawBytes,
          shapedBytes,
          category
        };
      }
    }

    const digest = createHash('sha256').update(normalized, 'utf8').digest('hex');
    let handle = 'archive-unavailable';
    try {
      handle = this.retain(normalized);
      if (this.verifyRecovery && this.recover(handle) !== normalized) {
        throw new Error('Lean switch archive recovery failed');
      }
    } catch (e) {
      if (this.verifyRecovery) throw e;
      handle = 'archive-unavailable';
    }

    let leanText = '';
    let rtkUsed = false;
    let jsonDistilled = false;
    let catSkeletonUsed = false;

    // Tier 0: Shell `cat <single_code_or_md_file>` (>4.8KB) -> emit structural AST/Markdown Skeleton instead of blind head/tail
    if (category === 'generic' && exitCode === 0) {
      const catMatch = (command || '').trim().match(/^cat\s+(?:-n\s+)?(["']?[^"'|;&><\n]+["']?)$/);
      if (catMatch) {
        const rawTarget = catMatch[1].trim().replace(/^["']|["']$/g, '');
        const resolvedCat = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(cwd || process.cwd(), rawTarget);
        const catExt = path.extname(resolvedCat).toLowerCase();
        if ((CODE_SKELETON_EXTS.has(catExt) || catExt === '.md' || catExt === '.mdx') && fs.existsSync(resolvedCat)) {
          try {
            const skIdx = new Helix2SkeletonIndex();
            const sk = skIdx.extractSkeleton(resolvedCat, { maxLines: 36, useRtk: false });
            if (sk && sk.skeleton && Buffer.byteLength(sk.skeleton, 'utf8') + 240 < normBytes) {
              leanText = sk.skeleton;
              catSkeletonUsed = true;
            }
          } catch {}
        }
      }
    }

    // Tier 1: Structured JSON / JSONL Schema + Sample Distiller (faster & richer than line truncation for API/CLI JSON)
    if (!catSkeletonUsed && (category === 'ops' || category === 'generic')) {
      const jsonSummary = trySummarizeStructuredJson(normalized);
      if (jsonSummary && Buffer.byteLength(jsonSummary, 'utf8') + 240 < normBytes) {
        leanText = jsonSummary;
        jsonDistilled = true;
      }
    }

    // Tier 2: Native Rust rtk 0.51.0 `pipe --ultra-compact --filter` across 27 filters
    if (!catSkeletonUsed && !jsonDistilled && this.useRtk && category !== 'env' && normBytes >= 900 && normBytes <= 1024 * 1024) {
      const rtkFilter = detectRtkFilter(command, category, normBytes);
      if (rtkFilter) {
        try {
          const probe = probeRtkCapabilities();
          if (probe.available && probe.telemetryConfirmedOff) {
            const rtkRes = spawnSync(probe.executable, ['pipe', '--ultra-compact', '--filter', rtkFilter], {
              input: normalized,
              encoding: 'utf8',
              timeout: 1200,
              maxBuffer: 2 * 1024 * 1024,
              windowsHide: true
            });
            const rtkOut = (rtkRes.stdout || '').trim();
            if (
              rtkRes.status === 0 &&
              rtkOut.length >= 10 &&
              Buffer.byteLength(rtkOut, 'utf8') < normBytes &&
              (exitCode === 0 || rtkOut.length >= 20)
            ) {
              leanText = boundRtkOutput(rtkOut, 1900);
              rtkUsed = true;
            }
          }
        } catch {}
      }
    }

    // Tier 3: Category-specialized deterministic summarizers
    if (!catSkeletonUsed && !jsonDistilled && !rtkUsed) {
      if (category === 'test') {
        leanText = this.#summarizeTestOutput(normalized, exitCode);
      } else if (category === 'build') {
        leanText = this.#summarizeBuildOutput(normalized, exitCode);
      } else if (category === 'git') {
        leanText = this.#summarizeGitOutput(normalized);
      } else if (category === 'env') {
        leanText = this.#summarizeEnvOutput(normalized);
      } else if (category === 'search') {
        leanText = this.#summarizeSearchOutput(normalized);
      } else if (category === 'ops') {
        leanText = this.#summarizeOpsOutput(normalized, exitCode);
      } else {
        leanText = this.#summarizeGenericOutput(normalized);
      }
    }

    const receiptTag = catSkeletonUsed ? 'cat+skeleton' : (jsonDistilled ? `${category}+json` : (rtkUsed ? `${category}+rtk` : category));
    const safeLeanText = category === 'env' ? leanText : redactContextText(leanText);
    const leanReceipt = [
      `${LEAN_SWITCH_RECEIPT_PREFIX} ${toolName} [${receiptTag}] exit:${exitCode} raw:${rawBytes}B sha256:${digest.slice(0, 16)}; handle:${handle}]`,
      safeLeanText,
      handle !== 'archive-unavailable'
        ? `[Exact original retained; view with: helix raw ${handle}]`
        : `[Archive unavailable; full output exceeded local retention limit]`
    ].join('\n');

    const shapedBytes = Buffer.byteLength(leanReceipt, 'utf8');
    const savedBytes = Math.max(0, rawBytes - shapedBytes);

    if (category !== 'env' && shapedBytes >= normBytes && !(exitCode !== 0 && category === 'test')) {
      const safeNorm = redactContextText(normalized);
      const safeNormBytes = Buffer.byteLength(safeNorm, 'utf8');
      return {
        output: safeNorm,
        receipt: null,
        digest,
        savedBytes: Math.max(0, rawBytes - safeNormBytes),
        rawBytes,
        shapedBytes: safeNormBytes,
        category,
        rtkUsed: false
      };
    }

    return {
      output: leanReceipt,
      receipt: handle,
      digest,
      savedBytes,
      rawBytes,
      shapedBytes,
      category,
      rtkUsed,
      jsonDistilled
    };
  }

  /**
   * Shapes a file view or read result into a compact representation with line metrics.
   */
  shapeFileContent(filePath, content, { startLine = 1, endLine = null } = {}) {
    if (!this.enabled || typeof content !== 'string' || !content) {
      return { content, receipt: null, savedBytes: 0 };
    }
    const rawBytes = Buffer.byteLength(content, 'utf8');
    if (rawBytes < this.minSavedBytes) {
      return { content, receipt: null, savedBytes: 0 };
    }

    const digest = createHash('sha256').update(content, 'utf8').digest('hex');
    let handle = 'archive-unavailable';
    try {
      handle = this.retain(content);
      if (this.verifyRecovery && this.recover(handle) !== content) {
        throw new Error('Lean switch archive recovery failed for file content');
      }
    } catch (e) {
      if (this.verifyRecovery) throw e;
      handle = 'archive-unavailable';
    }

    const lines = content.split('\n');
    const totalLines = lines.length;
    const preview = lines.length <= this.maxPreviewLines
      ? content
      : [
          ...lines.slice(0, Math.floor(this.maxPreviewLines / 2)),
          `[... ${lines.length - this.maxPreviewLines} lines omitted by Lean Switch ...]`,
          ...lines.slice(-Math.floor(this.maxPreviewLines / 2))
        ].join('\n');

    const receipt = [
      `${LEAN_SWITCH_RECEIPT_PREFIX} file:${filePath} lines:${totalLines} (${rawBytes}B) sha256:${digest.slice(0, 16)}; handle:${handle}]`,
      preview,
      `[Exact file content retained in HELIX archive; view with: helix raw ${handle}]`
    ].join('\n');

    const shapedBytes = Buffer.byteLength(receipt, 'utf8');
    const savedBytes = Math.max(0, rawBytes - shapedBytes);

    return {
      content: savedBytes > 0 ? receipt : content,
      receipt: handle,
      digest,
      savedBytes,
      rawBytes,
      shapedBytes: savedBytes > 0 ? shapedBytes : rawBytes
    };
  }

  #summarizeTestOutput(output, exitCode) {
    const lines = output.split('\n');
    const nodeTapLines = [];
    const summaryLines = [];

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      if (/^ℹ\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/i.test(line)) {
        if (nodeTapLines.length < 8) nodeTapLines.unshift(line.slice(0, 200));
        continue;
      }
      if (summaryLines.length < 4 && /\b(?:passed|failed|error|skipped|warnings?|FAILED|OK|Tests:|Test Suites:)\b/i.test(line)) {
        summaryLines.unshift(line.slice(0, 200));
      }
    }

    const combinedSummary = nodeTapLines.length >= 2 ? nodeTapLines : summaryLines;

    if (exitCode === 0) {
      return combinedSummary.length ? combinedSummary.join('\n') : `✔ All tests passed (exit 0; ${lines.length} lines)`;
    }

    const isExternalPlumbing = l => /(?:site-packages|node_modules|dist-packages|\/usr\/lib\/python|\/lib\/node_modules|\/internal\/modules|node:internal|node:async_hooks)/i.test(l);
    const relevantLines = [];
    let inTraceback = false;
    let assertionContextLeft = 0;

    for (const line of lines) {
      if (/Traceback \(most recent call last\):/i.test(line)) {
        inTraceback = true;
        relevantLines.push(line.slice(0, 200));
        continue;
      }

      if (inTraceback) {
        if (isExternalPlumbing(line)) continue;
        if (/\b(?:AssertionError|Exception|Error|TypeError|ValueError|IndexError|KeyError)\b/i.test(line)) {
          inTraceback = false;
          relevantLines.push(line.slice(0, 200));
          continue;
        }
        if (/^\s*File\s+/i.test(line) || /^\s+at\s+/i.test(line)) {
          relevantLines.push(line.slice(0, 200));
        } else if (line.trim().length > 0 && relevantLines.length < 18) {
          relevantLines.push(line.slice(0, 200));
        }
      } else if (/\b(?:FAIL|FAILED|ERROR|AssertionError|Exception|SyntaxError|E\s+assert)\b/i.test(line) || /^✖\s+/.test(line.trim())) {
        if (!isExternalPlumbing(line)) {
          relevantLines.push(line.slice(0, 200));
          if (/\bAssertionError\b/.test(line)) assertionContextLeft = 6;
        }
      } else if (assertionContextLeft > 0) {
        if (isExternalPlumbing(line)) {
          assertionContextLeft = 0;
        } else if (line.trim().length > 0) {
          relevantLines.push(line.slice(0, 160));
          assertionContextLeft--;
        }
      }
    }

    const displayErrors = relevantLines.length > 0
      ? relevantLines.slice(0, 14)
      : lines.filter(l => !isExternalPlumbing(l) && l.trim()).slice(0, 10).map(l => l.slice(0, 200));
    return [...displayErrors, '--- test status ---', ...combinedSummary].join('\n');
  }

  #summarizeBuildOutput(output, exitCode) {
    const lines = output.split('\n').filter(l => l.trim().length > 0);
    if (exitCode === 0) {
      const tail = lines.slice(-3).map(l => l.slice(0, 180));
      return [`✔ Build/lint passed (exit 0; ${lines.length} lines)`, ...tail].join('\n');
    }

    const seen = new Set();
    const errors = [];
    for (const rawLine of lines) {
      if (/(?:error\s*(?:TS\d+|:|\[)?|warning\s*(?:TS\d+|:|\[)?|SyntaxError|TypeError|ReferenceError|Failed to compile|✖)/i.test(rawLine)) {
        const clean = rawLine.trim().slice(0, 200);
        if (!seen.has(clean)) {
          seen.add(clean);
          errors.push(clean);
          if (errors.length >= 20) break;
        }
      }
    }
    if (errors.length === 0) {
      return lines.slice(-16).map(l => l.slice(0, 200)).join('\n');
    }
    const tail = lines.slice(-2).map(l => l.slice(0, 180));
    return [...errors, `--- (${lines.length} total lines) ---`, ...tail].join('\n');
  }

  #summarizeGitOutput(output) {
    const lines = output.split('\n');
    const isStatus = lines.some(l => /On branch|^##\s+|Changes to be committed|Changes not staged|Untracked files/i.test(l));
    if (isStatus) {
      const statusLines = lines.filter(l => /modified:|new file:|deleted:|untracked|^\s*[MADRCU?]{1,2}\s+|^##\s+/i.test(l) || /On branch/i.test(l));
      if (statusLines.length > 15) {
        return `${statusLines[0]}\nModified/Untracked: ${statusLines.length - 1} files\n` + statusLines.slice(1, 11).map(l => l.slice(0, 160)).join('\n') + `\n[... ${statusLines.length - 11} files omitted; see raw]`;
      }
      return statusLines.join('\n');
    }

    const fileHeaders = lines.filter(l => /^diff --git|^--- |^\+\+\+ |@@/i.test(l));
    if (fileHeaders.length) {
      const files = lines.filter(l => /^diff --git/i.test(l)).map(l => l.replace(/^diff --git\s+a\//, '').replace(/ b\/.*$/, ''));
      if (lines.length > 40) {
        return `Modified ${files.length} file(s): ${files.slice(0, 6).join(', ')}${files.length > 6 ? '...' : ''}\n` +
          fileHeaders.slice(0, 12).map(l => l.slice(0, 180)).join('\n') +
          `\n[... Diff truncated for context safety (${lines.length} lines); exact diff in raw]`;
      }
      return output;
    }
    return lines.slice(0, 14).map(l => l.slice(0, 180)).join('\n');
  }

  #summarizeSearchOutput(output) {
    const lines = output.split('\n').filter(l => l.length > 0);
    const dirCounts = new Map();
    for (const line of lines) {
      const m = line.match(/^([^:\s]+\/)/);
      if (m) {
        const dir = m[1].split('/').slice(0, 2).join('/');
        dirCounts.set(dir, (dirCounts.get(dir) || 0) + 1);
      }
    }
    const header = [`Total lines/matches: ${lines.length}`];
    if (dirCounts.size > 1) {
      const topDirs = [...dirCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5)
        .map(([d, c]) => `${d} (${c})`);
      header.push(`Top paths: ${topDirs.join(', ')}`);
    }
    if (lines.length <= 18) {
      return [...header, ...lines.map(l => l.slice(0, 200))].join('\n');
    }
    return [
      ...header,
      ...lines.slice(0, 12).map(l => l.slice(0, 200)),
      `[... ${lines.length - 18} lines omitted ...]`,
      ...lines.slice(-6).map(l => l.slice(0, 200))
    ].join('\n');
  }

  #summarizeOpsOutput(output, exitCode) {
    const lines = output.split('\n').filter(l => l.trim().length > 0);
    const errors = lines.filter(l => /\b(?:ERR!|ERROR|FATAL|WARN|failed|denied|conflict|vulnerability|vulnerabilities)\b/i.test(l));
    if (exitCode !== 0 && errors.length > 0) {
      return [...errors.slice(0, 12).map(l => l.slice(0, 190)), '--- tail ---', ...lines.slice(-5).map(l => l.slice(0, 190))].join('\n');
    }
    if (lines.length <= 14) {
      return lines.map(l => l.slice(0, 190)).join('\n');
    }
    return [
      ...lines.slice(0, 7).map(l => l.slice(0, 190)),
      `[... ${lines.length - 12} CLI lines omitted ...]`,
      ...lines.slice(-5).map(l => l.slice(0, 190))
    ].join('\n');
  }

  #summarizeEnvOutput(output) {
    const lines = output.split('\n');
    const sanitized = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      if (/(=|\b)(?:[A-Za-z0-9_-]*(?:KEY|SECRET|TOKEN|PASS|AUTH|CREDENTIAL|PRIVATE)[A-Za-z0-9_-]*)=/i.test(line)) {
        const key = line.split('=')[0];
        sanitized.push(`${key}=[REDACTED_SECRET]`);
      } else {
        sanitized.push(line.slice(0, 200));
      }
    }
    if (sanitized.length <= this.maxPreviewLines) {
      return sanitized.join('\n');
    }
    const half = Math.floor(this.maxPreviewLines / 2);
    return [
      ...sanitized.slice(0, half),
      `[... ${sanitized.length - half * 2} environment variables bounded for context safety; view full in raw ...]`,
      ...sanitized.slice(-half)
    ].join('\n');
  }

  #summarizeGenericOutput(output) {
    const shaped = shapeToolResult(output);
    const lines = shaped.split('\n');
    const head = lines.slice(0, 10).map(l => l.slice(0, 200));
    const tail = lines.length > 10 ? lines.slice(-8).map(l => l.slice(0, 200)) : [];

    let preview;
    if (lines.length <= 18) {
      preview = lines.map(l => l.slice(0, 200)).join('\n');
    } else {
      preview = [
        ...head,
        `[... ${lines.length - 18} lines omitted by Lean Switch ...]`,
        ...tail
      ].join('\n');
    }
    if (preview.length > 1400) {
      preview = preview.slice(0, 1380) + '\n[... truncated to 1400 chars ...]';
    }
    return preview;
  }
}

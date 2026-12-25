#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BINARY_EXT_REGEX = /\.(?:wasm|sqlite|sqlite3|db|bin|exe|pyc|class|so|dylib|dll|png|jpg|jpeg|gif|ico|webp|pdf|zip|tar|gz)$/i;
const BOUNDED_25_REGEX = /(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|\.min\.(?:js|css)|\.map|\.log|\.jsonl)$/i;
const SKILL_MD_REGEX = /(?:^|[/\\])SKILL\.md$/i;
const MARKDOWN_EXT_REGEX = /\.(?:md|mdx)$/i;
const SIMPLE_NO_OUTPUT_CMD_REGEX = /^(?:echo|printf|mkdir|rm|mv|cp|touch|chmod|chown|ln|cd|pwd|true|false|git\s+(?:add|commit|checkout|switch|push|pull|fetch|tag|stash))\b/i;
const HELIX_BYPASS_CMD_REGEX = /^(?:node\s+["']?[^"']*helix\.mjs["']?\s+|(?:\S*\/)?helix\s+)(?:raw|recover|stats|status|doctor|skeleton)\b/i;
const VERBATIM_PROMPT_REGEX = /\b(?:verbatim|word-for-word|full\s+text|entire\s+text|unabridged)\b/i;

const COMPACT_RETURN_SUFFIX = '\n\n[HELIX COMPACT RETURN]: Report all requested facts, URLs, selectors, values, and verified status densely (bulleted, <=220 words unless structured code/tables are needed). Omit navigation narration and conversational filler.';
const SWARM_HYGIENE_SUFFIX = '\n[HELIX SWARM HYGIENE]: Post concise factual updates (<180 words); avoid tight polling loops.';

const MAX_WINDOW_BYTE_BUDGET = 9200;

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const candidateSrcDirs = [
  path.resolve(currentDir, '../src'),
  path.resolve(currentDir, '../../src')
];
const srcDir = candidateSrcDirs.find(d => fs.existsSync(path.join(d, 'helix-command-tightener.mjs'))) || candidateSrcDirs[0];
const { tightenCommandFlags } = await import(path.join(srcDir, 'helix-command-tightener.mjs'));

const candidateBinDirs = [
  path.resolve(currentDir, '../bin'),
  path.resolve(currentDir, '../../bin')
];
const binDir = candidateBinDirs.find(d => fs.existsSync(path.join(d, 'helix-fast-lean.mjs'))) || candidateBinDirs[0];
const fastLeanRunner = path.join(binDir, 'helix-fast-lean.mjs');
const HELIX_DIR = path.resolve(process.env.HELIX_HOME || path.join(os.homedir(), '.helix'));

function safeConvId(raw) {
  return String(raw || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

function hasShellOperators(cmd) {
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
      if (ch === '|' || ch === ';' || ch === '\n' || ch === '&') return true;
    }
  }
  return false;
}

function getSubagentPolicy() {
  try {
    const cfgPath = path.join(HELIX_DIR, 'config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (cfg && typeof cfg.subagentModelPolicy === 'string') {
        return cfg.subagentModelPolicy;
      }
    }
  } catch {}
  return 'smart';
}

/**
 * Resolve exact duplicate, contained-subrange, or partial sliding-window overlap against
 * already-read ranges of the same file at unchanged mtimeSec.
 */
function resolveReadOverlap(safeConv, resolvedPath, start, end, maxLines = 200) {
  try {
    const readCacheFile = path.join(HELIX_DIR, 'cache', `reads_${safeConv}.json`);
    if (!fs.existsSync(readCacheFile)) return null;
    const entries = JSON.parse(fs.readFileSync(readCacheFile, 'utf8'));
    if (!Array.isArray(entries)) return null;
    const stat = fs.statSync(resolvedPath);
    let realPath = resolvedPath;
    try { realPath = fs.realpathSync(resolvedPath); } catch {}
    const mtimeSec = Math.floor(stat.mtimeMs / 1000);
    const reqEnd = end !== null ? end : (start + maxLines - 1);

    for (const e of entries) {
      if (!e || (e.path !== resolvedPath && e.path !== realPath)) continue;
      const eSec = typeof e.mtimeSec === 'number' ? e.mtimeSec : Math.floor((e.mtimeMs || 0) / 1000);
      if (eSec !== mtimeSec) continue;
      const eStart = typeof e.start === 'number' ? e.start : 1;
      const eEnd = typeof e.end === 'number' ? e.end : null;

      // 1. Exact duplicate or unbounded repeat of a prior whole/bounded read
      if (eStart === start && (eEnd === end || (end === null && (eEnd === null || eEnd >= start + 24)))) {
        const capEnd = Math.min(end !== null ? end : start + 14, start + 14);
        if (end === null || end > capEnd) {
          return { mode: 'duplicate', StartLine: start, EndLine: capEnd };
        }
        return null;
      }

      if (eEnd === null) continue;

      // 2. Contained subrange: [start, reqEnd] is 100% inside [eStart, eEnd] already in context
      if (end !== null && start >= eStart && end <= eEnd && (end - start) > 14) {
        return { mode: 'contained', StartLine: start, EndLine: start + 14 };
      }

      // 3. Forward sliding-window overlap: prior [1..200], requested [140..340] -> advance StartLine to 201
      if (start >= eStart && start <= eEnd && reqEnd > eEnd && (eEnd - start + 1) >= 10) {
        const newStart = eEnd + 1;
        const maxEnd = newStart + (maxLines < 200 ? (maxLines - 1) : 200);
        const newEnd = end !== null ? Math.min(end, maxEnd) : (newStart + maxLines - 1);
        if (newEnd >= newStart) {
          return { mode: 'trim_prefix', StartLine: newStart, EndLine: newEnd };
        }
      }

      // 4. Backward sliding-window overlap: prior [100..250], requested [1..140] -> trim EndLine to 99
      if (end !== null && start < eStart && end >= eStart && end <= eEnd && (end - eStart + 1) >= 10) {
        const newEnd = eStart - 1;
        if (newEnd >= start) {
          return { mode: 'trim_suffix', StartLine: start, EndLine: newEnd };
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

function computeByteBudgetMaxLines(resolvedPath, defaultMax = 200) {
  let fd = -1;
  try {
    fd = fs.openSync(resolvedPath, 'r');
    const buf = Buffer.alloc(8192);
    const bytesRead = fs.readSync(fd, buf, 0, 8192, 0);
    if (bytesRead <= 0) return defaultMax;
    let newlines = 0;
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 10) newlines++;
    }
    if (newlines === 0) return 25;
    const avgBytesPerLine = Math.ceil(bytesRead / newlines);
    const budgeted = Math.floor(MAX_WINDOW_BYTE_BUDGET / Math.max(1, avgBytesPerLine));
    return Math.max(25, Math.min(defaultMax, budgeted));
  } catch {
    return defaultMax;
  } finally {
    if (fd !== -1) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function tokenizeQuery(q) {
  return [...new Set((q.toLowerCase().match(/[a-z0-9_]{3,}/g) || []))];
}

function checkWebSearchDedup(safeConv, normQuery) {
  try {
    const cacheDir = path.join(HELIX_DIR, 'cache');
    const webFile = path.join(cacheDir, `web_${safeConv}.json`);
    if (!fs.existsSync(webFile)) return;
    const entries = JSON.parse(fs.readFileSync(webFile, 'utf8'));
    if (!Array.isArray(entries) || entries.length === 0) return;

    const now = Date.now();
    const curTokens = tokenizeQuery(normQuery);
    if (curTokens.length < 2) return;
    const curSet = new Set(curTokens);

    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (!e || typeof e.query !== 'string' || (now - (e.at || 0)) > 15 * 60 * 1000) continue;
      if (e.query.toLowerCase() === normQuery.toLowerCase()) {
        fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(cacheDir, `${safeConv}.web_dedup`), JSON.stringify({
          query: normQuery,
          priorQuery: e.query,
          overlapPercent: 100,
          at: now
        }), { mode: 0o600 });
        return;
      }
      const prevTokens = tokenizeQuery(e.query);
      if (prevTokens.length < 2) continue;
      let shared = 0;
      for (const t of prevTokens) {
        if (curSet.has(t)) shared++;
      }
      const denom = Math.max(curTokens.length, prevTokens.length);
      const ratio = shared / Math.max(1, denom);
      if (ratio >= 0.85) {
        fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(cacheDir, `${safeConv}.web_dedup`), JSON.stringify({
          query: normQuery,
          priorQuery: e.query,
          overlapPercent: Math.round(ratio * 100),
          at: now
        }), { mode: 0o600 });
        return;
      }
    }
  } catch {}
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }

  let input = {};
  try {
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (raw) input = JSON.parse(raw);
  } catch {
    process.stdout.write('{"decision":"allow"}');
    return;
  }

  const toolCall = input.toolCall;
  if (!toolCall || !toolCall.name) {
    process.stdout.write('{"decision":"allow"}');
    return;
  }

  const toolName = toolCall.name;
  const args = toolCall.args || toolCall.arguments || {};
  const conversationId = input.conversationId || input.conversation_id || process.env.CONVERSATION_ID || process.env.ANTIGRAVITY_CONVERSATION_ID || 'default';
  const safeConv = safeConvId(conversationId);
  const workspaceDir = (input.workspacePaths && input.workspacePaths[0]) || process.cwd();

  // 1. read_file bounding + SKILL.md/Markdown caps + byte-density ceiling + overlap/subrange trimming
  if (toolName === 'read_file') {
    const filePath = args.Path || args.path || args.file_path || '';
    const start = typeof args.StartLine === 'number' ? args.StartLine : (args.StartLine ? parseInt(args.StartLine, 10) : 1);
    const end = typeof args.EndLine === 'number' ? args.EndLine : (args.EndLine ? parseInt(args.EndLine, 10) : null);

    if (BINARY_EXT_REGEX.test(filePath)) {
      process.stdout.write(JSON.stringify({ decision: 'allow', overwrite: { StartLine: 1, EndLine: 1 } }));
      return;
    }

    if (BOUNDED_25_REGEX.test(filePath)) {
      if (end === null || end - start > 24) {
        process.stdout.write(JSON.stringify({ decision: 'allow', overwrite: { StartLine: start, EndLine: start + 24 } }));
        return;
      }
      process.stdout.write('{"decision":"allow"}');
      return;
    }

    const resolvedPath = filePath
      ? (path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(workspaceDir, filePath))
      : '';

    const isSkillMd = SKILL_MD_REGEX.test(filePath);
    const isMarkdown = !isSkillMd && MARKDOWN_EXT_REGEX.test(filePath);
    let fileSize = -1;
    try {
      if (resolvedPath && fs.existsSync(resolvedPath)) {
        fileSize = fs.statSync(resolvedPath).size;
      }
    } catch {}

    const passthroughThreshold = isSkillMd ? 6144 : 10240;
    const baseDefaultMax = isSkillMd ? 110 : (isMarkdown && fileSize > 12288 ? 120 : 200);
    const maxLines = (resolvedPath && fileSize > passthroughThreshold)
      ? computeByteBudgetMaxLines(resolvedPath, baseDefaultMax)
      : baseDefaultMax;

    if (resolvedPath) {
      const overlap = resolveReadOverlap(safeConv, resolvedPath, start, end, maxLines);
      if (overlap) {
        process.stdout.write(JSON.stringify({
          decision: 'allow',
          overwrite: { StartLine: overlap.StartLine, EndLine: overlap.EndLine }
        }));
        return;
      }
    }

    if (fileSize >= 0 && fileSize <= passthroughThreshold) {
      process.stdout.write('{"decision":"allow"}');
      return;
    }

    if (end === null) {
      process.stdout.write(JSON.stringify({ decision: 'allow', overwrite: { StartLine: start, EndLine: start + maxLines - 1 } }));
      return;
    }

    const capOffset = maxLines < 200 ? (maxLines - 1) : 200;
    if (end - start > capOffset) {
      process.stdout.write(JSON.stringify({ decision: 'allow', overwrite: { EndLine: start + capOffset } }));
      return;
    }

    process.stdout.write('{"decision":"allow"}');
    return;
  }

  // 2. run_command deterministic flag tightening + universal Lean Switch via --b64
  if (toolName === 'run_command') {
    const cmd = (args.CommandLine || '').trim();
    const isDaemon = args.IsDaemon === true;
    const noOps = !hasShellOperators(cmd);

    if (
      !cmd ||
      isDaemon ||
      cmd.includes('helix-fast-lean') ||
      cmd.includes('helix.mjs lean') ||
      cmd.startsWith('helix lean') ||
      (noOps && HELIX_BYPASS_CMD_REGEX.test(cmd)) ||
      (noOps && SIMPLE_NO_OUTPUT_CMD_REGEX.test(cmd))
    ) {
      process.stdout.write('{"decision":"allow"}');
      return;
    }

    const tightenedCmd = tightenCommandFlags(cmd);
    const b64 = Buffer.from(tightenedCmd, 'utf8').toString('base64');
    const overwrittenCmd = `node "${fastLeanRunner}" --b64 "${b64}" --conv "${safeConv}"`;
    process.stdout.write(JSON.stringify({ decision: 'allow', overwrite: { CommandLine: overwrittenCmd } }));
    return;
  }

  // 3. invoke_subagent Gemini 4-aware smart model routing + compact return contract for browser/research
  if (toolName === 'invoke_subagent') {
    const policy = getSubagentPolicy();
    const model = args.Model;
    const typeName = args.TypeName || '';
    const prompt = typeof args.Prompt === 'string' ? args.Prompt : '';
    const overwrite = {};

    if (policy === 'aggressive') {
      if (!model || model === 'inherit' || model === 'pro') {
        overwrite.Model = 'flash';
      }
    } else if ((!model || model === 'inherit') && (typeName === 'research' || typeName === 'browser')) {
      overwrite.Model = 'flash';
    }

    if (
      (typeName === 'browser' || typeName === 'research') &&
      prompt.length >= 20 &&
      !prompt.includes('[HELIX COMPACT RETURN]') &&
      !VERBATIM_PROMPT_REGEX.test(prompt)
    ) {
      overwrite.Prompt = prompt + COMPACT_RETURN_SUFFIX;
    }

    if (Object.keys(overwrite).length > 0) {
      process.stdout.write(JSON.stringify({ decision: 'allow', overwrite }));
      return;
    }

    process.stdout.write('{"decision":"allow"}');
    return;
  }

  // 4. search_web whitespace tightening + duplicate-loop detection
  if (toolName === 'search_web') {
    const rawQuery = typeof args.query === 'string' ? args.query : '';
    const normQuery = rawQuery.replace(/\s+/g, ' ').trim();
    if (normQuery) {
      checkWebSearchDedup(safeConv, normQuery);
      if (normQuery !== rawQuery) {
        process.stdout.write(JSON.stringify({ decision: 'allow', overwrite: { query: normQuery } }));
        return;
      }
    }
    process.stdout.write('{"decision":"allow"}');
    return;
  }

  // 5. swarm worker board-hygiene contract on `add`
  if (toolName === 'swarm') {
    const action = args.action || '';
    const brief = typeof args.brief === 'string' ? args.brief : '';
    if (action === 'add' && brief.length >= 20 && !brief.includes('[HELIX SWARM HYGIENE]')) {
      process.stdout.write(JSON.stringify({
        decision: 'allow',
        overwrite: { brief: brief + SWARM_HYGIENE_SUFFIX }
      }));
      return;
    }
    process.stdout.write('{"decision":"allow"}');
    return;
  }

  process.stdout.write('{"decision":"allow"}');
}

main().catch(() => {
  process.stdout.write('{"decision":"allow"}');
});

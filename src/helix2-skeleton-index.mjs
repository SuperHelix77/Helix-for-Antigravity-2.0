import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as acorn from '../vendor/acorn.mjs';
import { STATE_DIR } from './paths.mjs';
import { probeRtkCapabilities } from './runtime-status.mjs';

export const CODE_SKELETON_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.go', '.rs',
  '.c', '.h', '.cpp', '.cc', '.cxx', '.hpp', '.hh',
  '.m', '.mm', '.metal', '.swift',
  '.java', '.kt', '.rb', '.sh'
]);

const C_CONTROL_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'switch', 'case', 'catch', 'return', 'sizeof', 'typeof', 'alignof', 'delete', 'new'
]);

function extractAcornSkeleton(content) {
  const ast = acorn.parse(content, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    locations: true,
    allowReturnOutsideFunction: true
  });

  const imports = [];
  const items = [];

  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration') {
      const src = node.source?.value || '';
      imports.push(`L${node.loc.start.line}: import ${src}`);
      continue;
    }

    const decl = (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration')
      ? node.declaration
      : node;
    if (!decl) continue;
    const prefix = (node !== decl) ? 'export ' : '';

    if (decl.type === 'FunctionDeclaration' && decl.id) {
      const params = (decl.params || []).map(p => p.name || p.left?.name || 'arg').join(', ');
      items.push(`L${node.loc.start.line}-L${node.loc.end.line}: ${prefix}${decl.async ? 'async ' : ''}function ${decl.id.name}(${params})`);
    } else if (decl.type === 'ClassDeclaration' && decl.id) {
      const methods = [];
      for (const m of (decl.body?.body || [])) {
        if (m.type === 'MethodDefinition' && m.key) {
          const mName = m.key.name || m.key.value || '';
          const mParams = (m.value?.params || []).map(p => p.name || p.left?.name || 'arg').join(', ');
          if (mName) {
            methods.push(`  L${m.loc.start.line}-L${m.loc.end.line}: ${m.static ? 'static ' : ''}${mName}(${mParams})`);
          }
        }
      }
      items.push(`L${node.loc.start.line}-L${node.loc.end.line}: ${prefix}class ${decl.id.name}`);
      items.push(...methods);
    } else if (decl.type === 'VariableDeclaration') {
      for (const d of decl.declarations || []) {
        if (d.id?.name) {
          const isFn = d.init && (d.init.type === 'ArrowFunctionExpression' || d.init.type === 'FunctionExpression');
          if (isFn || node !== decl) {
            const kind = isFn ? 'fn' : decl.kind;
            items.push(`L${node.loc.start.line}-L${node.loc.end.line}: ${prefix}${kind} ${d.id.name}`);
          }
        }
      }
    }
  }

  return { imports, items };
}

function extractPythonSkeleton(content) {
  const lines = content.split('\n');
  const imports = [];
  const items = [];

  const findEndLine = (startIdx, baseIndent) => {
    let endIdx = startIdx;
    for (let j = startIdx + 1; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim()) continue;
      const indent = l.search(/\S/);
      if (indent !== -1 && indent <= baseIndent) break;
      endIdx = j;
    }
    return endIdx + 1;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^(?:import|from)\s+\S+/.test(trimmed)) {
      imports.push(`L${i + 1}: ${trimmed.slice(0, 100)}`);
      continue;
    }
    const m = raw.match(/^(\s*)(?:async\s+)?(def|class)\s+([A-Za-z0-9_]+)\s*(\([^)]*\))?/);
    if (m) {
      const indent = m[1].length;
      const endLine = findEndLine(i, indent);
      const pad = indent > 0 ? '  ' : '';
      const sig = `${m[2]} ${m[3]}${m[4] || ''}`;
      items.push(`${pad}L${i + 1}-L${endLine}: ${sig}`);
    }
  }

  return { imports, items };
}

export function extractMarkdownSkeleton(content) {
  const lines = content.split('\n');
  const imports = [];
  const headings = [];
  let inFence = false;
  let i = 0;

  if (lines[0] && lines[0].trim() === '---') {
    let fmEnd = -1;
    let skillName = '';
    for (let j = 1; j < Math.min(lines.length, 40); j++) {
      const t = lines[j].trim();
      if (t === '---') {
        fmEnd = j;
        break;
      }
      if (t.startsWith('name:')) {
        skillName = t.slice(5).trim();
      }
    }
    if (fmEnd > 0) {
      imports.push(`L1-L${fmEnd + 1}: [frontmatter]${skillName ? ' ' + skillName : ''}`);
      i = fmEnd + 1;
    }
  }

  for (; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const hm = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hm) {
      headings.push({
        line: i + 1,
        level: hm[1].length,
        title: hm[2].trim().slice(0, 95)
      });
    }
  }

  const items = [];
  for (let idx = 0; idx < headings.length; idx++) {
    const cur = headings[idx];
    let endLine = lines.length;
    for (let nextIdx = idx + 1; nextIdx < headings.length; nextIdx++) {
      if (headings[nextIdx].level <= cur.level) {
        endLine = headings[nextIdx].line - 1;
        break;
      }
    }
    const pad = cur.level > 2 ? '  ' : '';
    items.push(`${pad}L${cur.line}-L${Math.max(cur.line, endLine)}: ${'#'.repeat(cur.level)} ${cur.title}`);
  }

  return { imports, items };
}

function extractBraceSkeleton(content) {
  const lines = content.split('\n');
  const imports = [];
  const items = [];

  const findBraceEnd = (startIdx) => {
    let depth = 0;
    let seenOpen = false;
    for (let j = startIdx; j < lines.length && j < startIdx + 900; j++) {
      const line = lines[j];
      for (let k = 0; k < line.length; k++) {
        const ch = line[k];
        if (ch === '/' && line[k + 1] === '/') break;
        if (ch === '{') { depth++; seenOpen = true; }
        else if (ch === '}') depth--;
      }
      if (seenOpen && depth <= 0) return j + 1;
    }
    return startIdx + 1;
  };

  const findObjcEnd = (startIdx) => {
    for (let j = startIdx + 1; j < lines.length && j < startIdx + 1200; j++) {
      if (/^\s*@end\b/.test(lines[j])) return j + 1;
    }
    return startIdx + 1;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue;

    if (/^(?:import\b|use\s+|#include\s+|#import\s+)/.test(trimmed)) {
      imports.push(`L${i + 1}: ${trimmed.slice(0, 100)}`);
      continue;
    }

    // 1. Objective-C / Objective-C++ @interface / @implementation / @protocol and -/+ methods
    if (/^@(?:interface|implementation|protocol)\s+[A-Za-z0-9_]+/.test(trimmed)) {
      const endLine = findObjcEnd(i);
      items.push(`L${i + 1}-L${endLine}: ${trimmed.slice(0, 100)}`);
      continue;
    }
    if (/^[-+]\s*\([^)]+\)\s*[A-Za-z_][A-Za-z0-9_:]*/.test(trimmed)) {
      const hasBrace = raw.includes('{') || (lines[i + 1] || '').includes('{');
      const endLine = hasBrace ? findBraceEnd(i) : i + 1;
      items.push(`  L${i + 1}-L${endLine}: ${trimmed.replace(/\{.*$/, '').trim().slice(0, 100)}`);
      continue;
    }

    // 2. Standard keyword declarations (JS/TS/Go/Rust/Swift/C++/Metal/Java/Kotlin/Shell)
    const kwMatch = raw.match(
      /^(\s*)(?:export\s+(?:default\s+)?)?(?:pub(?:\([^)]*\))?\s+)?(?:public\s+|private\s+|protected\s+|internal\s+)?(?:static\s+)?(?:async\s+)?(?:inline\s+)?(?:kernel\s+|vertex\s+|fragment\s+)?(?:function|class|interface|type|struct|enum|func|fn|protocol|actor|extension|trait|impl|namespace)\s+([A-Za-z0-9_<:&]+)/
    );
    if (kwMatch) {
      const indent = kwMatch[1].length;
      const hasBrace = raw.includes('{') || (lines[i + 1] || '').includes('{') || (lines[i + 2] || '').includes('{');
      const endLine = hasBrace ? findBraceEnd(i) : i + 1;
      const pad = indent > 0 ? '  ' : '';
      items.push(`${pad}L${i + 1}-L${endLine}: ${trimmed.replace(/\{.*$/, '').trim().slice(0, 100)}`);
      continue;
    }

    // 3. C / C++ / Objective-C++ / Metal typed function & kernel headers
    const cFnMatch = raw.match(
      /^(\s*)(?:template\s*<[^>]+>\s*)?(?:(?:static|inline|constexpr|virtual|explicit|extern|friend|kernel|vertex|fragment|__attribute__\s*\(\([^)]*\)\))\s+)*(?:const\s+|unsigned\s+|signed\s+|struct\s+)?[A-Za-z_][A-Za-z0-9_:<>]*[\s*&]+([A-Za-z_~][A-Za-z0-9_:~]{2,})\s*\([^;]*$/
    );
    if (cFnMatch) {
      const fnName = cFnMatch[2].split('::').pop();
      if (!C_CONTROL_KEYWORDS.has(fnName)) {
        let braceLine = -1;
        let sawSemi = false;
        for (let k = i; k <= Math.min(lines.length - 1, i + 4); k++) {
          if (lines[k].includes(';')) { sawSemi = true; break; }
          if (lines[k].includes('{')) { braceLine = k; break; }
        }
        if (!sawSemi && braceLine !== -1) {
          const indent = cFnMatch[1].length;
          const endLine = findBraceEnd(braceLine);
          const pad = indent > 0 ? '  ' : '';
          const headerText = lines.slice(i, braceLine + 1).map(s => s.trim()).join(' ').replace(/\{.*$/, '').trim();
          items.push(`${pad}L${i + 1}-L${endLine}: ${headerText.slice(0, 105)}`);
        }
      }
    }
  }

  return { imports, items };
}

function parseLineRange(itemLine) {
  const m = itemLine.match(/^\s*L(\d+)(?:-L(\d+))?:/);
  if (!m) return null;
  const start = parseInt(m[1], 10);
  const end = m[2] ? parseInt(m[2], 10) : start;
  return { start, end };
}

/**
 * Helix2SkeletonIndex
 *
 * mtime-cached deterministic structural file skeleton extractor.
 * Supports Acorn JS AST, Python AST, Markdown/SKILL.md TOC spans, C/C++/ObjC++/Metal/TS/Go/Rust/Swift
 * brace AST, and native Rust `rtk read` fallback with zero LLM calls.
 */
export class Helix2SkeletonIndex {
  constructor({ stateDir = STATE_DIR, maxMemoryEntries = 250 } = {}) {
    this.stateDir = stateDir;
    this.cacheDir = path.join(stateDir, 'cache', 'skeletons');
    this.memoryCache = new Map();
    this.maxMemoryEntries = maxMemoryEntries;
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
    } catch {}
  }

  extractSkeleton(filePath, { maxLines = 45, useRtk = true } = {}) {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const absPath = path.resolve(filePath);
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return null;

    const memKey = `${absPath}:${stat.mtimeMs}:${stat.size}:${maxLines}`;
    if (this.memoryCache.has(memKey)) {
      return this.memoryCache.get(memKey);
    }

    const diskHash = createHash('sha256').update(absPath).digest('hex').slice(0, 24);
    const diskPath = path.join(this.cacheDir, `${diskHash}.json`);
    try {
      if (fs.existsSync(diskPath)) {
        const cached = JSON.parse(fs.readFileSync(diskPath, 'utf8'));
        if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size && cached.maxLines === maxLines && Array.isArray(cached.items)) {
          this.#setMemory(memKey, cached);
          return cached;
        }
      }
    } catch {}

    const content = fs.readFileSync(absPath, 'utf8');
    const lines = content.split('\n');
    const totalLines = lines.length;
    const rawBytes = Buffer.byteLength(content, 'utf8');
    const ext = path.extname(absPath).toLowerCase();

    let bodyLines = null;
    let rawItems = [];
    let engine = 'ast';

    // Tier 1: Built-in zero-spawn Acorn / Python / Markdown TOC / C-family & TS brace AST
    try {
      let parsed = null;
      if (['.js', '.mjs', '.cjs'].includes(ext)) {
        parsed = extractAcornSkeleton(content);
        engine = 'acorn-ast';
      } else if (ext === '.py') {
        parsed = extractPythonSkeleton(content);
        engine = 'python-ast';
      } else if (ext === '.md' || ext === '.mdx') {
        parsed = extractMarkdownSkeleton(content);
        engine = 'md-toc';
      } else if (CODE_SKELETON_EXTS.has(ext)) {
        parsed = extractBraceSkeleton(content);
        engine = 'sig-ast';
      }
      if (parsed && (parsed.imports.length > 0 || parsed.items.length > 0)) {
        rawItems = parsed.items;
        const combined = [];
        if (parsed.imports.length > 0) {
          combined.push(...parsed.imports.slice(0, 8));
          if (parsed.imports.length > 8) combined.push(`  [+ ${parsed.imports.length - 8} more imports]`);
        }
        const itemCap = Math.max(10, maxLines - combined.length);
        combined.push(...parsed.items.slice(0, itemCap));
        if (parsed.items.length > itemCap) {
          combined.push(`  [+ ${parsed.items.length - itemCap} more declarations]`);
        }
        bodyLines = combined;
      }
    } catch {
      bodyLines = null;
    }

    // Tier 2: Native Rust `rtk read -l minimal` fallback for complex code files
    if ((!bodyLines || bodyLines.length === 0) && useRtk && CODE_SKELETON_EXTS.has(ext)) {
      try {
        const probe = probeRtkCapabilities({ cacheDir: path.join(this.stateDir, 'cache') });
        if (probe.available && probe.telemetryConfirmedOff) {
          const res = spawnSync(probe.executable, ['read', '-l', 'minimal', '-m', String(maxLines), '-n', absPath], {
            encoding: 'utf8',
            timeout: 800,
            maxBuffer: 512 * 1024,
            windowsHide: true
          });
          if (res.status === 0 && res.stdout && res.stdout.trim()) {
            bodyLines = res.stdout.trim().split('\n').slice(0, maxLines);
            rawItems = bodyLines;
            engine = 'rtk-read';
          }
        }
      } catch {}
    }

    // Tier 3: Generic fallback (first N non-empty structural/head lines)
    if (!bodyLines || bodyLines.length === 0) {
      if (CODE_SKELETON_EXTS.has(ext)) {
        const brace = extractBraceSkeleton(content);
        rawItems = brace.items;
        bodyLines = [...brace.imports.slice(0, 6), ...brace.items].slice(0, maxLines);
      }
      if (!bodyLines || bodyLines.length === 0) {
        bodyLines = lines.slice(0, Math.min(maxLines, 20)).map((l, idx) => `L${idx + 1}: ${l.slice(0, 100)}`);
        rawItems = bodyLines;
      }
      engine = 'head';
    }

    const bodyText = bodyLines.join('\n');
    const provisionalBytes = Buffer.byteLength(bodyText, 'utf8') + 80;
    const savedPercent = rawBytes > 0 ? Math.max(0, Number(((1 - provisionalBytes / rawBytes) * 100).toFixed(1))) : 0;
    const header = `[File Skeleton: ${path.basename(absPath)} (${totalLines} lines, ${rawBytes}B; engine=${engine}; saved ~${savedPercent}%)]`;
    const skeleton = `${header}\n${bodyText}`;
    const skeletonBytes = Buffer.byteLength(skeleton, 'utf8');

    const entry = {
      filePath: absPath,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      maxLines,
      totalLines,
      rawBytes,
      skeletonBytes,
      savedPercent,
      engine,
      items: rawItems,
      skeleton
    };

    this.#setMemory(memKey, entry);
    try {
      fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(diskPath, JSON.stringify(entry), { mode: 0o600 });
    } catch {}

    return entry;
  }

  /**
   * Extract a compact outline of declarations/sections lying AFTER `afterLine` (or spanning past `afterLine`).
   * Used by PostToolUse -> PreInvocation so partial reads never trigger blind multi-turn file pagination.
   */
  extractRemainingSkeleton(filePath, afterLine = 1, { maxLines = 36 } = {}) {
    const ext = path.extname(filePath || '').toLowerCase();
    if (!CODE_SKELETON_EXTS.has(ext) && ext !== '.md' && ext !== '.mdx') return null;

    const full = this.extractSkeleton(filePath, { maxLines: 140, useRtk: false });
    if (!full || !Array.isArray(full.items) || full.items.length === 0) return null;
    if (afterLine >= full.totalLines) return null;

    const remaining = full.items.filter(line => {
      const r = parseLineRange(line);
      if (!r) return false;
      return r.start > afterLine || r.end > afterLine + 15;
    });

    if (remaining.length === 0) return null;

    const shown = remaining.slice(0, maxLines);
    const more = remaining.length > maxLines ? `\n  [+ ${remaining.length - maxLines} more declarations]` : '';
    const kindLabel = (ext === '.md' || ext === '.mdx') ? 'Section Map' : 'Remaining AST Skeleton';
    const text = `[HELIX ${kindLabel}: ${path.basename(full.filePath)} (unread L${afterLine + 1}-L${full.totalLines} of ${full.totalLines}) — read target Lstart-Lend directly]\n${shown.join('\n')}${more}`;

    return {
      filePath: full.filePath,
      totalLines: full.totalLines,
      remainingCount: remaining.length,
      skeleton: text
    };
  }

  #setMemory(key, val) {
    this.memoryCache.set(key, val);
    if (this.memoryCache.size > this.maxMemoryEntries) {
      const first = this.memoryCache.keys().next().value;
      this.memoryCache.delete(first);
    }
  }
}

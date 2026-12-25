#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const candidateSrcDirs = [
  path.resolve(currentDir, '../src'),
  path.resolve(currentDir, '../../src')
];
const srcDir = candidateSrcDirs.find(d => fs.existsSync(path.join(d, 'helix2-token-monitor.mjs'))) || candidateSrcDirs[0];
const HELIX_DIR = path.resolve(process.env.HELIX_HOME || path.join(os.homedir(), '.helix'));

function safeConvId(raw) {
  return String(raw || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

function loadJsonArray(cacheFile) {
  try {
    if (fs.existsSync(cacheFile)) {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {}
  return [];
}

function saveJsonArray(cacheFile, entries, limit = 40) {
  try {
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(cacheFile, JSON.stringify(entries.slice(-limit)), { mode: 0o600 });
  } catch {}
}

function runSyntaxPreflight(resolvedPath) {
  const ext = path.extname(resolvedPath).toLowerCase();

  if (ext === '.json') {
    try {
      JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
      return null;
    } catch (err) {
      return (err.message || 'Invalid JSON').split('\n').slice(0, 3).join('\n');
    }
  }

  let cmd = null;
  let cmdArgs = null;
  if (['.js', '.mjs', '.cjs'].includes(ext)) {
    cmd = process.execPath;
    cmdArgs = ['--check', resolvedPath];
  } else if (ext === '.py') {
    cmd = 'python3';
    cmdArgs = ['-m', 'py_compile', resolvedPath];
  } else if (ext === '.sh' || ext === '.bash') {
    cmd = '/bin/bash';
    cmdArgs = ['-n', resolvedPath];
  } else if (ext === '.zsh') {
    cmd = '/bin/zsh';
    cmdArgs = ['-n', resolvedPath];
  } else if (ext === '.swift' && fs.existsSync('/usr/bin/swiftc')) {
    cmd = '/usr/bin/swiftc';
    cmdArgs = ['-parse', resolvedPath];
  } else if (['.c', '.cpp', '.cc', '.cxx'].includes(ext) && fs.existsSync('/usr/bin/cc')) {
    cmd = '/usr/bin/cc';
    cmdArgs = ext === '.c'
      ? ['-fsyntax-only', resolvedPath]
      : ['-std=c++20', '-fsyntax-only', resolvedPath];
  }

  if (!cmd) return 'SKIP';

  try {
    execFileSync(cmd, cmdArgs, { timeout: 600, stdio: 'pipe' });
    return null;
  } catch (err) {
    const errText = (err.stderr ? err.stderr.toString('utf8') : err.message || '').trim();
    if (!errText) return null;
    if (['.c', '.cpp', '.cc', '.cxx'].includes(ext) && /file not found/i.test(errText) && /#include/i.test(errText)) {
      return null;
    }
    return errText.split('\n').slice(0, 3).join('\n');
  }
}

function maybeCompactMidSessionTranscript(input, conversationId, safeConv, cacheDir) {
  try {
    let txPath = input.transcriptPath || input.transcript_path || '';
    if (!txPath && conversationId && conversationId !== 'default') {
      const cand = path.join(os.homedir(), '.gemini/antigravity/brain', conversationId, '.system_generated/logs/transcript.jsonl');
      if (fs.existsSync(cand)) txPath = cand;
    }
    if (!txPath || !fs.existsSync(txPath)) return;
    const txStat = fs.statSync(txPath);
    if (txStat.size <= 64 * 1024) return;

    const cooldownFile = path.join(cacheDir, `${safeConv}.tx_compact_at`);
    const now = Date.now();
    if (fs.existsSync(cooldownFile)) {
      const lastAt = parseInt(fs.readFileSync(cooldownFile, 'utf8').trim(), 10) || 0;
      if (now - lastAt < 35000) return;
    }

    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(cooldownFile, String(now), { mode: 0o600 });

    return import(path.join(srcDir, 'helix2-transcript-shaper.mjs')).then(({ Helix2TranscriptShaper }) => {
      const shaper = new Helix2TranscriptShaper({
        maxUncompactedBytes: 52 * 1024,
        retainRecentSteps: 6,
        archiveThresholdLines: 20
      });
      if (shaper.needsShaping(txPath)) {
        shaper.shapeTranscript({ transcriptPath: txPath });
      }
    }).catch(() => {});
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
    process.stdout.write('{}');
    return;
  }

  const toolCall = input.toolCall;
  const toolName = toolCall?.name || '';
  const args = toolCall?.args || toolCall?.arguments || {};
  const conversationId = input.conversationId || input.conversation_id || process.env.CONVERSATION_ID || process.env.ANTIGRAVITY_CONVERSATION_ID || 'default';
  const safeConv = safeConvId(conversationId);
  const workspaceDir = (input.workspacePaths && input.workspacePaths[0]) || process.cwd();
  const cacheDir = path.join(HELIX_DIR, 'cache');
  const readCacheFile = path.join(cacheDir, `reads_${safeConv}.json`);
  const skelSentFile = path.join(cacheDir, `skel_sent_${safeConv}.json`);

  const filePath = args.Path || args.path || args.file_path || args.filePath || '';
  const rawResolvedPath = filePath
    ? (path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(workspaceDir, filePath))
    : '';
  let resolvedPath = rawResolvedPath;
  if (rawResolvedPath) {
    try { resolvedPath = fs.realpathSync(rawResolvedPath); } catch {}
  }

  if (toolName === 'read_file' && resolvedPath) {
    try {
      if (fs.existsSync(resolvedPath)) {
        const stat = fs.statSync(resolvedPath);
        const start = typeof args.StartLine === 'number' ? args.StartLine : (args.StartLine ? parseInt(args.StartLine, 10) : 1);
        const end = typeof args.EndLine === 'number' ? args.EndLine : (args.EndLine ? parseInt(args.EndLine, 10) : null);

        const entries = loadJsonArray(readCacheFile).filter(
          e => !(e.path === resolvedPath && e.start === start && e.end === end)
        );
        entries.push({
          path: resolvedPath,
          start,
          end,
          mtimeMs: stat.mtimeMs,
          mtimeSec: Math.floor(stat.mtimeMs / 1000),
          size: stat.size,
          at: Date.now()
        });
        saveJsonArray(readCacheFile, entries, 40);

        const isSkillMd = /(?:^|[/\\])SKILL\.md$/i.test(resolvedPath);
        const minTrackSize = isSkillMd ? 6144 : 10240;

        if ((stat.size > minTrackSize || end !== null) && !input.error) {
          try {
            const content = fs.readFileSync(resolvedPath, 'utf8');
            const totalLines = content.split('\n').length;
            const defaultSpan = isSkillMd ? 110 : 200;
            const effectiveEnd = end !== null ? Math.min(end, totalLines) : Math.min(start + defaultSpan - 1, totalLines);
            const readLines = Math.max(1, effectiveEnd - start + 1);

            if (readLines < totalLines) {
              const savedBytes = Math.max(0, Math.round(stat.size * (1 - readLines / totalLines)));
              const shapedBytes = Math.max(1, stat.size - savedBytes);
              if (savedBytes > 256) {
                const { Helix2TokenMonitor } = await import(path.join(srcDir, 'helix2-token-monitor.mjs'));
                const mon = new Helix2TokenMonitor();
                try {
                  mon.recordToolSavings({
                    conversationId,
                    toolName: 'read_file',
                    category: isSkillMd ? 'skill-bound' : 'read-bound',
                    rawBytes: stat.size,
                    shapedBytes,
                    detail: path.basename(resolvedPath)
                  });
                } finally {
                  mon.close();
                }
              }

              // Emit one-shot Remaining AST Skeleton / SKILL.md Section Map so the model jumps directly to target Lstart-Lend
              if (totalLines - effectiveEnd >= 25) {
                const skelKey = `${resolvedPath}:${Math.floor(stat.mtimeMs)}`;
                const sentList = loadJsonArray(skelSentFile);
                if (!sentList.includes(skelKey)) {
                  const { Helix2SkeletonIndex } = await import(path.join(srcDir, 'helix2-skeleton-index.mjs'));
                  const skelIdx = new Helix2SkeletonIndex({ stateDir: HELIX_DIR });
                  const rem = skelIdx.extractRemainingSkeleton(resolvedPath, effectiveEnd, { maxLines: 36 });
                  if (rem && rem.skeleton) {
                    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
                    fs.writeFileSync(path.join(cacheDir, `${safeConv}.pending_skeleton`), JSON.stringify({
                      file: resolvedPath,
                      skeleton: rem.skeleton,
                      at: Date.now()
                    }), { mode: 0o600 });
                    sentList.push(skelKey);
                    saveJsonArray(skelSentFile, sentList, 30);
                  }
                }
              }
            }
          } catch {}
        }
      }
    } catch {}
  } else if ((toolName === 'edit_file' || toolName === 'write_file') && resolvedPath) {
    try {
      const entries = loadJsonArray(readCacheFile).filter(e => e.path !== resolvedPath);
      saveJsonArray(readCacheFile, entries, 40);
      const sent = loadJsonArray(skelSentFile).filter(k => typeof k === 'string' && !k.startsWith(`${resolvedPath}:`));
      saveJsonArray(skelSentFile, sent, 30);
    } catch {}

    try {
      fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      const syntaxErrorFile = path.join(cacheDir, `${safeConv}.syntax_error`);

      if (fs.existsSync(resolvedPath)) {
        const syntaxErr = runSyntaxPreflight(resolvedPath);
        if (syntaxErr === null) {
          try { fs.unlinkSync(syntaxErrorFile); } catch {}
        } else if (syntaxErr !== 'SKIP') {
          fs.writeFileSync(syntaxErrorFile, JSON.stringify({
            file: resolvedPath,
            error: syntaxErr,
            at: Date.now()
          }), { mode: 0o600 });
        }
      }
    } catch {}
  } else if (toolName === 'search_web') {
    const query = typeof args.query === 'string' ? args.query.replace(/\s+/g, ' ').trim() : '';
    if (query) {
      const webCacheFile = path.join(cacheDir, `web_${safeConv}.json`);
      const entries = loadJsonArray(webCacheFile);
      entries.push({ query, at: Date.now() });
      saveJsonArray(webCacheFile, entries, 25);
    }
  }

  await maybeCompactMidSessionTranscript(input, conversationId, safeConv, cacheDir);

  process.stdout.write('{}');
}

main().catch(() => {
  process.stdout.write('{}');
});

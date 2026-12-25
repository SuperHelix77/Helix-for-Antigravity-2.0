#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const candidateSrcDirs = [
  path.resolve(currentDir, '../src'),
  path.resolve(currentDir, '../../src')
];
const srcDir = candidateSrcDirs.find(d => fs.existsSync(path.join(d, 'helix2-context-sharpener.mjs'))) || candidateSrcDirs[0];
const { Helix2ContextSharpener } = await import(path.join(srcDir, 'helix2-context-sharpener.mjs'));

const HELIX_DIR = path.resolve(process.env.HELIX_HOME || path.join(os.homedir(), '.helix'));
const sharpener = new Helix2ContextSharpener({ stateDir: HELIX_DIR });

function safeConvId(raw) {
  return String(raw || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

/**
 * Drain one-shot mid-turn delta signals (syntax errors, remaining-file AST/SKILL skeletons, duplicate web search alerts).
 * Zero overhead when no delta files exist (3 fast existsSync checks, <0.1ms).
 */
function drainOneShotSignals(safeConv) {
  const cacheDir = path.join(HELIX_DIR, 'cache');
  const now = Date.now();
  const messages = [];

  // 1. Instant local syntax pre-flight error
  try {
    const syntaxFile = path.join(cacheDir, `${safeConv}.syntax_error`);
    if (fs.existsSync(syntaxFile)) {
      const errData = JSON.parse(fs.readFileSync(syntaxFile, 'utf8'));
      try { fs.unlinkSync(syntaxFile); } catch {}
      if (errData && errData.file && (now - (errData.at || 0) < 90000)) {
        messages.push(`[HELIX Syntax Pre-Flight] ${path.basename(errData.file)}:\n${errData.error || ''}`);
      }
    }
  } catch {}

  // 2. One-shot Remaining-File AST Skeleton / SKILL.md Section Map after bounded read_file
  try {
    const skelFile = path.join(cacheDir, `${safeConv}.pending_skeleton`);
    if (fs.existsSync(skelFile)) {
      const skelData = JSON.parse(fs.readFileSync(skelFile, 'utf8'));
      try { fs.unlinkSync(skelFile); } catch {}
      if (skelData && skelData.skeleton && (now - (skelData.at || 0) < 90000)) {
        messages.push(skelData.skeleton);
      }
    }
  } catch {}

  // 3. Duplicate / >=85%-overlapping search_web loop breaker
  try {
    const dedupFile = path.join(cacheDir, `${safeConv}.web_dedup`);
    if (fs.existsSync(dedupFile)) {
      const wd = JSON.parse(fs.readFileSync(dedupFile, 'utf8'));
      try { fs.unlinkSync(dedupFile); } catch {}
      if (wd && wd.query && (now - (wd.at || 0) < 90000)) {
        messages.push(
          `[HELIX Web Dedup] Query "${wd.query}" overlaps ${wd.overlapPercent || 85}% with "${wd.priorQuery}" already searched in this session. Synthesize existing search results or target distinct terms instead of repeating overlapping queries.`
        );
      }
    }
  } catch {}

  return messages;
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

  const conversationId = input.conversationId || input.conversation_id || process.env.CONVERSATION_ID || process.env.ANTIGRAVITY_CONVERSATION_ID || 'default';
  const safeConv = safeConvId(conversationId);
  const invocationNum = input.invocationNum ?? 0;
  const oneShotSignals = drainOneShotSignals(safeConv);

  // Mid-turn fast path: preserve prompt cache; only surface one-shot high-signal deltas
  if (invocationNum > 0) {
    if (oneShotSignals.length > 0) {
      process.stdout.write(JSON.stringify({
        injectSteps: [{ systemMessage: { systemMessage: oneShotSignals.join('\n\n') } }]
      }));
      return;
    }
    process.stdout.write('{}');
    return;
  }

  const workspacePaths = input.workspacePaths || [];
  let workspaceDir = workspacePaths[0] || process.cwd();

  const brainDir = path.join(os.homedir(), '.gemini/antigravity/brain');
  let transcriptPath = input.transcriptPath || input.transcript_path;
  if (!transcriptPath && conversationId && conversationId !== 'default') {
    const candidate = path.join(brainDir, conversationId, '.system_generated/logs/transcript.jsonl');
    if (fs.existsSync(candidate)) transcriptPath = candidate;
  }
  if (!transcriptPath && fs.existsSync(brainDir)) {
    try {
      let latestMtime = 0;
      const entries = fs.readdirSync(brainDir);
      for (const e of entries) {
        if (e.length < 30) continue;
        const p = path.join(brainDir, e, '.system_generated/logs/transcript.jsonl');
        try {
          const stat = fs.statSync(p);
          if (stat.mtimeMs > latestMtime) {
            latestMtime = stat.mtimeMs;
            transcriptPath = p;
          }
        } catch {}
      }
    } catch {}
  }

  if ((!workspaceDir || !fs.existsSync(workspaceDir) || workspaceDir === '/') && transcriptPath) {
    workspaceDir = path.dirname(path.dirname(path.dirname(transcriptPath)));
  }

  let latestUserPrompt = typeof input.lastUserInput === 'string' ? input.lastUserInput.trim() : '';
  if (!latestUserPrompt && transcriptPath && fs.existsSync(transcriptPath)) {
    try {
      const stat = fs.statSync(transcriptPath);
      const readSize = Math.min(stat.size, 32768);
      const buffer = Buffer.alloc(readSize);
      const fd = fs.openSync(transcriptPath, 'r');
      fs.readSync(fd, buffer, 0, readSize, Math.max(0, stat.size - readSize));
      fs.closeSync(fd);
      const lines = buffer.toString('utf8').trim().split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const item = JSON.parse(lines[i]);
          if (item.type === 'USER_INPUT' && item.content) {
            latestUserPrompt = typeof item.content === 'string' ? item.content : JSON.stringify(item.content);
            break;
          }
        } catch {}
      }
    } catch {}
  }

  let sharpContext = '';
  if (latestUserPrompt && fs.existsSync(workspaceDir)) {
    try {
      sharpContext = sharpener.shapePreInvocation({
        workspaceDir,
        transcriptPath,
        conversationId,
        latestUserPrompt
      }) || '';
    } catch {}
  }

  const combined = [...oneShotSignals, sharpContext.trim()].filter(Boolean).join('\n\n');
  if (combined.length > 0) {
    process.stdout.write(JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: combined
          }
        }
      ]
    }));
    return;
  }

  process.stdout.write('{}');
}

main().catch(() => {
  process.stdout.write('{}');
});

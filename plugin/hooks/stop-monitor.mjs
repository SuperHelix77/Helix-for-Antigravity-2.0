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
const srcDir = candidateSrcDirs.find(d => fs.existsSync(path.join(d, 'helix2-token-monitor.mjs'))) || candidateSrcDirs[0];

/**
 * Helix Stop/Turn Completion Hook
 *
 * Automatically audits real token usage and shapes persisted disk transcripts:
 * 1. Records step token metrics into local SQLite token ledger with zero LLM calls.
 * 2. Runs fast auto-compaction and chunk synchronization if disk threshold reached.
 */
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
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
    return;
  }

  const conversationId = input.conversationId || input.conversation_id || process.env.CONVERSATION_ID || process.env.ANTIGRAVITY_CONVERSATION_ID || 'default';

  const brainDir = path.join(os.homedir(), '.gemini/antigravity/brain');
  let transcriptPath = input.transcriptPath || input.transcript_path;
  if (!transcriptPath && conversationId && conversationId !== 'default') {
    const candidate = path.join(brainDir, conversationId, '.system_generated/logs/transcript.jsonl');
    if (fs.existsSync(candidate)) transcriptPath = candidate;
  }
  if (!transcriptPath && fs.existsSync(brainDir)) {
    try {
      const convs = fs.readdirSync(brainDir).filter(c => !c.startsWith('.'));
      let newest = null;
      let newestMtime = 0;
      for (const conv of convs) {
        const cand = path.join(brainDir, conv, '.system_generated/logs/transcript.jsonl');
        if (fs.existsSync(cand)) {
          const mtime = fs.statSync(cand).mtimeMs;
          if (mtime > newestMtime) { newestMtime = mtime; newest = cand; }
        }
      }
      if (newest && Date.now() - newestMtime < 15 * 60 * 1000) transcriptPath = newest;
    } catch {}
  }

  if (transcriptPath && fs.existsSync(transcriptPath)) {
    // 1. Record step metrics into zero-cost offline SQLite token ledger
    try {
      const { Helix2TokenMonitor } = await import(path.join(srcDir, 'helix2-token-monitor.mjs'));
      const monitor = new Helix2TokenMonitor();
      try {
        monitor.recordStepMetrics({
          transcriptPath,
          conversationId,
          modelName: input.modelName || null
        });
      } finally {
        monitor.close();
      }
    } catch {}

    // 2. Automated disk transcript compaction & chunk sync (conservative thresholds)
    try {
      const { Helix2TranscriptShaper } = await import(path.join(srcDir, 'helix2-transcript-shaper.mjs'));
      const shaper = new Helix2TranscriptShaper({
        maxUncompactedBytes: 64 * 1024,
        retainRecentSteps: 6,
        archiveThresholdLines: 20
      });
      if (shaper.needsShaping(transcriptPath)) {
        shaper.shapeTranscript({ transcriptPath });
      }
    } catch {}
  }

  process.stdout.write(JSON.stringify({ decision: 'allow' }));
}

main().catch(() => {
  process.stdout.write(JSON.stringify({ decision: 'allow' }));
});

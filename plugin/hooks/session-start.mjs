#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const candidateSrcDirs = [
  path.resolve(currentDir, '../src'),
  path.resolve(currentDir, '../../src')
];
const srcDir = candidateSrcDirs.find(d => fs.existsSync(path.join(d, 'helix2-token-monitor.mjs'))) || candidateSrcDirs[0];

/**
 * Helix SessionStart Hook
 *
 * Initializes HELIX SQLite memory/token tables and shapes oversized persisted transcripts.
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
    process.stdout.write(JSON.stringify({}));
    return;
  }

  const transcriptPath = input.transcriptPath;

  try {
    const { Helix2TokenMonitor } = await import(path.join(srcDir, 'helix2-token-monitor.mjs'));
    const monitor = new Helix2TokenMonitor();
    monitor.close();
  } catch {}

  // Auto-recover local Helix daemon across Mac reboots (0.05ms pid check when already alive)
  if (!process.env.HELIX_HOME && !process.env.HELIX_SKIP_DAEMON_AUTOSTART) {
    try {
      const helixDir = path.join(os.homedir(), '.helix');
      const epPath = path.join(helixDir, 'endpoint.json');
      let alive = false;
      if (fs.existsSync(epPath)) {
        try {
          const ep = JSON.parse(fs.readFileSync(epPath, 'utf8'));
          if (ep?.pid) {
            process.kill(ep.pid, 0);
            alive = true;
          }
        } catch {}
      }
      if (!alive) {
        const lockDir = path.join(helixDir, 'service.lock');
        try { fs.rmdirSync(lockDir); } catch {}
        const entryCandidates = [
          path.resolve(currentDir, '../bin/helix.mjs'),
          path.resolve(currentDir, '../../bin/helix.mjs')
        ];
        const helixCli = entryCandidates.find(p => fs.existsSync(p));
        if (helixCli) {
          const child = spawn(process.execPath, [helixCli, 'serve'], {
            detached: true,
            stdio: 'ignore',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
          });
          child.unref();
        }
      }
    } catch {}
  }

  if (transcriptPath && fs.existsSync(transcriptPath)) {
    try {
      const { Helix2TranscriptShaper } = await import(path.join(srcDir, 'helix2-transcript-shaper.mjs'));
      const shaper = new Helix2TranscriptShaper({
        maxUncompactedBytes: 64 * 1024,
        retainRecentSteps: 6,
        archiveThresholdLines: 20
      });
      if (shaper.needsShaping(transcriptPath)) {
        await shaper.shapeTranscript({ transcriptPath });
      }
    } catch {}
  }

  process.stdout.write(JSON.stringify({}));
}

main().catch(() => {
  process.stdout.write(JSON.stringify({}));
});

#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STATE_DIR } from '../src/paths.mjs';

const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const KEEP_EDGE_BYTES = 64 * 1024;
const CMD_DEDUP_MIN_BYTES = 420;
const CMD_DEDUP_TTL_MS = 10 * 60 * 1000;

function safeConvId(raw) {
  return String(raw || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

function loadLeanConfig() {
  const opts = { useRtk: true };
  try {
    const cfgPath = path.join(STATE_DIR, 'config.json');
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (cfg && cfg.leanSwitch && typeof cfg.leanSwitch === 'object') {
        const ls = cfg.leanSwitch;
        if (typeof ls.enabled === 'boolean') opts.enabled = ls.enabled;
        if (typeof ls.useRtk === 'boolean') opts.useRtk = ls.useRtk;
        if (typeof ls.minSavedBytes === 'number') opts.minSavedBytes = ls.minSavedBytes;
        if (typeof ls.opsMinSavedBytes === 'number') opts.opsMinSavedBytes = ls.opsMinSavedBytes;
        if (typeof ls.genericMinSavedBytes === 'number') opts.genericMinSavedBytes = ls.genericMinSavedBytes;
        if (typeof ls.genericMinLines === 'number') opts.genericMinLines = ls.genericMinLines;
      }
    }
  } catch {}
  return opts;
}

function parseArgs(argv) {
  let b64 = null;
  let conversationId = process.env.CONVERSATION_ID || process.env.ANTIGRAVITY_CONVERSATION_ID || 'default';
  let cwd = process.cwd();
  let legacyStart = -1;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      legacyStart = i + 1;
      break;
    } else if (arg === '--b64' && i + 1 < argv.length) {
      b64 = argv[++i];
    } else if (arg === '--conv' && i + 1 < argv.length) {
      conversationId = argv[++i];
    } else if (arg === '--cwd' && i + 1 < argv.length) {
      cwd = argv[++i];
    }
  }

  let fullCmd = '';
  if (b64 !== null) {
    fullCmd = Buffer.from(b64, 'base64').toString('utf8');
  } else if (legacyStart !== -1) {
    fullCmd = argv.slice(legacyStart).join(' ');
  } else {
    fullCmd = argv.join(' ');
  }

  return { fullCmd: fullCmd.trim(), conversationId, cwd };
}

function findPriorIdenticalOutput(safeConv, sha256, exitCode) {
  try {
    const f = path.join(STATE_DIR, 'cache', `cmd_out_${safeConv}.json`);
    if (!fs.existsSync(f)) return null;
    const entries = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!Array.isArray(entries)) return null;
    const now = Date.now();
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e && e.sha256 === sha256 && e.exitCode === exitCode && (now - (e.at || 0)) <= CMD_DEDUP_TTL_MS) {
        return e;
      }
    }
  } catch {}
  return null;
}

function recordCommandOutputHash(safeConv, entry) {
  try {
    const cacheDir = path.join(STATE_DIR, 'cache');
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const f = path.join(cacheDir, `cmd_out_${safeConv}.json`);
    let entries = [];
    if (fs.existsSync(f)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (Array.isArray(parsed)) entries = parsed;
      } catch {}
    }
    entries.push(entry);
    fs.writeFileSync(f, JSON.stringify(entries.slice(-20)), { mode: 0o600 });
  } catch {}
}

class BoundedBuffer {
  constructor(limit = MAX_CAPTURE_BYTES, edge = KEEP_EDGE_BYTES) {
    this.limit = limit;
    this.edge = edge;
    this.totalBytes = 0;
    this.overflowed = false;
    this.chunks = [];
    this.head = null;
    this.tailChunks = [];
    this.tailBytes = 0;
  }

  push(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    this.totalBytes += buf.length;
    if (!this.overflowed) {
      if (this.totalBytes <= this.limit) {
        this.chunks.push(buf);
        return;
      }
      const joined = Buffer.concat([...this.chunks, buf]);
      this.head = joined.subarray(0, this.edge);
      const tailSlice = joined.subarray(Math.max(this.edge, joined.length - this.edge));
      this.tailChunks = [tailSlice];
      this.tailBytes = tailSlice.length;
      this.chunks = [];
      this.overflowed = true;
      return;
    }

    this.tailChunks.push(buf);
    this.tailBytes += buf.length;
    if (this.tailBytes > this.edge * 2) {
      const merged = Buffer.concat(this.tailChunks);
      this.tailChunks = [merged.subarray(merged.length - this.edge)];
      this.tailBytes = this.edge;
    }
  }

  toString() {
    if (!this.overflowed) {
      return Buffer.concat(this.chunks).toString('utf8');
    }
    const tail = Buffer.concat(this.tailChunks);
    const keptTail = tail.subarray(Math.max(0, tail.length - this.edge));
    return (
      this.head.toString('utf8') +
      `\n[... ${this.totalBytes} total bytes exceeded 4MB capture cap; middle omitted ...]\n` +
      keptTail.toString('utf8')
    );
  }
}

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const { fullCmd, conversationId, cwd } = parseArgs(process.argv.slice(2));
const safeConv = safeConvId(conversationId);

if (!fullCmd) {
  process.exit(1);
}

// Check single-pass reassurance guard before spawning tests on a clean verified commit
let specWorker = null;
try {
  const { Helix2SpeculativeWorker } = await import(path.resolve(currentDir, '../src/helix2-speculative-worker.mjs'));
  specWorker = new Helix2SpeculativeWorker();
  const guard = specWorker.checkReassuranceGuard(fullCmd, cwd);
  if (guard && guard.block && guard.receipt) {
    process.stdout.write(guard.receipt + '\n');
    try {
      const { Helix2TokenMonitor } = await import(path.resolve(currentDir, '../src/helix2-token-monitor.mjs'));
      const mon = new Helix2TokenMonitor();
      mon.recordToolSavings({
        conversationId,
        toolName: 'run_command',
        category: 'reassurance-skip',
        rawBytes: 8192,
        shapedBytes: Buffer.byteLength(guard.receipt, 'utf8'),
        detail: fullCmd.slice(0, 80)
      });
      mon.close();
    } catch {}
    process.exit(0);
  }
} catch {}

const shellChoice = process.platform === 'win32' ? true : (process.env.SHELL || '/bin/zsh');
const child = spawn(fullCmd, { shell: shellChoice, cwd, stdio: ['inherit', 'pipe', 'pipe'] });
const outCap = new BoundedBuffer();
const errCap = new BoundedBuffer();

child.stdout.on('data', d => outCap.push(d));
child.stderr.on('data', d => errCap.push(d));

child.on('close', async (code) => {
  const exitCode = code ?? 0;
  const stdoutStr = outCap.toString();
  const stderrStr = errCap.toString();
  const combined = (stdoutStr + (stderrStr ? '\n' + stderrStr : '')).trim();

  if (exitCode === 0 && specWorker) {
    try { specWorker.recordVerifiedPass(fullCmd, cwd, 0); } catch {}
  }

  if (!combined) {
    process.exit(exitCode);
  }

  try {
    const { HelixLeanSwitch, stripAnsi } = await import(path.resolve(currentDir, '../src/helix-lean-switch.mjs'));
    const rawBytes = Buffer.byteLength(combined, 'utf8');
    const outSha = createHash('sha256').update(`${exitCode}:${stripAnsi(combined)}`, 'utf8').digest('hex');

    // Cross-command identical-output deduplication (within same conversation, >= 420B)
    if (safeConv !== 'default' && rawBytes >= CMD_DEDUP_MIN_BYTES) {
      const prior = findPriorIdenticalOutput(safeConv, outSha, exitCode);
      if (prior) {
        const handleNote = prior.handle && prior.handle !== 'archive-unavailable'
          ? `; raw: helix raw ${prior.handle}`
          : '';
        const dedupLine = `[HELIX Identical Output: exit:${exitCode} (${rawBytes}B) byte-identical to earlier "${prior.cmd}" (sha256:${outSha.slice(0, 12)})${handleNote}]`;
        const dedupBytes = Buffer.byteLength(dedupLine, 'utf8');
        if (dedupBytes < rawBytes) {
          process.stdout.write(dedupLine + '\n');
          try {
            const { Helix2TokenMonitor } = await import(path.resolve(currentDir, '../src/helix2-token-monitor.mjs'));
            const mon = new Helix2TokenMonitor();
            mon.recordToolSavings({
              conversationId,
              toolName: 'run_command',
              category: 'output-dedup',
              rawBytes,
              shapedBytes: dedupBytes,
              detail: fullCmd.slice(0, 80)
            });
            mon.close();
          } catch {}
          process.exit(exitCode);
        }
      }
    }

    const lean = new HelixLeanSwitch(loadLeanConfig());
    const shaped = lean.shapeCommandOutput(combined, { command: fullCmd, exitCode, toolName: 'run_command', cwd });
    process.stdout.write((shaped.output || combined) + '\n');

    if (safeConv !== 'default' && rawBytes >= CMD_DEDUP_MIN_BYTES) {
      recordCommandOutputHash(safeConv, {
        sha256: outSha,
        exitCode,
        cmd: fullCmd.replace(/\s+/g, ' ').slice(0, 48),
        handle: shaped.receipt || null,
        rawBytes,
        at: Date.now()
      });
    }

    if (shaped.savedBytes > 0) {
      try {
        const { Helix2TokenMonitor } = await import(path.resolve(currentDir, '../src/helix2-token-monitor.mjs'));
        const mon = new Helix2TokenMonitor();
        mon.recordToolSavings({
          conversationId,
          toolName: 'run_command',
          category: shaped.category || 'generic',
          rawBytes: shaped.rawBytes,
          shapedBytes: shaped.shapedBytes,
          detail: fullCmd.slice(0, 80)
        });
        mon.close();
      } catch {}
    }
  } catch {
    process.stdout.write(combined + '\n');
  }
  process.exit(exitCode);
});

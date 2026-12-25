import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {STATE_DIR} from './paths.mjs';

const CANDIDATE_RTK_PATHS = ['/opt/homebrew/bin/rtk', '/usr/local/bin/rtk'];

export function resolveRtkExecutable(preferred = process.env.HELIX_RTK_PATH) {
  if (preferred && typeof preferred === 'string') {
    return preferred;
  }
  for (const cand of CANDIDATE_RTK_PATHS) {
    try {
      if (fs.existsSync(cand)) return cand;
    } catch {}
  }
  return 'rtk';
}

export function rtkStatus({executable = resolveRtkExecutable(), run = spawnSync} = {}) {
  const result = run(executable, ['--version'], {encoding: 'utf8', timeout: 1000, maxBuffer: 2000, windowsHide: true});
  const version = result.status === 0 ? (result.stdout || '').trim().match(/^rtk\s+([0-9]+\.[0-9]+\.[0-9]+)$/)?.[1] : null;
  return {available: !!version, version: version || null, executable, execution: 'optional; native commands remain available', background_model_calls: 0};
}

export function probeRtkCapabilities({
  cacheDir = path.join(STATE_DIR, 'cache'),
  executable = resolveRtkExecutable(),
  run = spawnSync
} = {}) {
  if (process.env.HELIX_RTK_ENABLED === '0') {
    return {available: false, executable, version: null, telemetryConfirmedOff: false};
  }

  let mtimeMs = 0;
  try {
    if (path.isAbsolute(executable) && fs.existsSync(executable)) {
      mtimeMs = fs.statSync(executable).mtimeMs;
    }
  } catch {}

  const cacheFile = path.join(cacheDir, 'rtk_probe.json');
  try {
    if (fs.existsSync(cacheFile)) {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (
        cached &&
        cached.executable === executable &&
        cached.mtimeMs === mtimeMs &&
        (mtimeMs > 0 || Date.now() - (cached.probedAt || 0) < 3600 * 1000)
      ) {
        return cached;
      }
    }
  } catch {}

  const verRes = run(executable, ['--version'], {encoding: 'utf8', timeout: 1000, maxBuffer: 2000, windowsHide: true});
  const version = verRes.status === 0 ? (verRes.stdout || '').trim().match(/^rtk\s+([0-9]+\.[0-9]+\.[0-9]+)$/)?.[1] || null : null;
  let telemetryConfirmedOff = false;
  if (version) {
    const telRes = run(executable, ['telemetry', 'status'], {encoding: 'utf8', timeout: 1200, maxBuffer: 4000, windowsHide: true});
    telemetryConfirmedOff = telRes.status === 0 && /enabled:\s+no\b/i.test(telRes.stdout || '');
  }

  const probe = {
    available: !!version,
    executable,
    version,
    telemetryConfirmedOff,
    mtimeMs,
    probedAt: Date.now()
  };

  try {
    fs.mkdirSync(cacheDir, {recursive: true, mode: 0o700});
    fs.writeFileSync(cacheFile, JSON.stringify(probe), {mode: 0o600});
  } catch {}

  return probe;
}

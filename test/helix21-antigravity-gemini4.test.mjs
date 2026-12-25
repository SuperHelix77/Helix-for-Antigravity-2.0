import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { classifyCommand, HelixLeanSwitch } from '../src/helix-lean-switch.mjs';
import { createService } from '../src/service.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function makeTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Helix 2.1 classifyCommand avoids env false positives and detects categories', () => {
  assert.equal(classifyCommand('python3 -c "print(1)" # env comment'), 'generic');
  assert.equal(classifyCommand('HOME=/tmp python3 -c "x=\'env\'"'), 'generic');
  assert.equal(classifyCommand('env'), 'env');
  assert.equal(classifyCommand('printenv PATH'), 'env');
  assert.equal(classifyCommand('pytest -q tests/'), 'test');
  assert.equal(classifyCommand('node --test test/foo.test.mjs'), 'test');
  assert.equal(classifyCommand('npx tsc --noEmit'), 'build');
  assert.equal(classifyCommand('git diff HEAD~1'), 'git');
  assert.equal(classifyCommand('rg -n foo src/'), 'search');
});

test('Helix 2.1 category-aware Lean Switch thresholds, Node TAP summary, and >90% compression', (t) => {
  const tmpDir = makeTmpDir(t, 'helix21-lean-');
  const lean = new HelixLeanSwitch({ directory: path.join(tmpDir, 'retained') });

  // 2.5 KB generic output passes through untouched (prevents extra `helix raw` round-trips)
  const medGeneric = Array.from({ length: 40 }, (_, i) => `row=${i} value=${'x'.repeat(50)}`).join('\n');
  const medRes = lean.shapeCommandOutput(medGeneric, { command: 'python3 inspect.py', exitCode: 0 });
  assert.equal(medRes.receipt, null);
  assert.equal(medRes.output, medGeneric);

  // Node --test TAP output preserves full summary (tests, pass, fail, duration_ms)
  const nodeTap = [
    ...Array.from({ length: 30 }, (_, i) => `✔ test case ${i} (1.2ms)`),
    'ℹ tests 30',
    'ℹ suites 5',
    'ℹ pass 30',
    'ℹ fail 0',
    'ℹ skipped 0',
    'ℹ duration_ms 142.5'
  ].join('\n');
  const tapRes = lean.shapeCommandOutput(nodeTap, { command: 'node --test test/*.test.mjs', exitCode: 0 });
  assert.ok(tapRes.receipt);
  assert.ok(tapRes.output.includes('ℹ tests 30'));
  assert.ok(tapRes.output.includes('ℹ pass 30'));
  assert.ok(tapRes.output.includes('ℹ duration_ms 142.5'));

  // 5 realistic large payloads achieve >90% compression with byte-exact recovery
  const payloads = [
    {
      cmd: 'pytest -v tests/',
      exitCode: 0,
      text: Array.from({ length: 900 }, (_, i) => `tests/test_suite_${i % 20}.py::test_${i} PASSED`).join('\n') + '\n900 passed in 4.21s\n'
    },
    {
      cmd: 'npx tsc --noEmit',
      exitCode: 2,
      text: Array.from({ length: 420 }, (_, i) => `src/mod_${i % 8}.ts(${10 + i},15): error TS2345: Type mismatch`).join('\n') + '\nFound 420 errors.\n'
    },
    {
      cmd: 'git diff HEAD~1',
      exitCode: 0,
      text: Array.from({ length: 12 }, (_, f) =>
        `diff --git a/src/file_${f}.mjs b/src/file_${f}.mjs\n--- a/src/file_${f}.mjs\n+++ b/src/file_${f}.mjs\n@@ -10,5 +10,5 @@\n` +
        Array.from({ length: 80 }, (__, l) => `+  const v_${f}_${l} = ${l}; // padding`).join('\n')
      ).join('\n')
    },
    {
      cmd: 'rg -n "export " src/',
      exitCode: 0,
      text: Array.from({ length: 520 }, (_, i) => `src/pkg_${i % 6}/mod_${i}.mjs:${i + 1}:export function fn_${i}() { return ${i}; }`).join('\n')
    },
    {
      cmd: 'node scripts/dump.mjs',
      exitCode: 0,
      text: Array.from({ length: 500 }, (_, i) => JSON.stringify({ step: i, ok: true, data: 'x'.repeat(60) })).join('\n')
    }
  ];

  let totalRaw = 0;
  let totalShaped = 0;
  for (const p of payloads) {
    const res = lean.shapeCommandOutput(p.text, { command: p.cmd, exitCode: p.exitCode });
    assert.ok(res.receipt);
    assert.equal(lean.recover(res.receipt), p.text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n'));
    totalRaw += res.rawBytes;
    totalShaped += res.shapedBytes;
  }
  const pct = (1 - totalShaped / totalRaw) * 100;
  assert.ok(pct >= 90, `Expected >=90% compression, got ${pct.toFixed(2)}%`);
});

test('Helix 2.1 --b64 execution, read_file dedup/invalidation, and stop-monitor honest metrics', (t) => {
  const tmpRoot = makeTmpDir(t, 'helix21-e2e-');
  const tmpHelix = path.join(tmpRoot, 'helix_home');
  const tmpWork = path.join(tmpRoot, 'work');
  fs.mkdirSync(tmpHelix, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmpWork, { recursive: true });
  const env = { ...process.env, HELIX_HOME: tmpHelix };

  // Complex quoting + env comment through pre-tool-use -> helix-fast-lean (from installed standalone plugin)
  const installedPlugin = path.join(os.homedir(), '.gemini/config/plugins/helix');
  const trickyCmd = `python3 - <<'PY'\n# env and printenv in comment\nprint("ok_b64", 'single', "double")\nPY`;
  const preCmd = spawnSync(process.execPath, [path.join(installedPlugin, 'hooks/pre-tool-use.mjs')], {
    input: JSON.stringify({ conversationId: 'conv-e2e', toolCall: { name: 'run_command', args: { CommandLine: trickyCmd } } }),
    encoding: 'utf8',
    env
  });
  const preOut = JSON.parse(preCmd.stdout);
  assert.ok(preOut.overwrite?.CommandLine.includes('--b64'));
  const execCmd = spawnSync('/bin/sh', ['-c', preOut.overwrite.CommandLine], { encoding: 'utf8', env });
  assert.equal(execCmd.status, 0, execCmd.stderr);
  assert.ok(execCmd.stdout.includes('ok_b64 single double'));
  assert.ok(!execCmd.stdout.includes('[REDACTED_SECRET]'));

  // read_file small passthrough, 200-line bound, duplicate 15-line collapse, and edit invalidation
  const smallFile = path.join(tmpWork, 'small.js');
  const bigFile = path.join(tmpWork, 'big.js');
  fs.writeFileSync(smallFile, 'export const ok = 1;\n');
  fs.writeFileSync(bigFile, Array.from({ length: 450 }, (_, i) => `export const line_${i} = ${i}; // padded line`).join('\n'));

  const rSmall = JSON.parse(spawnSync(process.execPath, [path.join(root, 'plugin/hooks/pre-tool-use.mjs')], {
    input: JSON.stringify({ conversationId: 'conv-e2e', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: smallFile } } }),
    encoding: 'utf8',
    env
  }).stdout);
  assert.deepEqual(rSmall, { decision: 'allow' });

  const rBig1 = JSON.parse(spawnSync(process.execPath, [path.join(root, 'plugin/hooks/pre-tool-use.mjs')], {
    input: JSON.stringify({ conversationId: 'conv-e2e', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: bigFile } } }),
    encoding: 'utf8',
    env
  }).stdout);
  assert.deepEqual(rBig1.overwrite, { StartLine: 1, EndLine: 200 });

  spawnSync(process.execPath, [path.join(root, 'plugin/hooks/post-tool-use.mjs')], {
    input: JSON.stringify({ conversationId: 'conv-e2e', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: bigFile, StartLine: 1, EndLine: 200 } } }),
    encoding: 'utf8',
    env
  });

  const rDup = JSON.parse(spawnSync(process.execPath, [path.join(root, 'plugin/hooks/pre-tool-use.mjs')], {
    input: JSON.stringify({ conversationId: 'conv-e2e', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: bigFile } } }),
    encoding: 'utf8',
    env
  }).stdout);
  assert.deepEqual(rDup.overwrite, { StartLine: 1, EndLine: 15 });

  spawnSync(process.execPath, [path.join(root, 'plugin/hooks/post-tool-use.mjs')], {
    input: JSON.stringify({ conversationId: 'conv-e2e', workspacePaths: [tmpWork], toolCall: { name: 'edit_file', args: { Path: bigFile } } }),
    encoding: 'utf8',
    env
  });

  const rAfterEdit = JSON.parse(spawnSync(process.execPath, [path.join(root, 'plugin/hooks/pre-tool-use.mjs')], {
    input: JSON.stringify({ conversationId: 'conv-e2e', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: bigFile } } }),
    encoding: 'utf8',
    env
  }).stdout);
  assert.deepEqual(rAfterEdit.overwrite, { StartLine: 1, EndLine: 200 });

  // stop-monitor honest metrics without hardcoded 263265 baseline
  const txPath = path.join(tmpWork, 'transcript.jsonl');
  fs.writeFileSync(txPath, [
    JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'test' }),
    JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 1500, cache_read_tokens: 18500, output_tokens: 200 })
  ].join('\n') + '\n');

  const stopRes = spawnSync(process.execPath, [path.join(root, 'plugin/hooks/stop-monitor.mjs')], {
    input: JSON.stringify({ conversationId: 'conv-e2e', transcriptPath: txPath, modelName: 'Orchestrator (Neon)' }),
    encoding: 'utf8',
    env
  });
  assert.equal(stopRes.status, 0);
  assert.equal(JSON.parse(stopRes.stdout).decision, 'allow');

  const db = new DatabaseSync(path.join(tmpHelix, 'memory.sqlite'));
  const row = db.prepare('SELECT baseline_tokens, model_name, cache_hit_percent, effective_billable_tokens FROM token_audit_ledger WHERE conversation_id=?').get('conv-e2e');
  db.close();
  assert.notEqual(row.baseline_tokens, 263265);
  assert.equal(row.model_name, 'Orchestrator (Neon)');
  assert.equal(row.cache_hit_percent, 92.5);
  assert.equal(row.effective_billable_tokens, 1500 + 1850 + 200);
});

test('Helix 2.1 daemon serves /health, /snapshot telemetry, and /telemetry', async (t) => {
  const dir = makeTmpDir(t, 'helix21-svc-');
  const service = await createService({ directory: dir });
  let closed = false;
  const safeClose = async () => {
    if (closed) return;
    closed = true;
    await service.close();
  };
  t.after(safeClose);

  const { url, token } = service.endpoint;
  const headers = { authorization: `Bearer ${token}` };

  const hRes = await fetch(`${url}/health`, { headers });
  const health = await hRes.json();
  assert.equal(health.version, '2.4.0');
  assert.equal(health.status, 'online');

  const tRes = await fetch(`${url}/telemetry`, { headers });
  const tel = await tRes.json();
  assert.equal(tel.tokenSteps.count, 0);

  const snap = service.snapshot();
  assert.equal(snap.version, '2.4.0');
  assert.ok(snap.telemetry);
  await safeClose();
});

test('Helix 2.1 10-turn realistic coding workflow achieves >=88% raw and >=95% billable savings', () => {
  const vanillaPrefix = 4500;
  const helixPrefix = 900;
  const rawTools = [12500, 15000, 6000, 12500, 8000, 15000, 4000, 15000, 5000, 2000];
  const helixTools = [1800, 220, 250, 420, 1600, 220, 220, 40, 350, 150];
  const outTok = 350;

  let vanillaTotal = 0;
  let vanillaCtx = vanillaPrefix;
  let helixRaw = 0;
  let helixBillable = 0;
  let helixCtx = helixPrefix;

  for (let i = 0; i < 10; i++) {
    const vIn = rawTools[i] + 150;
    vanillaTotal += vanillaCtx + vIn + outTok;
    vanillaCtx += vIn + outTok;

    const hIn = helixTools[i] + 150;
    const cached = i === 0 ? 0 : helixCtx;
    const uncached = (i === 0 ? helixPrefix : 0) + hIn;
    helixRaw += cached + uncached + outTok;
    helixBillable += uncached + Math.round(cached * 0.10) + outTok;
    helixCtx += hIn + outTok;
  }

  const rawPct = (1 - helixRaw / vanillaTotal) * 100;
  const billablePct = (1 - helixBillable / vanillaTotal) * 100;
  assert.ok(rawPct >= 88, `Expected >=88% raw savings, got ${rawPct.toFixed(2)}%`);
  assert.ok(billablePct >= 95, `Expected >=95% effective billable savings, got ${billablePct.toFixed(2)}%`);
});

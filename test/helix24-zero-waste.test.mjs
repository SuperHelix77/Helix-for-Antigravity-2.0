import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tightenCommandFlags } from '../src/helix-command-tightener.mjs';
import { HelixLeanSwitch } from '../src/helix-lean-switch.mjs';
import { Helix2ContextSharpener } from '../src/helix2-context-sharpener.mjs';
import { Helix2SpeculativePreAnalyzer } from '../src/helix2-speculative-pre-analyzer.mjs';
import { Helix2TranscriptShaper } from '../src/helix2-transcript-shaper.mjs';
import { DeterministicMemory } from '../src/memory.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function makeTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('v2.4 Opt 1: Sliding-window read_file overlap & contained-subrange trimming (100% C & JS parity, zero lines lost)', (t) => {
  const tmpRoot = makeTmpDir(t, 'helix24-overlap-');
  const tmpHelix = path.join(tmpRoot, 'helix_home');
  const tmpWork = path.join(tmpRoot, 'work');
  fs.mkdirSync(tmpHelix, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmpWork, { recursive: true });
  const env = { ...process.env, HELIX_HOME: tmpHelix };

  const tmpCBin = path.join(tmpRoot, 'pre_tool_use_v24');
  const ccRes = spawnSync('cc', ['-O3', '-Wall', '-Wextra', '-o', tmpCBin, path.join(root, 'bin/pre_tool_use.c')], { encoding: 'utf8' });
  assert.equal(ccRes.status, 0, ccRes.stderr);
  assert.equal(ccRes.stderr.trim(), '', 'zero C compiler warnings');

  const jsPre = path.join(root, 'plugin/hooks/pre-tool-use.mjs');
  const postHook = path.join(root, 'plugin/hooks/post-tool-use.mjs');
  const runC = (payload) => JSON.parse(spawnSync(tmpCBin, [], { input: JSON.stringify(payload), encoding: 'utf8', env }).stdout);
  const runJS = (payload) => JSON.parse(spawnSync(process.execPath, [jsPre], { input: JSON.stringify(payload), encoding: 'utf8', env }).stdout);

  const srcFile = path.join(tmpWork, 'engine.ts');
  fs.writeFileSync(srcFile, Array.from({ length: 420 }, (_, i) => `export const slot_${i} = ${i}; // line payload`).join('\n') + '\n');

  // Record prior read of lines 1..200
  spawnSync(process.execPath, [postHook], {
    input: JSON.stringify({ conversationId: 'ov1', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: srcFile, StartLine: 1, EndLine: 200 } } }),
    encoding: 'utf8',
    env
  });

  // A. Forward sliding-window overlap: 140..340 -> trimmed to 201..340 (61 duplicate lines eliminated, 0 lines lost!)
  const fwdReq = { conversationId: 'ov1', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: srcFile, StartLine: 140, EndLine: 340 } } };
  assert.deepEqual(runC(fwdReq), { decision: 'allow', overwrite: { StartLine: 201, EndLine: 340 } });
  assert.deepEqual(runJS(fwdReq), runC(fwdReq));

  // B. Contained subrange: 30..120 -> already 100% inside 1..200 -> collapsed to 30..44 (15-line anchor)
  const subReq = { conversationId: 'ov1', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: srcFile, StartLine: 30, EndLine: 120 } } };
  assert.deepEqual(runC(subReq), { decision: 'allow', overwrite: { StartLine: 30, EndLine: 44 } });
  assert.deepEqual(runJS(subReq), runC(subReq));

  // C. Backward sliding-window overlap: record 100..250 on file2, then request 1..140 -> trimmed to 1..99
  const srcFile2 = path.join(tmpWork, 'router.ts');
  fs.writeFileSync(srcFile2, Array.from({ length: 320 }, (_, i) => `export const route_${i} = ${i}; // line payload`).join('\n') + '\n');
  spawnSync(process.execPath, [postHook], {
    input: JSON.stringify({ conversationId: 'ov1', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: srcFile2, StartLine: 100, EndLine: 250 } } }),
    encoding: 'utf8',
    env
  });
  const bwdReq = { conversationId: 'ov1', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: srcFile2, StartLine: 1, EndLine: 140 } } };
  assert.deepEqual(runC(bwdReq), { decision: 'allow', overwrite: { StartLine: 1, EndLine: 99 } });
  assert.deepEqual(runJS(bwdReq), runC(bwdReq));
});

test('v2.4 Opt 2: Expanded flag tightening (pytest, cargo, npm install), cross-command output dedup, and cat <code_file> AST skeletons', (t) => {
  const tmpRoot = makeTmpDir(t, 'helix24-cmd-');
  const tmpHelix = path.join(tmpRoot, 'helix_home');
  fs.mkdirSync(tmpHelix, { recursive: true, mode: 0o700 });
  const env = { ...process.env, HELIX_HOME: tmpHelix };

  // Flag tightening parity between JS and C
  assert.equal(tightenCommandFlags('pytest'), 'pytest -q --tb=short');
  assert.equal(tightenCommandFlags('pytest tests/unit'), 'pytest -q --tb=short tests/unit');
  assert.equal(tightenCommandFlags('pytest -vv tests/unit'), 'pytest -vv tests/unit');
  assert.equal(tightenCommandFlags('cargo test --lib'), 'cargo test --lib --color never');
  assert.equal(tightenCommandFlags('npm install'), 'npm install --no-fund --no-audit --no-progress');
  assert.equal(tightenCommandFlags('npm ci'), 'npm ci --no-fund --no-audit --no-progress');

  const tmpCBin = path.join(tmpRoot, 'pre_tool_use_flags');
  spawnSync('cc', ['-O3', '-Wall', '-Wextra', '-o', tmpCBin, path.join(root, 'bin/pre_tool_use.c')]);
  for (const sample of ['pytest tests/unit', 'cargo test --lib', 'npm install', 'git status']) {
    const cRes = JSON.parse(spawnSync(tmpCBin, [], {
      input: JSON.stringify({ conversationId: 'cf1', toolCall: { name: 'run_command', args: { CommandLine: sample } } }),
      encoding: 'utf8',
      env
    }).stdout);
    const b64 = cRes.overwrite.CommandLine.match(/--b64\s+"([^"]+)"/)[1];
    assert.equal(Buffer.from(b64, 'base64').toString('utf8'), tightenCommandFlags(sample));
  }

  // Cross-command byte-exact output deduplication in helix-fast-lean.mjs
  const runner = path.join(root, 'bin/helix-fast-lean.mjs');
  const statusScript = path.join(tmpRoot, 'emit_status.py');
  fs.writeFileSync(statusScript, 'print("\\n".join([f"worker_{i}: healthy latency=1.2ms queue=0" for i in range(30)]))\n');
  const cmdB64 = Buffer.from(`python3 "${statusScript}"`, 'utf8').toString('base64');

  const run1 = spawnSync(process.execPath, [runner, '--b64', cmdB64, '--conv', 'dedup_conv'], { encoding: 'utf8', env });
  assert.equal(run1.status, 0);
  assert.ok(run1.stdout.includes('worker_0: healthy'));

  const run2 = spawnSync(process.execPath, [runner, '--b64', cmdB64, '--conv', 'dedup_conv'], { encoding: 'utf8', env });
  assert.equal(run2.status, 0);
  assert.ok(run2.stdout.includes('[HELIX Identical Output: exit:0'));
  assert.ok(Buffer.byteLength(run2.stdout, 'utf8') < Buffer.byteLength(run1.stdout, 'utf8') * 0.25, 'second identical output must shrink >75%');

  // Shell `cat <large_code_file>` emits structural AST Skeleton instead of blind head/tail truncation
  const largePy = path.join(tmpRoot, 'pipeline_core.py');
  const pyBody = Array.from({ length: 12 }, (_, idx) =>
    `def transform_stage_${idx}(batch):\n` +
    Array.from({ length: 18 }, (__, k) => `    step_${k} = batch + ${k}  # stage computation`).join('\n') +
    '\n    return step_0\n'
  ).join('\n');
  fs.writeFileSync(largePy, pyBody);

  const lean = new HelixLeanSwitch({ directory: path.join(tmpHelix, 'retained') });
  const catShaped = lean.shapeCommandOutput(pyBody, {
    command: `cat "${largePy}"`,
    exitCode: 0,
    cwd: tmpRoot
  });
  assert.ok(catShaped.receipt);
  assert.ok(catShaped.output.includes('[cat+skeleton]'));
  assert.ok(catShaped.output.includes('[File Skeleton: pipeline_core.py'));
  assert.ok(catShaped.output.includes('def transform_stage_7(batch)'));
  assert.equal(lean.recover(catShaped.receipt), pyBody);
});

test('v2.4 Opt 3: Zero duplicate AST injection, per-turn git diff delta gate, echo-free memory, semantic transcript anchors, and prefix diet', async (t) => {
  const tmpDir = makeTmpDir(t, 'helix24-sharp-');
  const stateDir = path.join(tmpDir, 'state');
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

  execFileSync('git', ['init'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'Helix'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'helix@example.com'], { cwd: repoDir });

  fs.writeFileSync(path.join(repoDir, 'src/scheduler.ts'), [
    'export class TaskScheduler {',
    '  public dispatchBatch(limit: number): number {',
    '    return limit * 2;',
    '  }',
    '}'
  ].join('\n') + '\n');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

  // Dirty the working tree
  fs.appendFileSync(path.join(repoDir, 'src/scheduler.ts'), '// dirty working tree edit\n');

  const mem = new DeterministicMemory(stateDir);
  t.after(() => mem.close());
  // Seed a noisy echo fragment like "And no intelligence loss."
  mem.put({
    project: 'helix',
    task: 't1',
    title: 'Directive: And no intelligence loss.',
    body: 'And no intelligence loss.',
    kind: 'decision'
  });

  const preAnalyzer = new Helix2SpeculativePreAnalyzer({ maxDiffLines: 14, stateDir });
  const sharpener = new Helix2ContextSharpener({ memory: mem, stateDir, preAnalyzer });

  // 1. Echo-suppression gate blocks "And no intelligence loss." when user says "even more savings, no intelligence loss"
  const echoed = sharpener.retrieveSharpContext({
    workspaceDir: repoDir,
    conversationId: 'conv-echo',
    userPrompt: 'even more savings, no intelligence loss.'
  });
  assert.equal(echoed, '', 'echo-only fragment must not be injected back into prompt');

  // 2. Zero duplicate AST injection: mentioning src/scheduler.ts + TaskScheduler.dispatchBatch must inline AST ONCE (not twice!)
  const turn1 = sharpener.shapePreInvocation({
    workspaceDir: repoDir,
    conversationId: 'conv-dedup',
    latestUserPrompt: 'Update dispatchBatch in TaskScheduler inside src/scheduler.ts'
  });
  assert.ok(turn1.includes('[HELIX UNIVERSAL 100% AST TARGET]'));
  assert.ok(!turn1.includes('• Target Locus:'), 'PreAnalyzer must skip Target Locus when Universal AST already resolved it');
  assert.ok(turn1.includes('Pending Diff'));

  // 3. Turn 2 in same conversation with unchanged dirty git tree emits 1-line `[unchanged]` instead of repeating diff hunks
  const turn2 = sharpener.shapePreInvocation({
    workspaceDir: repoDir,
    conversationId: 'conv-dedup',
    latestUserPrompt: 'Also check edge cases in TaskScheduler.dispatchBatch'
  });
  assert.ok(turn2.includes('[unchanged]'));
  assert.ok(!turn2.includes('Pending Diff'), 'unchanged git diff must not repeat hunks on consecutive turns');

  // 4. Semantic 1-line anchor in Helix2TranscriptShaper
  const txPath = path.join(tmpDir, 'transcript.jsonl');
  const txLines = Array.from({ length: 8 }, (_, idx) => JSON.stringify({
    step_index: idx,
    type: 'GENERIC',
    content: `✔ Suite ${idx} verified 42 assertions cleanly\n` + 'verbose detail line\n'.repeat(20)
  }));
  fs.writeFileSync(txPath, txLines.join('\n') + '\n');
  const shaper = new Helix2TranscriptShaper({ retainRecentSteps: 2, archiveThresholdLines: 50 });
  shaper.shapeTranscript({ transcriptPath: txPath, retainRecentSteps: 2, archiveHistoricalTasks: false });
  const folded0 = JSON.parse(fs.readFileSync(txPath, 'utf8').trim().split('\n')[0]);
  assert.ok(folded0.content.includes('Suite 0 verified 42 assertions cleanly'));
  assert.ok(folded0.content.includes('[helix:raw]'));

  // 5. MCP schemas & rules prefix diet bounds
  const mcpDir = path.join(root, 'plugin/mcp');
  const totalMcpBytes = fs.readdirSync(mcpDir).reduce((sum, f) => sum + fs.statSync(path.join(mcpDir, f)).size, 0);
  assert.ok(totalMcpBytes < 6800, `Expected compact MCP schema bundle <6800B, got ${totalMcpBytes}B`);
  const agentsBytes = fs.statSync(path.join(root, 'plugin/rules/AGENTS.md')).size;
  assert.ok(agentsBytes < 700, `Expected ultra-dense AGENTS.md <700B, got ${agentsBytes}B`);
});

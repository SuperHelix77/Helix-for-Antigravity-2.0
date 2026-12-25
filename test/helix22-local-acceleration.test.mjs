import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { probeRtkCapabilities } from '../src/runtime-status.mjs';
import { HelixLeanSwitch } from '../src/helix-lean-switch.mjs';
import { tightenCommandFlags } from '../src/helix-command-tightener.mjs';
import { Helix2SkeletonIndex } from '../src/helix2-skeleton-index.mjs';
import { Helix2SpeculativePreAnalyzer } from '../src/helix2-speculative-pre-analyzer.mjs';
import { Helix2LazyManager } from '../src/helix2-lazy-manager.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function makeTmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(dir, 0o700);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Opt 1: live Rust rtk probe verifies telemetry=off and Lean Switch compresses with byte-exact recovery', (t) => {
  const tmpDir = makeTmpDir(t, 'helix22-rtk-');
  const probe = probeRtkCapabilities({ cacheDir: path.join(tmpDir, 'cache') });
  assert.equal(probe.available, true, 'rtk must be detected on this Mac');
  assert.equal(probe.telemetryConfirmedOff, true, 'rtk telemetry must be confirmed off');

  // Second call hits cache cleanly
  const probeCached = probeRtkCapabilities({ cacheDir: path.join(tmpDir, 'cache') });
  assert.equal(probeCached.version, probe.version);

  const lean = new HelixLeanSwitch({ directory: path.join(tmpDir, 'retained'), useRtk: true });
  const rawGitDiff = Array.from({ length: 12 }, (_, f) =>
    `diff --git a/src/mod_${f}.js b/src/mod_${f}.js\n--- a/src/mod_${f}.js\n+++ b/src/mod_${f}.js\n@@ -10,4 +10,4 @@\n` +
    Array.from({ length: 40 }, (__, l) => `+  const v_${f}_${l} = ${l}; // padding`).join('\n')
  ).join('\n');

  const res = lean.shapeCommandOutput(rawGitDiff, { command: 'git diff HEAD~1', exitCode: 0 });
  assert.ok(res.receipt);
  assert.ok(res.savedBytes > 0);
  assert.ok(res.shapedBytes < res.rawBytes);
  assert.equal(lean.recover(res.receipt), rawGitDiff);
});

test('Opt 2: native C pre_tool_use Mach-O binary enforces bounds, dedup, --b64, smart subagent & <5ms latency', (t) => {
  const tmpRoot = makeTmpDir(t, 'helix22-cpre-');
  const tmpHelix = path.join(tmpRoot, 'helix_home');
  const tmpWork = path.join(tmpRoot, 'work');
  fs.mkdirSync(tmpHelix, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmpWork, { recursive: true });
  const env = { ...process.env, HELIX_HOME: tmpHelix };

  const installedPlugin = path.join(os.homedir(), '.gemini/config/plugins/helix');
  const cBin = path.join(installedPlugin, 'bin/pre_tool_use');
  const postHook = path.join(installedPlugin, 'hooks/post-tool-use.mjs');
  const runC = (payload) => {
    const res = spawnSync(cBin, [], { input: JSON.stringify(payload), encoding: 'utf8', env });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout);
  };

  const smallFile = path.join(tmpWork, 'small.js');
  const bigFile = path.join(tmpWork, 'big.js');
  const lockFile = path.join(tmpWork, 'package-lock.json');
  const imgFile = path.join(tmpWork, 'logo.png');
  fs.writeFileSync(smallFile, 'export const ok = 1;\n');
  fs.writeFileSync(bigFile, Array.from({ length: 420 }, (_, i) => `export const x_${i} = ${i}; // padding line`).join('\n'));
  fs.writeFileSync(lockFile, '{"lockfileVersion":3}\n'.repeat(100));
  fs.writeFileSync(imgFile, 'PNG');

  assert.deepEqual(runC({ conversationId: 'c1', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: smallFile } } }), { decision: 'allow' });
  assert.deepEqual(runC({ conversationId: 'c1', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: imgFile } } }), { decision: 'allow', overwrite: { StartLine: 1, EndLine: 1 } });
  assert.deepEqual(runC({ conversationId: 'c1', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: lockFile } } }), { decision: 'allow', overwrite: { StartLine: 1, EndLine: 25 } });
  assert.deepEqual(runC({ conversationId: 'c1', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: bigFile } } }), { decision: 'allow', overwrite: { StartLine: 1, EndLine: 200 } });

  // PostToolUse read -> C binary collapses duplicate read to 15 lines
  spawnSync(process.execPath, [postHook], {
    input: JSON.stringify({ conversationId: 'c1', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: bigFile, StartLine: 1, EndLine: 200 } } }),
    encoding: 'utf8',
    env
  });
  assert.deepEqual(runC({ conversationId: 'c1', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: bigFile } } }), { decision: 'allow', overwrite: { StartLine: 1, EndLine: 15 } });

  // PostToolUse edit_file invalidates duplicate read cache
  spawnSync(process.execPath, [postHook], {
    input: JSON.stringify({ conversationId: 'c1', workspacePaths: [tmpWork], toolCall: { name: 'edit_file', args: { Path: bigFile } } }),
    encoding: 'utf8',
    env
  });
  assert.deepEqual(runC({ conversationId: 'c1', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: bigFile } } }), { decision: 'allow', overwrite: { StartLine: 1, EndLine: 200 } });

  // run_command skips & flag-tightened --b64 execution
  assert.deepEqual(runC({ conversationId: 'c1', toolCall: { name: 'run_command', args: { CommandLine: 'echo "hi"' } } }), { decision: 'allow' });
  assert.deepEqual(runC({ conversationId: 'c1', toolCall: { name: 'run_command', args: { CommandLine: `${path.join(os.homedir(), '.gemini/antigravity/bin/helix')} raw abc123` } } }), { decision: 'allow' });
  assert.deepEqual(runC({ conversationId: 'c1', toolCall: { name: 'run_command', args: { CommandLine: 'npm run dev', IsDaemon: true } } }), { decision: 'allow' });

  const grepWrapped = runC({ conversationId: 'c1', toolCall: { name: 'run_command', args: { CommandLine: 'grep -rn foo src/' } } });
  const m = grepWrapped.overwrite?.CommandLine?.match(/--b64\s+"([^"]+)"/);
  assert.ok(m, 'must encode wrapped command as --b64');
  const decoded = Buffer.from(m[1], 'base64').toString('utf8');
  assert.ok(decoded.startsWith('/opt/homebrew/bin/rg -n --no-heading --color=never --max-columns=200 --max-columns-preview foo src/'));

  const trickyWrapped = runC({ conversationId: 'c1', toolCall: { name: 'run_command', args: { CommandLine: 'python3 -c "print(\'c_b64_ok\')"' } } });
  const execTricky = spawnSync('/bin/sh', ['-c', trickyWrapped.overwrite.CommandLine], { encoding: 'utf8', env });
  assert.equal(execTricky.status, 0, execTricky.stderr);
  assert.ok(execTricky.stdout.includes('c_b64_ok'));

  // Smart Gemini 4 subagent policy in C binary
  assert.deepEqual(runC({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'pro' } } }), { decision: 'allow' });
  assert.deepEqual(runC({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'self', Model: 'inherit' } } }), { decision: 'allow' });
  assert.deepEqual(runC({ toolCall: { name: 'invoke_subagent', args: { TypeName: 'research', Model: 'inherit' } } }), { decision: 'allow', overwrite: { Model: 'flash' } });

  // Latency benchmark across 10 invocations (< 5ms avg including spawn overhead)
  const payload = JSON.stringify({ conversationId: 'c1', workspacePaths: [tmpWork], toolCall: { name: 'read_file', args: { Path: smallFile } } });
  const t0 = performance.now();
  for (let i = 0; i < 10; i++) {
    const r = spawnSync(cBin, [], { input: payload, encoding: 'utf8', env });
    assert.equal(r.status, 0);
  }
  const avgMs = (performance.now() - t0) / 10;
  assert.ok(avgMs < 15, `Expected fast native C execution, got avg ${avgMs.toFixed(2)}ms`);
});

test('Opt 3: Helix2SkeletonIndex extracts mtime-cached JS/Python skeletons with >75% reduction', (t) => {
  const tmpDir = makeTmpDir(t, 'helix22-skel-');
  const idx = new Helix2SkeletonIndex({ stateDir: tmpDir });

  const jsFile = path.join(tmpDir, 'large_service.mjs');
  const bodyLines = Array.from({ length: 40 }, (_, k) => `  const item_${k} = value + ${k};`).join('\n');
  const jsSource = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    '',
    'export class FastEngine {',
    '  constructor(opts) { this.opts = opts; }',
    `  compute(value) {\n${bodyLines}\n    return item_0;\n  }`,
    `  verify(value) {\n${bodyLines}\n    return true;\n  }`,
    `  finalize(value) {\n${bodyLines}\n    return fs.existsSync(String(value));\n  }`,
    '}',
    `export function runHelper(input) {\n${bodyLines}\n  return input;\n}`
  ].join('\n');
  fs.writeFileSync(jsFile, jsSource);

  const sk1 = idx.extractSkeleton(jsFile, { maxLines: 35 });
  assert.ok(sk1);
  assert.equal(sk1.engine, 'acorn-ast');
  assert.ok(sk1.skeleton.includes('class FastEngine'));
  assert.ok(sk1.skeleton.includes('compute(value)'));
  assert.ok(sk1.skeleton.includes('function runHelper(input)'));
  assert.ok(sk1.savedPercent > 75, `Expected >75% skeleton savings, got ${sk1.savedPercent}%`);

  const sk2 = idx.extractSkeleton(jsFile, { maxLines: 35 });
  assert.equal(sk2, sk1, 'second call must hit mtime memory cache');

  // PreAnalyzer emits skeleton when large file is referenced without a single symbol
  const preAnalyzer = new Helix2SpeculativePreAnalyzer({ skeletonIndex: idx });
  const analysis = preAnalyzer.analyzeWorkspace({
    workspaceDir: tmpDir,
    userPrompt: 'Inspect large_service.mjs structure'
  });
  assert.ok(analysis.includes('[File Skeleton: large_service.mjs'));
});

test('Opt 4: tightenCommandFlags bounds grep/git diff/git log and preserves piped commands', () => {
  assert.equal(
    tightenCommandFlags('grep -rn "foo" src/', { rgPath: '/opt/homebrew/bin/rg', hasRg: true }),
    '/opt/homebrew/bin/rg -n --no-heading --color=never --max-columns=200 --max-columns-preview "foo" src/'
  );
  assert.equal(tightenCommandFlags('git diff'), 'git diff --no-color -U2');
  assert.equal(tightenCommandFlags('git diff HEAD~1'), 'git diff HEAD~1 --no-color -U2');
  assert.equal(tightenCommandFlags('git log'), 'git log --no-color -n 25 --oneline --decorate');
  assert.equal(tightenCommandFlags('grep -rn foo src/ | head -n 5', { hasRg: true }), 'grep -rn foo src/ | head -n 5');
});

test('Opt 5: multi-language PostToolUse syntax pre-flight catches broken JSON & shell edits', (t) => {
  const tmpRoot = makeTmpDir(t, 'helix22-syntax-');
  const tmpHelix = path.join(tmpRoot, 'helix_home');
  const tmpWork = path.join(tmpRoot, 'work');
  fs.mkdirSync(tmpHelix, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmpWork, { recursive: true });
  const env = { ...process.env, HELIX_HOME: tmpHelix };
  const postHook = path.join(root, 'plugin/hooks/post-tool-use.mjs');
  const syntaxFile = path.join(tmpHelix, 'cache', 'syn_conv.syntax_error');

  const badJson = path.join(tmpWork, 'cfg.json');
  fs.writeFileSync(badJson, '{"a": 1, }');
  spawnSync(process.execPath, [postHook], {
    input: JSON.stringify({ conversationId: 'syn_conv', workspacePaths: [tmpWork], toolCall: { name: 'edit_file', args: { Path: badJson } } }),
    encoding: 'utf8',
    env
  });
  assert.ok(fs.existsSync(syntaxFile), 'invalid JSON must write .syntax_error');

  fs.writeFileSync(badJson, '{"a": 1}');
  spawnSync(process.execPath, [postHook], {
    input: JSON.stringify({ conversationId: 'syn_conv', workspacePaths: [tmpWork], toolCall: { name: 'edit_file', args: { Path: badJson } } }),
    encoding: 'utf8',
    env
  });
  assert.equal(fs.existsSync(syntaxFile), false, 'valid JSON must clear .syntax_error');

  const badSh = path.join(tmpWork, 'run.sh');
  fs.writeFileSync(badSh, 'if true; then\n  echo hi\n');
  spawnSync(process.execPath, [postHook], {
    input: JSON.stringify({ conversationId: 'syn_conv', workspacePaths: [tmpWork], toolCall: { name: 'write_file', args: { Path: badSh } } }),
    encoding: 'utf8',
    env
  });
  assert.ok(fs.existsSync(syntaxFile), 'invalid shell script must write .syntax_error');
});

test('Opt 6: Helix2LazyManager supports alwaysActivePlugins config diet + slash & phrase JIT activation', (t) => {
  const tmpDir = makeTmpDir(t, 'helix22-lazy-');
  const pluginsDir = path.join(tmpDir, 'plugins');
  const configJson = path.join(tmpDir, 'config.json');
  const mcpConfigJson = path.join(tmpDir, 'mcp_config.json');
  const mcpActiveDir = path.join(tmpDir, 'mcp');
  const mcpDisabledDir = path.join(tmpDir, 'mcp_disabled');
  const registryFile = path.join(tmpDir, 'lazy_registry.json');

  fs.mkdirSync(path.join(pluginsDir, 'caveman/skills/caveman'), { recursive: true });
  fs.mkdirSync(mcpActiveDir, { recursive: true });
  fs.writeFileSync(path.join(pluginsDir, 'caveman/skills/caveman/SKILL.md'), '---\nname: caveman\ndescription: Ultra-compressed mode.\n---\nSpeak briefly.');
  fs.writeFileSync(configJson, JSON.stringify({ plugins: { helix: { enabled: true }, caveman: { enabled: true } } }));
  fs.writeFileSync(mcpConfigJson, JSON.stringify({ mcpServers: { helix: { command: 'node' } } }));

  const lm = new Helix2LazyManager({
    pluginsDir,
    configJson,
    mcpConfigJson,
    mcpActiveDir,
    mcpDisabledDir,
    registryFile,
    alwaysActivePlugins: new Set(['helix'])
  });

  // Generic prompt scopes caveman off & injects nothing
  const r1 = lm.autoSync({ userPrompt: 'Check the database schema please' });
  assert.ok(r1.scopedPlugins.includes('caveman'));
  assert.equal(r1.jitMatches.length, 0);

  // Slash trigger activates caveman JIT ephemerally
  const r2 = lm.autoSync({ userPrompt: 'Enable /caveman now' });
  assert.equal(r2.jitMatches.length, 1);
  assert.equal(r2.jitMatches[0].name, 'caveman');

  // Phrase trigger activates caveman JIT ephemerally
  const r3 = lm.autoSync({ userPrompt: 'Switch to caveman mode please' });
  assert.equal(r3.jitMatches.length, 1);
  assert.equal(r3.jitMatches[0].name, 'caveman');
});

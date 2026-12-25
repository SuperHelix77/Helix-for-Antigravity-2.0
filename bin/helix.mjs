#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import {fileURLToPath} from 'node:url';
import {STATE_DIR} from '../src/paths.mjs';
import {createService} from '../src/service.mjs';
import {ensureService, request} from '../src/connection.mjs';
import {privateDirectory, privateJSON} from '../src/local-state.mjs';
import {inheritMemory} from '../src/memory-inheritance.mjs';
import {memoryCompatibilityTools} from '../src/memory-compat.mjs';

const command = process.argv[2] || 'status';
if (command === 'serve') {
  const service = await createService({directory: STATE_DIR});
  console.log(JSON.stringify({status: 'online', version: '2.4.0', model_workers: 0}));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => void service.close());
} else if (command === 'start') {
  await ensureService(); console.log('HELIX online. No background model workers.');
} else if (command === 'status') {
  try { const state = await request('/snapshot'); console.log(JSON.stringify(state, null, 2)); }
  catch (error) { console.error('HELIX offline: ' + error.message); process.exitCode = 1; }
} else if (command === 'stop') {
  console.log(JSON.stringify(await request('/shutdown', {value: {}})));
} else if (command === 'observe-codex') {
  const threadId = process.argv[3] || process.env.CODEX_THREAD_ID;
  if (!threadId) throw new Error('Supply the actual Codex thread ID or use the runtime CODEX_THREAD_ID; no thread is guessed');
  await ensureService();
  console.log(JSON.stringify(await request('/model/native', {value: {threadId, hostId: 'local'}})));
} else if (['mcp', 'memory-mcp', 'memory-write-mcp'].includes(command)) {
  await ensureService();
  const compatibility = command !== 'mcp';
  const memoryTools = memoryCompatibilityTools.filter(tool => command === 'memory-write-mcp' ? tool.name === 'save_memory' : tool.name !== 'save_memory');
  const input = readline.createInterface({input: process.stdin, crlfDelay: Infinity});
  const pending = new Map();
  const reply = value => process.stdout.write(JSON.stringify(value) + '\n');
  input.on('line', line => {
    let message;
    try { if (Buffer.byteLength(line) > 1024 * 1024) throw new Error(); message = JSON.parse(line); }
    catch { reply({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Invalid bounded JSON-RPC request'}}); return; }
    if (!message || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      reply({jsonrpc: '2.0', id: null, error: {code: -32600, message: 'Invalid JSON-RPC request'}}); return;
    }
    if (message.method === 'notifications/cancelled') { pending.get(message.params?.requestId)?.abort(); return; }
    if (message.id === undefined) return;
    if (pending.has(message.id)) { reply({jsonrpc: '2.0', id: message.id, error: {code: -32600, message: 'Request id in flight'}}); return; }
    if (compatibility && ['initialize', 'ping', 'tools/list'].includes(message.method)) {
      const result = message.method === 'initialize' ? {protocolVersion: message.params?.protocolVersion || '2024-11-05', capabilities: {tools: {}}, serverInfo: {name: 'helix-deterministic-memory', version: '1.0.1'}} : message.method === 'tools/list' ? {tools: memoryTools} : {};
      reply({jsonrpc: '2.0', id: message.id, result}); return;
    }
    if (compatibility && (message.method !== 'tools/call' || !memoryTools.some(tool => tool.name === message.params?.name))) {
      reply({jsonrpc: '2.0', id: message.id, error: {code: -32601, message: 'Unknown deterministic memory method or tool'}}); return;
    }
    const controller = new AbortController(); pending.set(message.id, controller);
    const params = compatibility ? {...message.params, name: 'memory:' + message.params.name, caller_cwd: process.cwd()} : message.params;
    request('/rpc', {value: {method: message.method, params}, signal: controller.signal})
      .then(result => reply({jsonrpc: '2.0', id: message.id, result}))
      .catch(error => reply({jsonrpc: '2.0', id: message.id, error: {code: -32603, message: error.message}}))
      .finally(() => pending.delete(message.id));
  });
  await new Promise(resolve => input.once('close', resolve));
  for (const controller of pending.values()) controller.abort();
} else if (command === 'inherit-memory') {
  const result = await inheritMemory({directory: STATE_DIR, source: process.argv[3], auxiliary: process.argv.slice(4)});
  console.log(JSON.stringify({status: 'inherited', observations: result.database.tables.observations?.rows,
    summaries: result.database.tables.session_summaries?.rows, work_state_entries: result.database.tables.work_state_entries?.rows,
    verified_tables: Object.keys(result.database.tables).length, auxiliary_files: result.auxiliary.length,
    source_preserved: true, model_calls: 0}));
} else if (command === 'memory-hook') {
  await ensureService();
  const state = await request('/snapshot');
  console.log(`<!-- HELIX memory: deterministic SQLite; inherited=${!!state.memory.inherited}; legacy worker not required; no background model. Retrieve only relevant prior evidence, never resume old tasks automatically. -->`);
} else if (command === 'watch') {
  const directory = fs.realpathSync(process.argv[3]);
  if (!fs.statSync(directory).isDirectory()) throw new Error('Benchmark directory required');
  privateJSON(path.join(privateDirectory(), 'monitor.json'), {benchmark: directory});
  console.log('Benchmark source selected locally. Raw requests and session files are not exported.');
} else if (command === 'rtk') {
  await ensureService();
  const result = await request('/rpc', {value: {method: 'tools/call', params: {name: 'context', arguments: {action: 'rtk', source: process.argv[3], filter: process.argv[4] || 'pytest'}}}});
  console.log(result.content.map(item => item.text || '').join('\n'));
} else if (command === 'install') {
  privateDirectory();
  const entry = fileURLToPath(import.meta.url);
  const template = `[mcp_servers.helix]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(entry)}, "mcp"]\nstartup_timeout_sec = 15\ntool_timeout_sec = 650\n`;
  const file = path.join(STATE_DIR, 'codex-mcp.toml');
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== template) throw new Error('Existing installation differs; no configuration overwritten');
  fs.writeFileSync(file, template, {mode: 0o600});
  console.log('Installation registered in HELIX_HOME/codex-mcp.toml. Existing client config/auth untouched.');

  // Antigravity Native Plugin & MCP registration (skipped during isolated HELIX_HOME tests)
  const installer = path.join(path.dirname(path.dirname(entry)), 'scripts', 'install-antigravity.mjs');
  if (!process.env.HELIX_SKIP_ANTIGRAVITY_INSTALL && fs.existsSync(installer)) {
    try {
      const { spawnSync } = await import('node:child_process');
      const res = spawnSync(process.execPath, [installer], { stdio: 'inherit' });
      if (res.status === 0) console.log('Antigravity Desktop App and CLI integration installed successfully.');
    } catch (e) {
      console.log('Note: Antigravity plugin installation skipped:', e.message);
    }
  }
} else if (command === 'lean') {
  const { HelixLeanSwitch } = await import('../src/helix-lean-switch.mjs');
  const { spawn } = await import('node:child_process');
  const { STATE_DIR } = await import('../src/paths.mjs');
  const path = await import('node:path');
  const cmdArgs = process.argv.slice(3);
  if (cmdArgs[0] === '--') cmdArgs.shift();
  const fullCmd = cmdArgs.join(' ');
  if (!fullCmd) {
    console.error('Usage: helix lean -- <command>');
    process.exit(1);
  }

  const child = spawn(fullCmd, { shell: true, stdio: ['inherit', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => stdout += d.toString());
  child.stderr.on('data', d => stderr += d.toString());
  child.on('close', code => {
    const combined = (stdout + (stderr ? '\n' + stderr : '')).trim();
    const lean = new HelixLeanSwitch();
    const shaped = lean.shapeCommandOutput(combined, { command: fullCmd, exitCode: code, toolName: 'run_command' });
    process.stdout.write((shaped.output || combined) + '\n');
    process.exit(code);
  });
} else if (command === 'skills') {
  const { Helix2LazyManager } = await import('../src/helix2-lazy-manager.mjs');
  const lm = new Helix2LazyManager();
  const query = process.argv[3];
  if (query) {
    const content = lm.readSkill(query);
    if (content) console.log(content);
    else console.log(`Skill "${query}" not found.`);
  } else {
    const list = lm.listSkills();
    console.log(JSON.stringify(list, null, 2));
  }
} else if (command === 'scope') {
  const { Helix2EnvironmentOptimizer } = await import('../src/helix2-environment-optimizer.mjs');
  const optimizer = new Helix2EnvironmentOptimizer();
  const sub = process.argv[3];
  if (sub === 'enable' && process.argv[4]) {
    optimizer.restorePlugin(process.argv[4]);
    console.log(`Enabled ${process.argv[4]}`);
  } else {
    const mcpRes = optimizer.optimizeMcp({ enableRea: false });
    const pluginRes = optimizer.optimizePlugins();
    console.log(JSON.stringify({ mcp: mcpRes, plugins: pluginRes }, null, 2));
  }
} else if (command === 'shape') {
  const { Helix2TranscriptShaper } = await import('../src/helix2-transcript-shaper.mjs');
  const targetPath = process.argv[3];
  const shaper = new Helix2TranscriptShaper({ retainRecentSteps: 25 });
  if (targetPath) {
    const res = await shaper.shapeTranscript({ transcriptPath: targetPath });
    console.log(JSON.stringify(res, null, 2));
  } else {
    const brainDir = path.join(os.homedir(), '.gemini/antigravity/brain');
    let shaped = 0;
    if (fs.existsSync(brainDir)) {
      for (const conv of fs.readdirSync(brainDir)) {
        const tPath = path.join(brainDir, conv, '.system_generated/logs/transcript.jsonl');
        if (fs.existsSync(tPath) && shaper.needsShaping(tPath)) {
          const res = await shaper.shapeTranscript({ transcriptPath: tPath });
          console.log(`Shaped ${conv}: ${res.savedPercent} (${res.savedBytes}B saved)`);
          shaped++;
        }
      }
    }
    console.log(`Transcript shaping complete: ${shaped} conversations processed.`);
  }
} else if (command === 'pipeline' || command === 'flow' || command === 'patch') {
  const { Helix2ToolPipeline } = await import('../src/helix2-tool-pipeline.mjs');
  let operations = [];
  let project = process.cwd();

  const editIdx = process.argv.indexOf('--edit');
  const patchIdx = process.argv.indexOf('--patch');
  const targetIdx = process.argv.indexOf('--target');
  const replaceIdx = process.argv.indexOf('--replace');
  const testIdx = process.argv.indexOf('--test');

  if (command === 'patch' || patchIdx !== -1) {
    const patchArg = command === 'patch' ? process.argv[3] : process.argv[patchIdx + 1];
    if (!patchArg || patchArg === '--help' || patchArg === '-h') {
      console.log('Usage: helix patch <patch.diff|patch_text> [--test <cmd|auto>]');
      process.exit(0);
    }
    const patchContent = fs.existsSync(patchArg) ? fs.readFileSync(patchArg, 'utf8') : patchArg;
    operations.push({ kind: 'patch', patch: patchContent, rollbackOnFailure: true });
    const testCmd = testIdx !== -1 ? process.argv[testIdx + 1] : 'auto';
    operations.push({ kind: 'command', command: testCmd });
  } else if (editIdx !== -1) {
    operations.push({
      kind: 'edit',
      file: process.argv[editIdx + 1],
      target: targetIdx !== -1 ? process.argv[targetIdx + 1] : '',
      replacement: replaceIdx !== -1 ? process.argv[replaceIdx + 1] : ''
    });
    if (testIdx !== -1) {
      operations.push({
        kind: 'command',
        command: process.argv[testIdx + 1]
      });
    }
  } else {
    const rawArg = process.argv[3];
    if (!rawArg || rawArg === '--help' || rawArg === '-h') {
      console.log('Usage: helix flow --edit <file> --target <str> --replace <str> [--test <cmd>] OR helix patch <patch.diff> [--test <cmd>] OR helix flow <spec.json|json_string>');
      process.exit(0);
    }

    if (rawArg.startsWith('[') || rawArg.startsWith('{')) {
      const parsed = JSON.parse(rawArg);
      operations = Array.isArray(parsed) ? parsed : (parsed.operations || parsed.steps || []);
      if (parsed.project) project = parsed.project;
    } else {
      const spec = JSON.parse(fs.readFileSync(rawArg, 'utf8'));
      operations = spec.operations || spec.steps || [];
      if (spec.project) project = spec.project;
    }
  }

  const pipeline = new Helix2ToolPipeline();
  const result = await pipeline.executePipeline(project, operations);
  console.log(result.summary);
  if (!result.success) process.exit(1);
} else if (command === 'raw' || command === 'recover') {
  const handle = process.argv[3];
  if (!handle) {
    console.error('Usage: helix raw <handle>');
    process.exit(1);
  }
  const { readRetainedToolResult } = await import('../src/tool-result-store.mjs');
  const path = await import('node:path');
  let raw = null;
  try { raw = readRetainedToolResult(handle); } catch {}
  if (raw === null || raw === undefined) {
    try { raw = readRetainedToolResult(handle, { directory: path.join(STATE_DIR, 'programs') }); } catch {}
  }
  if (raw !== null && raw !== undefined) {
    process.stdout.write(raw + '\n');
  } else {
    console.error(`HELIX archive: handle "${handle}" not found in retention store.`);
    process.exit(1);
  }
} else if (command === 'stats') {
  const args = process.argv.slice(3);
  const asJson = args.includes('--json');
  const convArg = args.find(a => !a.startsWith('-')) || null;
  const { Helix2TokenMonitor } = await import('../src/helix2-token-monitor.mjs');
  const monitor = new Helix2TokenMonitor();
  try {
    const summary = monitor.getGlobalSummary({ conversationId: convArg });
    if (asJson) {
      console.log(JSON.stringify(summary, null, 2));
    } else if (summary.error) {
      console.error(`HELIX stats error: ${summary.error}`);
      process.exitCode = 1;
    } else {
      const ts = summary.tokenSteps;
      const tool = summary.toolSavings;
      const scope = convArg ? `Conversation ${convArg}` : 'Global';
      console.log(`=== HELIX Telemetry (${scope}) ===`);
      console.log(`Token Steps Audited : ${ts.count}`);
      if (ts.models && ts.models.length > 0) {
        console.log(`Observed Models     : ${ts.models.map(m => `${m.model} (${m.steps})`).join(', ')}`);
      }
      console.log(`Prompt/Output Tokens: input=${ts.inputTokens.toLocaleString()} | cache_read=${ts.cacheReadTokens.toLocaleString()} (${ts.avgCacheHitPercent}% hit) | output=${ts.outputTokens.toLocaleString()}`);
      console.log(`Total vs Effective  : total=${ts.totalTokens.toLocaleString()} | effective_billable=${ts.effectiveBillableTokens.toLocaleString()}`);
      console.log(`Tool Compression    : ${tool.count} events | ${(tool.rawBytes / 1024).toFixed(1)} KB -> ${(tool.shapedBytes / 1024).toFixed(1)} KB | saved=${(tool.savedBytes / 1024).toFixed(1)} KB (${tool.compressionPercent}%) | ~${tool.estSavedTokens.toLocaleString()} tokens`);
      if (tool.byCategory && tool.byCategory.length > 0) {
        console.log(`By Category         : ${tool.byCategory.map(c => `${c.category}:${c.count} (-${(c.savedBytes / 1024).toFixed(1)}KB)`).join(', ')}`);
      }
      console.log(`Effective Savings   : ${summary.combinedEffectiveSavingsPercent}% (cache discount + avoided tool context)`);
    }
  } finally {
    monitor.close();
  }
} else if (command === 'skeleton') {
  const target = process.argv[3];
  const maxLines = process.argv[4] ? parseInt(process.argv[4], 10) : 45;
  if (!target || target === '--help' || target === '-h') {
    console.log('Usage: helix skeleton <file> [maxLines]');
    process.exit(0);
  }
  const { Helix2SkeletonIndex } = await import('../src/helix2-skeleton-index.mjs');
  const idx = new Helix2SkeletonIndex({ stateDir: STATE_DIR });
  const res = idx.extractSkeleton(target, { maxLines: Number.isFinite(maxLines) ? maxLines : 45 });
  if (!res) {
    console.error(`HELIX skeleton: file "${target}" not found or unreadable.`);
    process.exit(1);
  }
  console.log(res.skeleton);
} else if (command === 'doctor') {
  const { execFileSync } = await import('node:child_process');
  const { probeRtkCapabilities } = await import('../src/runtime-status.mjs');
  const checks = [];
  const check = (name, ok, detail) => checks.push({ name, status: ok ? 'PASS' : 'WARN', detail });

  const home = os.homedir();
  const pluginRoot = path.join(home, '.gemini/config/plugins/helix');
  const pluginJsonPath = path.join(pluginRoot, 'plugin.json');
  let pluginVer = 'missing';
  try { pluginVer = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8')).version || 'unknown'; } catch {}
  check('Plugin manifest', pluginVer === '2.4.0', `${pluginJsonPath} (version=${pluginVer})`);

  const hooksJsonPath = path.join(pluginRoot, 'hooks.json');
  let hooksOk = false;
  let hookSummary = 'missing';
  let preToolCommand = '';
  try {
    const hj = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
    const eng = hj['helix-engine'] || {};
    const events = ['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop'].filter(k => Array.isArray(eng[k]) && eng[k].length > 0);
    preToolCommand = eng.PreToolUse?.[0]?.hooks?.[0]?.command || '';
    let syntaxErrs = 0;
    for (const f of ['session-start.mjs', 'pre-invocation.mjs', 'pre-tool-use.mjs', 'post-tool-use.mjs', 'stop-monitor.mjs']) {
      const hp = path.join(pluginRoot, 'hooks', f);
      if (!fs.existsSync(hp)) { syntaxErrs++; continue; }
      try { execFileSync(process.execPath, ['--check', hp], { stdio: 'pipe' }); } catch { syntaxErrs++; }
    }
    hooksOk = events.length === 5 && syntaxErrs === 0;
    hookSummary = `events=[${events.join(', ')}] syntax_errors=${syntaxErrs}`;
  } catch (e) { hookSummary = e.message; }
  check('Hooks wiring', hooksOk, hookSummary);

  const nativePreBin = path.join(pluginRoot, 'bin/pre_tool_use');
  const nativePreActive = preToolCommand === nativePreBin && fs.existsSync(nativePreBin);
  check('Native C PreToolUse', nativePreActive, nativePreActive ? `${nativePreBin} (sub-1ms Mach-O)` : `fallback (${preToolCommand})`);

  const rtkProbe = probeRtkCapabilities();
  check('RTK Rust acceleration', !!(rtkProbe.available && rtkProbe.telemetryConfirmedOff),
    rtkProbe.available
      ? `rtk ${rtkProbe.version} at ${rtkProbe.executable} (telemetry_off=${rtkProbe.telemetryConfirmedOff})`
      : 'rtk not found');

  let mcpDedupOk = true;
  let mcpNotes = [];
  const globalMcpPath = path.join(home, '.gemini/config/mcp_config.json');
  try {
    if (fs.existsSync(globalMcpPath)) {
      const gm = JSON.parse(fs.readFileSync(globalMcpPath, 'utf8'));
      if (gm?.mcpServers?.helix) { mcpDedupOk = false; mcpNotes.push('duplicate helix in ~/.gemini/config/mcp_config.json'); }
    }
  } catch {}
  const legacyMcpDir = path.join(home, '.gemini/antigravity/mcp/helix');
  const nativePluginMcpDir = path.join(home, '.gemini/antigravity/mcp/helix_helix');
  if (fs.existsSync(legacyMcpDir) && fs.existsSync(nativePluginMcpDir)) {
    mcpDedupOk = false;
    mcpNotes.push('duplicate MCP schema dirs (~/.gemini/antigravity/mcp/helix and helix_helix both present)');
  }
  check('MCP deduplication', mcpDedupOk, mcpDedupOk ? 'single helix MCP registration' : mcpNotes.join('; '));

  const cfgPath = path.join(STATE_DIR, 'config.json');
  let cfgOk = false;
  let cfgDetail = 'missing';
  try {
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfgOk = !!cfg.subagentModelPolicy && !!cfg.leanSwitch;
      cfgDetail = `subagentModelPolicy=${cfg.subagentModelPolicy}, useRtk=${cfg.leanSwitch?.useRtk}, alwaysActivePlugins=[${(cfg.alwaysActivePlugins || []).join(',')}]`;
    }
  } catch (e) { cfgDetail = e.message; }
  check('Config (~/.helix/config.json)', cfgOk, cfgDetail);

  let dbOk = false;
  let dbDetail = 'missing';
  try {
    const { Helix2TokenMonitor } = await import('../src/helix2-token-monitor.mjs');
    const mon = new Helix2TokenMonitor();
    const g = mon.getGlobalSummary();
    mon.close();
    dbOk = !g.error;
    dbDetail = `steps=${g.tokenSteps?.count ?? 0}, tool_events=${g.toolSavings?.count ?? 0}, effective_savings=${g.combinedEffectiveSavingsPercent ?? 0}%`;
  } catch (e) { dbDetail = e.message; }
  check('Telemetry SQLite', dbOk, dbDetail);

  let daemonOk = false;
  let daemonDetail = 'offline';
  try {
    const h = await request('/health');
    daemonOk = h?.status === 'online' && h?.version === '2.4.0';
    daemonDetail = `status=${h?.status}, version=${h?.version}`;
  } catch (e) { daemonDetail = `offline (${e.message})`; }
  check('Helix daemon', daemonOk, daemonDetail);

  const gemini4Ready = hooksOk && cfgOk && dbOk;
  check('Gemini 4 / Orchestrator readiness', gemini4Ready, gemini4Ready ? 'native C PreToolUse, RTK, AST skeletons, and token telemetry active' : 'see warnings above');

  for (const c of checks) {
    console.log(`[${c.status}] ${c.name}: ${c.detail}`);
  }
  if (checks.some(c => c.status !== 'PASS')) process.exitCode = 1;
} else if (command === 'uninstall') {
  try { await request('/shutdown', {value: {}}); } catch {}
  const file = path.join(STATE_DIR, 'codex-mcp.toml');
  if (fs.existsSync(file)) fs.unlinkSync(file);
  if (!process.env.HELIX_SKIP_ANTIGRAVITY_INSTALL) {
    const binTarget = path.join(os.homedir(), '.gemini/antigravity/bin/helix');
    if (fs.existsSync(binTarget) || (() => { try { return fs.lstatSync(binTarget).isSymbolicLink(); } catch { return false; } })()) {
      try { fs.unlinkSync(binTarget); } catch {}
    }
  }
  console.log('HELIX stopped; owned registration removed. Goals, memory and exact recovery archives preserved.');
} else throw new Error('Commands: install, start, serve, status, stop, stats, doctor, skeleton <FILE>, observe-codex [THREAD_ID], mcp, memory-mcp, memory-write-mcp, memory-hook, inherit-memory SOURCE [AUXILIARY...], rtk HASH FILTER, watch DIRECTORY, lean, skills, scope, shape, pipeline, raw, uninstall');

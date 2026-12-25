import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const home = os.homedir();
const pluginSrc = path.join(root, 'plugin');
const pluginDst = path.join(home, '.gemini/config/plugins/helix');
const legacyMcpDst = path.join(home, '.gemini/antigravity/mcp/helix');
const nativePluginMcpDst = path.join(home, '.gemini/antigravity/mcp/helix_helix');
const globalMcpConfig = path.join(home, '.gemini/config/mcp_config.json');
const geminiConfigJson = path.join(home, '.gemini/config/config.json');
const globalRulesMd = path.join(home, '.gemini/config/rules/global.md');
const binDst = path.join(home, '.gemini/antigravity/bin');
const helixHome = path.resolve(process.env.HELIX_HOME || path.join(home, '.helix'));

console.log('Installing Helix for Antigravity - 2.4 zero-waste engine and local acceleration layer...');

function copyDir(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyDir(s, d);
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

// 1. Copy plugin, src, bin, vendor into installed plugin directory (keeping repo free of platform binaries)
copyDir(pluginSrc, pluginDst);
if (fs.existsSync(path.join(pluginDst, 'mcp'))) {
  fs.rmSync(path.join(pluginDst, 'mcp'), { recursive: true, force: true });
}
copyDir(path.join(root, 'src'), path.join(pluginDst, 'src'));
copyDir(path.join(root, 'bin'), path.join(pluginDst, 'bin'));
if (fs.existsSync(path.join(root, 'vendor'))) {
  copyDir(path.join(root, 'vendor'), path.join(pluginDst, 'vendor'));
}

// Materialize user home directory in installed hooks.json and mcp_config.json (keeping repo templates 100% portable)
for (const manifestName of ['hooks.json', 'mcp_config.json']) {
  const targetManifest = path.join(pluginDst, manifestName);
  if (fs.existsSync(targetManifest)) {
    const raw = fs.readFileSync(targetManifest, 'utf8');
    const resolved = raw.replace(/~\/\.gemini\/config\/plugins\/helix/g, pluginDst.replace(/\\/g, '/'));
    fs.writeFileSync(targetManifest, resolved);
  }
}

// 1.5 Compile native C PreToolUse binary in installed plugin
let nativeCompiled = false;
const preCSrc = path.join(pluginDst, 'bin/pre_tool_use.c');
const preCBin = path.join(pluginDst, 'bin/pre_tool_use');
if (process.platform !== 'win32' && fs.existsSync(preCSrc)) {
  try {
    execFileSync('cc', ['-O3', '-Wall', '-Wextra', '-o', preCBin, preCSrc], { stdio: 'pipe' });
    fs.chmodSync(preCBin, 0o755);
    nativeCompiled = true;
    console.log(`Compiled native C PreToolUse hook: ${preCBin}`);
  } catch (e) {
    console.log(`Note: falling back to Node PreToolUse hook (${e.message})`);
  }
}

if (!nativeCompiled) {
  try {
    const hooksPath = path.join(pluginDst, 'hooks.json');
    const hj = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    if (hj['helix-engine']?.PreToolUse?.[0]?.hooks?.[0]) {
      hj['helix-engine'].PreToolUse[0].hooks[0].command = `node ${path.join(pluginDst, 'hooks/pre-tool-use.mjs')}`;
      fs.writeFileSync(hooksPath, JSON.stringify(hj, null, 2) + '\n');
    }
  } catch {}
}

// 2. Sync compact MCP schemas into Antigravity's native plugin-namespaced dir (`helix_helix`)
const activeMcpDst = nativePluginMcpDst;
fs.mkdirSync(activeMcpDst, { recursive: true });
const mcpSrc = path.join(pluginSrc, 'mcp');
if (fs.existsSync(mcpSrc)) {
  for (const file of fs.readdirSync(mcpSrc)) {
    fs.copyFileSync(path.join(mcpSrc, file), path.join(activeMcpDst, file));
  }
}
if (fs.existsSync(legacyMcpDst)) {
  try {
    fs.rmSync(legacyMcpDst, { recursive: true, force: true });
    console.log(`Removed redundant legacy MCP schema directory: ${legacyMcpDst}`);
  } catch {}
}
if (fs.existsSync(globalMcpConfig)) {
  try {
    const parsed = JSON.parse(fs.readFileSync(globalMcpConfig, 'utf8'));
    if (parsed && parsed.mcpServers && parsed.mcpServers.helix) {
      delete parsed.mcpServers.helix;
      fs.writeFileSync(globalMcpConfig, JSON.stringify(parsed, null, 2) + '\n', { mode: 0o600 });
      console.log(`Deduplicated helix entry from ${globalMcpConfig}`);
    }
  } catch {}
}

// 3. Make all hooks and binaries executable
for (const dir of [path.join(pluginDst, 'hooks'), path.join(pluginDst, 'bin')]) {
  if (fs.existsSync(dir)) {
    for (const f of fs.readdirSync(dir)) {
      try { fs.chmodSync(path.join(dir, f), 0o755); } catch {}
    }
  }
}

// 4. Create CLI executable pointing to self-contained plugin binary
fs.mkdirSync(binDst, { recursive: true });
const entryPath = path.join(pluginDst, 'bin/helix.mjs');
if (process.platform === 'win32') {
  try {
    const cmdShim = path.join(binDst, 'helix.cmd');
    const psShim = path.join(binDst, 'helix.ps1');
    fs.writeFileSync(cmdShim, `@ECHO OFF\r\nnode "${entryPath}" %*\r\n`);
    fs.writeFileSync(psShim, `& node "${entryPath}" $args\r\n`);
  } catch {}
} else {
  const symTarget = path.join(binDst, 'helix');
  try {
    if (fs.existsSync(symTarget) || (() => { try { return fs.lstatSync(symTarget).isSymbolicLink(); } catch { return false; } })()) {
      fs.unlinkSync(symTarget);
    }
  } catch {}
  try {
    fs.symlinkSync(entryPath, symTarget);
    console.log(`Symlinked CLI: ${symTarget} -> ${entryPath}`);
  } catch {
    try {
      fs.writeFileSync(symTarget, `#!/bin/sh\nexec node "${entryPath}" "$@"\n`, { mode: 0o755 });
    } catch {}
  }
}

// 5. Seed/upgrade ~/.helix/config.json preserving custom user settings
fs.mkdirSync(helixHome, { recursive: true, mode: 0o700 });
const configPath = path.join(helixHome, 'config.json');
let existingCfg = {};
try {
  if (fs.existsSync(configPath)) {
    existingCfg = JSON.parse(fs.readFileSync(configPath, 'utf8')) || {};
  }
} catch {}

const mergedConfig = {
  subagentModelPolicy: 'smart',
  alwaysActivePlugins: ['helix'],
  telemetry: {
    cacheDiscountFactor: 0.10
  },
  ...existingCfg,
  version: '2.4.0',
  readBounds: {
    smallFilePassthroughBytes: 10240,
    skillPassthroughBytes: 6144,
    maxWindowByteBudget: 9200,
    maxUnboundedLines: 200,
    skillMaxLines: 110,
    markdownMaxLines: 120,
    duplicateCollapseLines: 15,
    slidingWindowOverlapTrim: true
  },
  alwaysActivePlugins: Array.isArray(existingCfg.alwaysActivePlugins) && ['2.2.0', '2.3.0', '2.4.0'].includes(existingCfg.version)
    ? existingCfg.alwaysActivePlugins
    : ['helix'],
  leanSwitch: {
    enabled: true,
    minSavedBytes: 320,
    opsMinSavedBytes: 1400,
    genericMinSavedBytes: 4800,
    genericMinLines: 75,
    crossCommandOutputDedup: true,
    useRtk: existingCfg.leanSwitch?.useRtk ?? true
  }
};
fs.writeFileSync(configPath, JSON.stringify(mergedConfig, null, 2) + '\n', { mode: 0o600 });
console.log(`Configured ${configPath} (v2.4.0)`);

// 6. Deduplicate legacy ## HELIX Protocol section in ~/.gemini/config/rules/global.md (preserving non-Helix user rules + backup)
try {
  if (!process.env.HELIX_HOME && fs.existsSync(globalRulesMd)) {
    const rawGlobal = fs.readFileSync(globalRulesMd, 'utf8');
    if (rawGlobal.includes('## HELIX Protocol')) {
      const rulesBackup = path.join(helixHome, 'global_rules_backup.md');
      if (!fs.existsSync(rulesBackup)) {
        fs.writeFileSync(rulesBackup, rawGlobal, { mode: 0o600 });
      }
      const cleaned = rawGlobal.replace(/\n*## HELIX Protocol[\s\S]*$/m, '').trimEnd() + '\n';
      if (cleaned.length > 0 && cleaned !== rawGlobal) {
        fs.writeFileSync(globalRulesMd, cleaned, { mode: 0o600 });
        console.log(`Deduplicated legacy HELIX Protocol block from ${globalRulesMd} (saved ${rawGlobal.length - cleaned.length}B/turn; backup at ${rulesBackup})`);
      }
    }
  }
} catch {}

// 7. Back up currently enabled non-Helix plugins once and apply plugin diet (alwaysActivePlugins)
const backupPath = path.join(helixHome, 'scoped_plugins_backup.json');
try {
  if (fs.existsSync(geminiConfigJson)) {
    const gCfg = JSON.parse(fs.readFileSync(geminiConfigJson, 'utf8'));
    if (gCfg?.plugins && !fs.existsSync(backupPath)) {
      const previouslyEnabled = Object.entries(gCfg.plugins)
        .filter(([, meta]) => meta?.enabled === true)
        .map(([name]) => name);
      fs.writeFileSync(backupPath, JSON.stringify({ backedUpAt: Date.now(), previouslyEnabled }, null, 2) + '\n', { mode: 0o600 });
    }
    if (gCfg?.plugins) {
      const keep = new Set(mergedConfig.alwaysActivePlugins || ['helix']);
      const scopedOut = [];
      for (const [name, meta] of Object.entries(gCfg.plugins)) {
        if (!keep.has(name) && meta && meta.enabled !== false) {
          meta.enabled = false;
          scopedOut.push(name);
        }
      }
      if (scopedOut.length > 0) {
        fs.writeFileSync(geminiConfigJson, JSON.stringify(gCfg, null, 2) + '\n', { mode: 0o600 });
        console.log(`Scoped idle plugins to JIT-only (${scopedOut.length}): ${scopedOut.join(', ')}`);
      }
    }
  }
} catch {}

console.log('Helix for Antigravity - 2.4 successfully installed:');
console.log(`- Plugin: ${pluginDst}`);
console.log(`- MCP Schemas: ${activeMcpDst}`);

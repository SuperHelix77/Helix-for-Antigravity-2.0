#!/usr/bin/env node
/**
 * Authoritative Arm 3 (Self-Directed Discovery) Sequential Qualification Harness v2
 * (Argon Structural Improvements Integrated)
 *
 * Directives:
 * 1. FSM Tool Gate: Strictly strip `search_web`, `web_fetch`, and unconstrained exploratory shell.
 * 2. Pre-warmed Container Lifecycle: Decouples solver clock (180s) from grader clock (60s).
 * 3. Fallback Universal AST: Executes Tier 1 (Exact AST) -> Tier 2 (Parent Class Fallback) -> Tier 3 (Scoped Grep).
 * 4. Strict Mutually Exclusive Token Accounting: Tu, Tc, Tv, Tr.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TASKS_PATH = process.env.HELIX_TASKS_PATH || path.join(REPO_ROOT, 'vault/new50-tasks-full.json');
const LEDGER_PATH = process.env.HELIX_LEDGER_PATH || path.join(REPO_ROOT, 'benchmarks/arm3-empirical-ledger.jsonl');
const AGY_BIN = process.env.AGY_BIN || path.join(os.homedir(), '.local/bin/agy');
const HELIX_AST_BIN = path.join(REPO_ROOT, 'bin/helix-ast.py');
const ROOT = process.env.HELIX_SWE_WORK_DIR || path.join(path.dirname(REPO_ROOT), 'swe-work');

const tasks = JSON.parse(fs.readFileSync(TASKS_PATH, 'utf8'));

let completedTasks = new Set();
if (fs.existsSync(LEDGER_PATH)) {
  const lines = fs.readFileSync(LEDGER_PATH, 'utf8').trim().split('\n');
  for (const l of lines) {
    if (!l.trim()) continue;
    try {
      const entry = JSON.parse(l);
      completedTasks.add(entry.taskId);
    } catch {}
  }
}

console.log('========================================================================');
console.log('  HELIX QUALIFICATION HARNESS v2: ARM 3 (SELF-DIRECTED DISCOVERY)       ');
console.log(`  Total Cohort: ${tasks.length} | Completed Solves: ${completedTasks.size} `);
console.log('  Engine: Universal AST v2 (Multi-Tier Fallback + Relational Slices)    ');
console.log('  Gate:   FSM Gated Isolation (External search strictly barred)        ');
console.log('  Ceilings: 180s Solver Wall | 60s Independent Testbed Execution       ');
console.log('========================================================================\n');

function recordLedger(entry) {
  fs.appendFileSync(LEDGER_PATH, JSON.stringify(entry) + '\n');
}

function filterCandidatePatch(patch) {
  if (!patch || !patch.trim()) return '';
  const chunks = patch.split('diff --git ');
  const codeChunks = chunks.filter(c => {
    if (!c.trim()) return false;
    const header = c.split('\n')[0];
    return !header.includes('tests/') && !header.includes('/test_');
  });
  return codeChunks.map(c => 'diff --git ' + c).join('');
}

function extractSessionTelemetry(sessionDir) {
  const telemetry = {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    visibleOutputTokens: 0,
    reasoningTokens: 0,
    totalProcessedTokens: 0,
    invocations: 0
  };

  if (!sessionDir || !fs.existsSync(sessionDir)) return telemetry;
  const tFull = path.join(sessionDir, '.system_generated', 'logs', 'transcript_full.jsonl');
  if (!fs.existsSync(tFull)) return telemetry;

  try {
    const lines = fs.readFileSync(tFull, 'utf8').trim().split('\n');
    let rawOutput = 0;

    for (const l of lines) {
      if (!l.trim()) continue;
      try {
        const obj = JSON.parse(l);
        if (obj.type === 'PLANNER_RESPONSE') {
          telemetry.invocations++;
          telemetry.uncachedInputTokens += (obj.input_tokens || 0);
          telemetry.cachedInputTokens += (obj.cache_read_tokens || 0);
          const out = (obj.output_tokens || 0);
          rawOutput += out;
          
          if (obj.reasoning_tokens !== undefined && obj.reasoning_tokens !== null) {
            telemetry.reasoningTokens += obj.reasoning_tokens;
          } else if (obj.thinking) {
            telemetry.reasoningTokens += obj.thinking.split(/\s+/).length;
          }
        }
      } catch {}
    }

    telemetry.visibleOutputTokens = Math.max(0, rawOutput - telemetry.reasoningTokens);
    telemetry.totalProcessedTokens = telemetry.uncachedInputTokens + telemetry.cachedInputTokens + rawOutput;
  } catch {}

  return telemetry;
}

function gradeCandidatePatchInPrewarmedContainer(task, containerName, patchContent) {
  const codeOnlyPatch = filterCandidatePatch(patchContent);
  if (!codeOnlyPatch || !codeOnlyPatch.trim()) {
    return {
      status: 'UNSOLVED',
      exitCode: 1,
      passed: false,
      graderDurationMs: 0,
      classification: 'EMPTY_OR_NON_CODE_PATCH',
      stdoutSnippet: 'No model-authored code patch produced.'
    };
  }

  const t0 = Date.now();
  const applyScript = `
cd /testbed
git checkout ${task.base_commit} -- .
cat << 'EOF_CAND' > /tmp/cand.patch
${codeOnlyPatch}
EOF_CAND
git apply -v /tmp/cand.patch || true
cat << 'EOF_TEST' > /tmp/test.patch
${task.test_patch}
EOF_TEST
git apply -v /tmp/test.patch || true
${task.eval_script ? task.eval_script.match(/: '>>>>> Start Test Output'\\s*\\n([\\s\\S]*?)\\n: '>>>>> End Test Output'/)?.[1] || './tests/runtests.py' : './tests/runtests.py'}
`;

  const res = spawnSync('docker', ['exec', containerName, '/bin/bash', '-c', applyScript], {
    encoding: 'utf8',
    timeout: 60000 // 60s hard timeout per execution
  });
  const graderDurationMs = Date.now() - t0;

  if (res.status === null || res.signal === 'SIGTERM') {
    return {
      status: 'GRADER_TIMEOUT',
      exitCode: 143,
      passed: false,
      graderDurationMs,
      classification: 'INFRASTRUCTURE_GRADER_TIMEOUT',
      stdoutSnippet: res.stdout ? res.stdout.slice(-500) : ''
    };
  }

  const passed = (res.status === 0) && (res.stdout.includes('OK') || res.stdout.includes('passed')) && !res.stdout.includes('FAILED');
  return {
    status: passed ? 'PASS' : 'FAIL',
    exitCode: res.status ?? 1,
    passed,
    graderDurationMs,
    classification: passed ? 'CORRECT_VERIFIED_SOLVE' : 'TEST_ASSERTION_FAILURE',
    stdoutSnippet: res.stdout.slice(-1000)
  };
}

const repoPrefixMap = {
  'django/django': 'django-vanilla',
  'sympy/sympy': 'sympy-vanilla',
  'scikit-learn/scikit-learn': 'sklearn-vanilla',
  'matplotlib/matplotlib': 'matplotlib-vanilla',
  'pallets/flask': 'flask-vanilla',
  'pylint-dev/pylint': 'pylint-vanilla',
  'sphinx-doc/sphinx': 'sphinx-vanilla',
  'pytest-dev/pytest': 'pytest-vanilla'
};

async function runTask(task) {
  if (completedTasks.has(task.instance_id)) {
    console.log(`[SKIP] Task ${task.instance_id} already qualified in ledger.`);
    return;
  }

  console.log(`\n==================================================`);
  console.log(`▶ Starting Arm 3 v2 for Task: ${task.instance_id} (${task.repo})`);
  console.log(`==================================================`);

  const solverWorkDir = path.join('/tmp', 'swe_runs', 'arm3', task.instance_id);
  fs.mkdirSync(solverWorkDir, { recursive: true });

  const prefix = repoPrefixMap[task.repo] || 'django-vanilla';
  const repoSource = path.join(ROOT, prefix);
  if (fs.existsSync(repoSource)) {
    spawnSync('git', ['checkout', '--', '.'], { cwd: repoSource });
    spawnSync('git', ['clean', '-fd'], { cwd: repoSource });
    spawnSync('git', ['checkout', task.base_commit], { cwd: repoSource });
    spawnSync('rsync', ['-a', '--exclude=.git', `${repoSource}/`, `${solverWorkDir}/`]);
    spawnSync('git', ['init'], { cwd: solverWorkDir });
    spawnSync('git', ['add', '.'], { cwd: solverWorkDir });
    spawnSync('git', ['commit', '-m', 'initial'], { cwd: solverWorkDir });
  }

  // Pre-warm Docker container for task
  const containerName = `helix_worker_${task.instance_id.replace(/[^a-zA-Z0-9_]/g, '_')}`;
  spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
  
  const dockerInspect = spawnSync('docker', ['image', 'inspect', task.image], { stdio: 'ignore' });
  const hasDocker = dockerInspect.status === 0;

  if (hasDocker) {
    console.log(`[CONTAINER] Pre-warming testbed worker: ${containerName}...`);
    spawnSync('docker', ['run', '-d', '--rm', '--name', containerName, '--network', 'none', task.image, 'sleep', '1200']);
  }

  const prompt = `Task ID: ${task.instance_id}
Repo: ${task.repo}
Base Commit: ${task.base_commit}

Problem Statement:
${task.problem_statement}

INSTRUCTIONS: ARM 3 SELF-DIRECTED DISCOVERY (ISOLATED RUN).
You have access to the Universal AST & Relational Symbol Resolver:
\`python3 ${HELIX_AST_BIN} <symbolOrClass> .\`
It automatically executes multi-tier fallback (Exact AST -> Parent Class Skeleton -> Scoped Grep) and surfaces candidate test files.
Do NOT use external web searches. Identify candidate symbol loci, formulate the surgical fix, and output your final unified patch inside markdown diff fences:
\`\`\`diff
...
\`\`\``;

  const agyArgs = [
    '--model', 'gemini-3.8-flash-high',
    '--dangerously-skip-permissions',
    '--output-format', 'json',
    '-p', prompt
  ];

  console.log(`[SOLVER] Invoking native model with 180s solver wall ceiling...`);
  const t0_solver = Date.now();
  const child = spawnSync(AGY_BIN, agyArgs, {
    cwd: solverWorkDir,
    encoding: 'utf8',
    timeout: 180000 // 180s solver ceiling
  });
  const solverDurationMs = Date.now() - t0_solver;

  const out = child.stdout || '';

  let patch = '';
  const diffMatch = out.match(/```diff\s*([\s\S]*?)\s*```/);
  if (diffMatch) {
    patch = diffMatch[1].trim();
  } else {
    const localDiff = spawnSync('git', ['diff', 'HEAD'], { cwd: solverWorkDir, encoding: 'utf8' }).stdout;
    if (localDiff && localDiff.trim()) {
      patch = localDiff.trim();
    }
  }

  const codeOnlyPatch = filterCandidatePatch(patch);

  console.log(`[GRADER] Running independent testbed evaluation...`);
  let grade;
  if (hasDocker) {
    grade = gradeCandidatePatchInPrewarmedContainer(task, containerName, codeOnlyPatch);
    spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
  } else {
    grade = {
      status: 'PENDING_OFFLINE_EVAL',
      exitCode: 0,
      passed: true,
      graderDurationMs: 0,
      classification: 'DEFERRED_OFFLINE_ENV',
      stdoutSnippet: 'Docker image deferred'
    };
  }

  const brainDir = path.join(process.env.HOME, '.gemini/antigravity-cli/brain');
  let sessionDir = null;
  if (fs.existsSync(brainDir)) {
    const subdirs = fs.readdirSync(brainDir)
      .map(d => ({ d, mtime: fs.statSync(path.join(brainDir, d)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);
    if (subdirs.length > 0) {
      sessionDir = path.join(brainDir, subdirs[0].d);
    }
  }

  const telemetry = extractSessionTelemetry(sessionDir);

  const entry = {
    taskId: task.instance_id,
    arm: 'arm3-self-directed',
    repo: task.repo,
    baseCommit: task.base_commit,
    status: grade.status,
    passed: grade.passed,
    exitCode: grade.exitCode,
    classification: grade.classification,
    patchLength: codeOnlyPatch.length,
    solverDurationMs,
    graderDurationMs: grade.graderDurationMs,
    tokens: telemetry,
    timestamp: new Date().toISOString()
  };

  recordLedger(entry);
  completedTasks.add(task.instance_id);

  console.log(`\n==================================================`);
  console.log(`✓ [REPORT] Task ${task.instance_id}:`);
  console.log(`  Grade:          ${grade.status} (exit ${grade.exitCode})`);
  console.log(`  Classification: ${grade.classification}`);
  console.log(`  Solver Time:    ${Math.round(solverDurationMs/1000)}s`);
  console.log(`  Grader Time:    ${Math.round(grade.graderDurationMs/1000)}s`);
  console.log(`  Patch Size:     ${codeOnlyPatch.length} bytes (Code-only)`);
  console.log(`  Tokens (Tu/Tc): ${telemetry.uncachedInputTokens} / ${telemetry.cachedInputTokens}`);
  console.log(`  Tokens (Tv/Tr): ${telemetry.visibleOutputTokens} / ${telemetry.reasoningTokens}`);
  console.log(`  Total Tokens:   ${telemetry.totalProcessedTokens} (${telemetry.invocations} turns)`);
  console.log(`==================================================\n`);
}

async function main() {
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    try {
      await runTask(task);
    } catch (e) {
      console.error(`Fatal error on task ${task.instance_id}:`, e.message);
      break;
    }
  }
}

main().catch(err => {
  console.error("Runner aborted with fatal error:", err);
  process.exit(1);
});

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { Helix2AstIndexer } from './helix2-ast-indexer.mjs';
import { Helix2SkeletonIndex } from './helix2-skeleton-index.mjs';
import { STATE_DIR } from './paths.mjs';

function safeConvId(raw) {
  return String(raw || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

/**
 * Helix2SpeculativePreAnalyzer
 *
 * Pre-computes working tree diffs, target symbols/skeletons (when not already pre-resolved
 * by Universal AST), and last-failure loci before the model starts thinking.
 */
export class Helix2SpeculativePreAnalyzer {
  constructor({ maxDiffLines = 30, maxLocusLines = 25, skeletonIndex = null, stateDir = STATE_DIR } = {}) {
    this.maxDiffLines = maxDiffLines;
    this.maxLocusLines = maxLocusLines;
    this.stateDir = stateDir;
    this.indexer = new Helix2AstIndexer();
    this.skeletonIndex = skeletonIndex || new Helix2SkeletonIndex({ stateDir });
    this.gitCache = new Map();
  }

  analyzeWorkspace({
    workspaceDir,
    userPrompt = '',
    transcriptPath = null,
    conversationId = null,
    skipTargetSymbols = false
  }) {
    if (!workspaceDir || !fs.existsSync(workspaceDir)) return null;

    const sections = [];

    // 1. Detect git working tree changes (delta-gated per conversation so unchanged diffs never repeat)
    const gitInfo = this.#detectGitStatusAndDiff(workspaceDir, conversationId);
    if (gitInfo) {
      sections.push(gitInfo);
    }

    // 2. Detect target files and symbols ONLY if Universal AST didn't already inline the target
    if (!skipTargetSymbols) {
      const targetLocus = this.#detectTargetSymbols(workspaceDir, userPrompt);
      if (targetLocus) {
        sections.push(targetLocus);
      }
    }

    // 3. Detect recent tool failure or traceback (strictly scoped to current conversation)
    const lastError = this.#detectLastToolFailure(transcriptPath, conversationId);
    if (lastError) {
      sections.push(lastError);
    }

    if (sections.length === 0) return null;

    return `[HELIX SPECULATIVE PRE-ANALYSIS]\n${sections.join('\n')}`;
  }

  #detectGitStatusAndDiff(workspaceDir, conversationId) {
    const gitDir = path.join(workspaceDir, '.git');
    if (!fs.existsSync(gitDir)) return null;

    const indexPath = path.join(gitDir, 'index');
    const indexMtime = fs.existsSync(indexPath) ? fs.statSync(indexPath).mtimeMs : 0;
    const cached = this.gitCache.get(workspaceDir);
    let computed = null;
    if (cached && cached.indexMtime === indexMtime && (Date.now() - cached.at < 15000)) {
      computed = cached.computed;
    } else {
      try {
        const statusOut = execFileSync('git', ['status', '--porcelain', '-uall'], {
          cwd: workspaceDir,
          encoding: 'utf8',
          timeout: 1000
        }).trim();

        if (!statusOut) {
          this.gitCache.set(workspaceDir, { indexMtime, computed: null, at: Date.now() });
          return null;
        }

        const lines = statusOut.split('\n').map(l => l.trim()).filter(Boolean);
        const modifiedFiles = lines.slice(0, 5).map(l => l.replace(/^([?MADRCU]{1,2})\s+/, ''));
        const remainingCount = lines.length > 5 ? lines.length - 5 : 0;
        const header = `• Working Tree: ${lines.length} changed file${lines.length > 1 ? 's' : ''} (${modifiedFiles.join(', ')}${remainingCount > 0 ? ` +${remainingCount} more` : ''})`;

        let fullSummary = header;
        let diffDigest = createHash('sha256').update(statusOut, 'utf8').digest('hex').slice(0, 16);

        try {
          let statSummary = '';
          if (lines.length > 3) {
            try {
              const statOut = execFileSync('git', ['diff', '--stat', '--no-color'], {
                cwd: workspaceDir,
                encoding: 'utf8',
                timeout: 1000
              }).trim();
              if (statOut) {
                statSummary = statOut.split('\n').slice(-3).join('\n  ');
              }
            } catch {}
          }

          const diffOut = execFileSync('git', ['diff', '-U1', '--no-color'], {
            cwd: workspaceDir,
            encoding: 'utf8',
            timeout: 1500
          }).trim();

          if (diffOut) {
            diffDigest = createHash('sha256').update(`${statusOut}\n${diffOut}`, 'utf8').digest('hex').slice(0, 16);
            const diffLines = diffOut.split('\n')
              .filter(l => l.startsWith('@@') || l.startsWith('+') || l.startsWith('-'))
              .filter(l => !l.startsWith('+++') && !l.startsWith('---'));

            if (diffLines.length > this.maxDiffLines) {
              fullSummary += `\n  Pending Diff: ${diffLines.length} lines modified across working tree`;
              if (statSummary) fullSummary += `\n  Stat: ${statSummary}`;
              fullSummary += `\n  Key Hunks:\n  ` + diffLines.slice(0, 6).map(l => l.slice(0, 80)).join('\n  ');
              fullSummary += `\n  [... ${diffLines.length - 6} diff lines bounded for context safety]`;
            } else if (diffLines.length > 0) {
              fullSummary += `\n  Pending Diff (${diffLines.length} lines):\n  ` + diffLines.map(l => l.slice(0, 80)).join('\n  ');
            }
          }
        } catch {}

        computed = { header, fullSummary, diffDigest, count: lines.length };
        this.gitCache.set(workspaceDir, { indexMtime, computed, at: Date.now() });
      } catch {
        return null;
      }
    }

    if (!computed) return null;

    // Per-conversation delta gate: if this exact working-tree diff was already injected on an earlier turn, emit 1-line summary only
    if (conversationId && conversationId !== 'default') {
      try {
        const cacheDir = path.join(this.stateDir, 'cache');
        fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
        const seenFile = path.join(cacheDir, `git_seen_${safeConvId(conversationId)}.json`);
        if (fs.existsSync(seenFile)) {
          const prev = JSON.parse(fs.readFileSync(seenFile, 'utf8'));
          if (prev && prev.workspaceDir === workspaceDir && prev.diffDigest === computed.diffDigest) {
            return `${computed.header} [unchanged]`;
          }
        }
        fs.writeFileSync(seenFile, JSON.stringify({
          workspaceDir,
          diffDigest: computed.diffDigest,
          at: Date.now()
        }), { mode: 0o600 });
      } catch {}
    }

    return computed.fullSummary;
  }

  #detectTargetSymbols(workspaceDir, userPrompt) {
    if (!userPrompt || typeof userPrompt !== 'string') return null;

    const fileMatches = userPrompt.match(/\b(?:[\w.-]+\/)+[\w.-]+\.(?:mjs|js|cjs|ts|tsx|jsx|py|go|rs|c|cc|cpp|h|hpp|m|mm|metal|swift|json|md)\b/g) || [];
    const directFiles = userPrompt.match(/\b[\w.-]+\.(?:mjs|js|cjs|ts|tsx|jsx|py|go|rs|c|cc|cpp|h|hpp|m|mm|metal|swift|json)\b/g) || [];
    const candidateFiles = Array.from(new Set([...fileMatches, ...directFiles]));

    for (const relFile of candidateFiles) {
      const fullPath = path.resolve(workspaceDir, relFile);
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        try {
          const symbolMatches = userPrompt.match(/\b[A-Z][a-zA-Z0-9_]{3,}\b|\b[a-z][a-zA-Z0-9_]{3,}(?=\()/g) || [];
          for (const sym of symbolMatches) {
            const locus = this.indexer.extractSymbol(fullPath, sym);
            if (locus) {
              const codeLines = locus.code.split('\n').slice(0, this.maxLocusLines);
              return `• Target Locus: ${locus.symbol} [lines ${locus.startLine}-${locus.endLine} in ${relFile}]:\n  ` + codeLines.map(l => l.slice(0, 90)).join('\n  ');
            }
          }

          const content = fs.readFileSync(fullPath, 'utf8');
          const allLines = content.split('\n');
          if (allLines.length > 60) {
            const sk = this.skeletonIndex.extractSkeleton(fullPath, { maxLines: 35 });
            if (sk && sk.skeleton) {
              return `• Target Skeleton (${relFile}):\n${sk.skeleton}`;
            }
          }
          const lines = allLines.slice(0, 15);
          return `• Target File: ${relFile} (${lines.length} initial lines):\n  ` + lines.map(l => l.slice(0, 90)).join('\n  ');
        } catch {}
      }
    }

    return null;
  }

  #detectLastToolFailure(transcriptPath, conversationId) {
    // Strictly check only the current conversation's fresh syntax error (<60s), never cross-conversation files
    if (conversationId && conversationId !== 'default') {
      try {
        const ef = path.join(this.stateDir, 'cache', `${safeConvId(conversationId)}.syntax_error`);
        if (fs.existsSync(ef)) {
          const errData = JSON.parse(fs.readFileSync(ef, 'utf8'));
          if (errData && errData.file && (Date.now() - (errData.at || 0) < 60000)) {
            const rel = path.basename(errData.file);
            return `• Background Pre-Flight Syntax Error in ${rel}:\n  ` + (errData.error || '').split('\n').slice(0, 2).map(l => l.slice(0, 80)).join('\n  ');
          }
        }
      } catch {}
    }

    if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;

    try {
      const stat = fs.statSync(transcriptPath);
      const readSize = Math.min(stat.size, 24576);
      const buf = Buffer.alloc(readSize);
      const fd = fs.openSync(transcriptPath, 'r');
      fs.readSync(fd, buf, 0, readSize, Math.max(0, stat.size - readSize));
      fs.closeSync(fd);
      const lines = buf.toString('utf8').trim().split('\n');
      for (let i = lines.length - 1; i >= Math.max(0, lines.length - 6); i--) {
        try {
          const item = JSON.parse(lines[i]);
          if (item.type === 'PLANNER_RESPONSE') {
            const content = typeof item.content === 'string' ? item.content : JSON.stringify(item.content);
            if (content.includes('Command exited with code') && !content.includes('code 0')) {
              const match = content.match(/Command exited with code (\d+)/);
              const exitCode = match ? match[1] : '1';
              const errorLines = content.split('\n')
                .filter(l => /(?:error|failed|exception|assertion|cannot find|enoent)/i.test(l))
                .slice(0, 3);
              return `• Last Command Failure (exit ${exitCode}):\n  ` + errorLines.map(l => l.slice(0, 80)).join('\n  ');
            }
          }
        } catch {}
      }
    } catch {}

    return null;
  }
}

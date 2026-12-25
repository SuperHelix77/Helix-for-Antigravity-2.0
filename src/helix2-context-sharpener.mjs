import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { extractTargetContext } from './helix2-ast-inliner.mjs';
import { DeterministicMemory } from './memory.mjs';
import { Helix2LazyManager } from './helix2-lazy-manager.mjs';
import { Helix2TranscriptShaper } from './helix2-transcript-shaper.mjs';
import { Helix2SpeculativePreAnalyzer } from './helix2-speculative-pre-analyzer.mjs';
import { redactContextText } from './compaction-checkpoint.mjs';
import { STATE_DIR } from './paths.mjs';

const STATIC_PROTOCOL_HEADER = Object.freeze([
  `[HELIX 2.0 PROTOCOL ACTIVATED - ZERO-BLOAT EPHEMERAL CONTEXT]`,
  `• Execution: STRICT 1-FLOW: Max 1-2 invocations per turn. Group inspection, edits, and verification into a single parallel compound step.`,
  `• Quota & Output: Dense answers (<150 words). Anchor edit targets to 2-3 lines max. Zero reassurance checks.`,
  `• Reasoning: [S] (State) → [T] (Target) → [A] (Action). Use logic operators (→ implies, ⊨ verifies, ¬ not, Δ diff). Omit narrative filler.`
]);

const MEMORY_STOP_WORDS = new Set([
  'what', 'when', 'where', 'which', 'make', 'sure', 'this', 'that', 'with', 'from',
  'have', 'been', 'want', 'need', 'also', 'look', 'your', 'about', 'these', 'those',
  'attack', 'automatic', 'cost', 'near', 'nothing', 'plus', 'please', 'working',
  'goal', 'mode', 'progress', 'status', 'update', 'chats', 'chat', 'turns', 'turn',
  'work', 'more', 'less', 'coding', 'code', 'session', 'sessions', 'target', 'workflow',
  'optimize', 'optimizing', 'audit', 'hostile', 'bulletproof', 'bullet', 'proof',
  'implementation', 'implement', 'hypothesis', 'hardening', 'field', 'testing',
  'continue', 'until', 'left', 'there', 'here', 'them', 'they', 'their', 'ours',
  'same', 'stay', 'full', 'fresh', 'hits', 'cache', 'caching', 'retrieval', 'memory',
  'information', 'streaming', 'through', 'output', 'input', 'efficent', 'efficient',
  'directive', 'decision', 'settled', 'milestone', 'sealed', 'steps', 'step', 'even'
]);

function extractDomainTokens(text) {
  const raw = (text || '').toLowerCase().match(/\b[a-z_][a-z0-9_-]{3,}\b/g) || [];
  return [...new Set(raw.filter(w => !MEMORY_STOP_WORDS.has(w)))];
}

export class Helix2ContextSharpener {
  constructor({ memory, stateDir = STATE_DIR, lazyManager, preAnalyzer, transcriptShaper } = {}) {
    this.memory = memory || new DeterministicMemory(stateDir);
    this.stateDir = stateDir;
    this.cacheDir = path.join(stateDir, 'cache');
    try { fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 }); } catch {}
    this.lazyManager = lazyManager || new Helix2LazyManager();
    this.preAnalyzer = preAnalyzer || new Helix2SpeculativePreAnalyzer({ maxDiffLines: 14, stateDir });
    this.transcriptShaper = transcriptShaper || new Helix2TranscriptShaper({ maxUncompactedBytes: 20 * 1024, retainRecentSteps: 3, archiveThresholdLines: 12 });
  }

  evacuateStaleContext({ transcriptPath, workspaceDir, conversationId }) {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return 0;

    const pointerFile = path.join(this.cacheDir, `${conversationId || 'default'}.last_step`);
    let lastStep = 0;
    try {
      if (fs.existsSync(pointerFile)) {
        lastStep = parseInt(fs.readFileSync(pointerFile, 'utf8').trim(), 10) || 0;
      }
    } catch {}

    const home = os.homedir();
    const isGenericDir = !workspaceDir || workspaceDir === '/' || workspaceDir === home || workspaceDir === path.join(home, '.gemini/antigravity/scratch');
    const project = (!isGenericDir && fs.existsSync(workspaceDir))
      ? path.basename(workspaceDir)
      : (conversationId ? `session-${conversationId.slice(0, 16)}` : 'default');
    let lines = [];
    try {
      const content = fs.readFileSync(transcriptPath, 'utf8');
      lines = content.trim().split('\n');
    } catch {
      return 0;
    }

    if (lines.length <= lastStep) return 0;

    let evacuatedCount = 0;
    const scanEnd = Math.max(0, lines.length - 1);
    for (let i = lastStep; i < scanEnd; i++) {
      try {
        const item = JSON.parse(lines[i]);
        const stepIdx = item.step_index ?? i;

        if (item.type === 'USER_INPUT' && item.content && typeof item.content === 'string') {
          const reqMatch = item.content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
          const req = (reqMatch ? reqMatch[1] : item.content).trim();
          const wordCount = req.split(/\s+/).filter(Boolean).length;
          const isQuestion = req.includes('?') || /^(?:what|why|how|when|where|who|is|are|can|could|would|should|did|do|does)\b/i.test(req);
          const isConversationalFragment = /^(?:and\s+|also\s+|even\s+more|ok\b|yes\b|continue\b)/i.test(req);
          const isArchitecturalDirective = /^(?:RULE|INVARIANT|PROTOCOL|DECISION|CONSTRAINT|REQUIREMENT):/i.test(req) ||
            (/\b(?:must|always|never|strictly|protocol|architect|rule|constraint|invariant|quota|limit|governor|optimize|speed|latency)\b/i.test(req) && !isQuestion && !isConversationalFragment);
          if (isArchitecturalDirective && wordCount >= 6 && req.length >= 24 && req.length < 250) {
            const sanitizedReq = redactContextText(req);
            try {
              this.memory.put({
                project,
                task: conversationId ? conversationId.slice(0, 36) : 'task',
                title: `Directive: ${sanitizedReq.slice(0, 50)}`,
                body: sanitizedReq.slice(0, 150),
                kind: 'decision'
              });
              evacuatedCount++;
            } catch {}
          }
        }

        if (item.type === 'CHECKPOINT' && item.content && typeof item.content === 'string') {
          const match = item.content.match(/Sealed (\d+) steps/);
          if (match) {
            try {
              this.memory.put({
                project,
                task: conversationId ? conversationId.slice(0, 36) : 'task',
                title: `Milestone: Sealed ${match[1]} steps`,
                body: `Step ${stepIdx}: Automated archival milestone`,
                kind: 'settled'
              });
              evacuatedCount++;
            } catch {}
          }
        }
      } catch {}
    }

    try {
      fs.writeFileSync(pointerFile, String(scanEnd), { mode: 0o600 });
    } catch {}

    return evacuatedCount;
  }

  retrieveSharpContext({ workspaceDir, conversationId, userPrompt, limit = 2 }) {
    if (!userPrompt || typeof userPrompt !== 'string') return '';
    const home = os.homedir();
    const isGenericDir = !workspaceDir || workspaceDir === '/' || workspaceDir === home || workspaceDir === path.join(home, '.gemini/antigravity/scratch');
    const project = (!isGenericDir && fs.existsSync(workspaceDir))
      ? path.basename(workspaceDir)
      : (conversationId ? `session-${conversationId.slice(0, 16)}` : 'default');

    const projects = [project];
    if (project !== 'helix') projects.push('helix');
    if (project !== 'global') projects.push('global');

    const promptTokens = extractDomainTokens(userPrompt);
    const queryTerms = promptTokens.slice(0, 6);

    const hasCodeEntity = /\b([A-Z][a-zA-Z0-9]+[A-Z0-9][a-zA-Z0-9]*|[a-z0-9]+_[a-z0-9_]+|[a-zA-Z0-9_/\\-]+\.[a-z0-9]{2,4}|[A-Z]{1,4}[-_]?[0-9]{2,5})\b/.test(userPrompt);
    if (!hasCodeEntity && queryTerms.length < 2) return '';
    if (queryTerms.length === 0 || (userPrompt.trim().length < 20 && queryTerms.length < 2)) return '';
    const query = queryTerms.join(' ');
    const promptTokenSet = new Set(promptTokens);

    try {
      const results = this.memory.search({ project: projects, query, limit: limit + 2, expand: false });
      if (!results || results.length === 0) return '';

      // Echo-suppression & minimum-substance gate: skip notes that merely echo the current prompt or are <5-word fragments
      const highSignal = results.filter(r => {
        const fullNote = `${(r.title || '').replace(/^Directive:\s*/i, '')} ${r.body || ''}`.trim();
        const words = fullNote.split(/\s+/).filter(Boolean);
        if (words.length < 5) return false;
        const noteTokens = extractDomainTokens(fullNote);
        if (noteTokens.length === 0) return false;
        let inPrompt = 0;
        for (const nt of noteTokens) {
          if (promptTokenSet.has(nt)) inPrompt++;
        }
        // If >=85% of the note's domain tokens are already inside userPrompt, it adds zero new information
        if (noteTokens.length <= 4 && (inPrompt / noteTokens.length) >= 0.85) return false;
        return true;
      }).slice(0, limit);

      if (highSignal.length === 0) return '';

      const items = highSignal.map(r => {
        const cleanTitle = r.title.replace(/^Directive:\s*/i, '').slice(0, 45).trim();
        const cleanBody = r.body.replace(/\n+/g, ' ').slice(0, 55).trim();
        const text = cleanBody.toLowerCase().includes(cleanTitle.toLowerCase()) ? cleanBody : `${cleanTitle}: ${cleanBody}`;
        return `• [${(r.kind || 'fact').toUpperCase()}] ${text}`;
      }).join('\n');
      return `[HELIX MEMORY (<25 tok)]\n${items}`;
    } catch {
      return '';
    }
  }

  classifyTaskComplexity({ userPrompt = '', astSnippet = '' }) {
    const cleanPrompt = (userPrompt || '')
      .replace(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i, '$1')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
      .toLowerCase()
      .trim();

    if (astSnippet && astSnippet.includes('[HELIX UNIVERSAL 100% AST TARGET]')) {
      return {
        tier: 'SURGICAL',
        guidance: `Adaptive Reasoning Budget: SURGICAL (~1,000 tokens). Exact symbol locus is pre-resolved above. Formulate the minimal linear patch directly without repository exploration.`
      };
    }

    const isHeavyArchitecture = /\b(?:refactor|architect|redesign|migrate|migration|overhaul|system\s+design|rearchitect)\b/i.test(cleanPrompt);
    if (isHeavyArchitecture) {
      return {
        tier: 'DEEP',
        guidance: `Adaptive Reasoning Budget: THOROUGH. Complex or multi-component requirements. Rigorously analyze invariants, error cases, and dependencies before acting.`
      };
    }

    return {
      tier: 'MINIMAL',
      guidance: `Adaptive Reasoning Budget: MINIMAL (<500 tokens). Focus on concise, direct action without deep exploratory deliberation.`
    };
  }

  shapePreInvocation({ workspaceDir, transcriptPath, conversationId, latestUserPrompt, includeStaticHeader = false }) {
    let jitContext = '';
    try {
      const syncResult = this.lazyManager.autoSync({ userPrompt: latestUserPrompt });
      if (syncResult && syncResult.jitMatches && syncResult.jitMatches.length > 0) {
        jitContext = this.lazyManager.formatJitContext(syncResult.jitMatches) || '';
      }
    } catch {}

    this.evacuateStaleContext({ transcriptPath, workspaceDir, conversationId });
    const memorySnippet = this.retrieveSharpContext({ workspaceDir, conversationId, userPrompt: latestUserPrompt });

    let astSnippet = '';
    if (workspaceDir && latestUserPrompt) {
      try {
        astSnippet = extractTargetContext(workspaceDir, latestUserPrompt);
      } catch {}
    }

    // Pass skipTargetSymbols=true when Universal AST already resolved the target so we NEVER inject duplicate code blocks
    let specSnippet = '';
    try {
      specSnippet = this.preAnalyzer.analyzeWorkspace({
        workspaceDir,
        userPrompt: latestUserPrompt,
        transcriptPath,
        conversationId,
        skipTargetSymbols: Boolean(astSnippet && astSnippet.trim())
      }) || '';
    } catch {}

    const sections = [];
    if (includeStaticHeader) {
      sections.push(...STATIC_PROTOCOL_HEADER);
    }
    if (jitContext && jitContext.trim().length > 0) {
      sections.push(jitContext.trim());
    }
    if (memorySnippet && memorySnippet.trim().length > 0) {
      sections.push(memorySnippet.trim());
    }
    if (specSnippet && specSnippet.trim().length > 0) {
      sections.push(specSnippet.trim());
    }
    if (astSnippet && astSnippet.trim().length > 0) {
      sections.push(astSnippet.trim());
      sections.push(`Target symbol pre-resolved above in [HELIX UNIVERSAL 100% AST TARGET]; apply edit directly without re-reading.`);
    }

    if (sections.length === 0) return null;

    return sections.join('\n\n').trim();
  }
}

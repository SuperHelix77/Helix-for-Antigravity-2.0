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

const CACHE_DIR = path.join(STATE_DIR, 'cache');
try { fs.mkdirSync(CACHE_DIR, { recursive: true, mode: 0o700 }); } catch {}

const STATIC_PROTOCOL_HEADER = Object.freeze([
  `[HELIX 2.0 PROTOCOL ACTIVATED - ZERO-BLOAT EPHEMERAL CONTEXT]`,
  `• Execution: STRICT 1-FLOW: Max 1-2 invocations per turn. Group inspection, edits, and verification into a single parallel compound step.`,
  `• Quota & Output: Dense answers (<150 words). Anchor edit targets to 2-3 lines max. Zero reassurance checks.`,
  `• Reasoning: [S] (State) → [T] (Target) → [A] (Action). Use logic operators (→ implies, ⊨ verifies, ¬ not, Δ diff). Omit narrative filler.`
]);

/**
 * Helix Context Sharpener
 * 
 * 1. Automatically extracts and evacuates intermediate tool output / settled facts
 *    into deterministic SQLite memory (~/.helix/memory.sqlite).
 * 2. Deterministically retrieves only the most relevant memories for the current prompt.
 * 3. Inlines AST loci with 100% precision.
 * 4. Automatically intercepts newly installed plugins, skills, and MCP servers to keep them lazy.
 * 5. Injects context as an ephemeral message so that transcript.jsonl NEVER bloats.
 */
export class Helix2ContextSharpener {
  constructor({ memory, stateDir = STATE_DIR, lazyManager, preAnalyzer, transcriptShaper } = {}) {
    this.memory = memory || new DeterministicMemory(stateDir);
    this.stateDir = stateDir;
    this.cacheDir = path.join(stateDir, 'cache');
    try { fs.mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 }); } catch {}
    this.lazyManager = lazyManager || new Helix2LazyManager();
    this.preAnalyzer = preAnalyzer || new Helix2SpeculativePreAnalyzer();
    this.transcriptShaper = transcriptShaper || new Helix2TranscriptShaper({ maxUncompactedBytes: 20 * 1024, retainRecentSteps: 3, archiveThresholdLines: 12 });
  }

  /**
   * Evacuate completed, verbose steps into SQLite memory.
   */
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
    // Process new lines from lastStep up to the second-to-last (leave the very latest active turn alone)
    const scanEnd = Math.max(0, lines.length - 1);
    for (let i = lastStep; i < scanEnd; i++) {
      try {
        const item = JSON.parse(lines[i]);
        const stepIdx = item.step_index ?? i;

        // Evacuate user directives into memory: strictly filter to architectural requirements and decisions
        if (item.type === 'USER_INPUT' && item.content && typeof item.content === 'string') {
          const reqMatch = item.content.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
          const req = (reqMatch ? reqMatch[1] : item.content).trim();
          const isQuestion = req.includes('?') || /^(?:what|why|how|when|where|who|is|are|can|could|would|should|did|do|does)\b/i.test(req);
          const isArchitecturalDirective = /^(?:RULE|INVARIANT|PROTOCOL|DECISION|CONSTRAINT|REQUIREMENT):/i.test(req) ||
            (/\b(?:must|always|never|strictly|protocol|architect|rule|constraint|invariant|quota|limit|governor|optimize|speed|latency)\b/i.test(req) && !isQuestion);
          if (isArchitecturalDirective && req.length >= 10 && req.length < 250) {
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

        // Evacuate only verified task conclusions and milestones, not mechanical tool invocations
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

  /**
   * Deterministically retrieve relevant memory items matching the current user prompt.
   * Near-zero token footprint: max 2 items, telegraphic 1-liners.
   */
  retrieveSharpContext({ workspaceDir, conversationId, userPrompt, limit = 2 }) {
    if (!userPrompt || typeof userPrompt !== 'string') return '';
    const home = os.homedir();
    const isGenericDir = !workspaceDir || workspaceDir === '/' || workspaceDir === home || workspaceDir === path.join(home, '.gemini/antigravity/scratch');
    const project = (!isGenericDir && fs.existsSync(workspaceDir))
      ? path.basename(workspaceDir)
      : (conversationId ? `session-${conversationId.slice(0, 16)}` : 'default');
    
    // Search scope: current project, helix, and global directives
    const projects = [project];
    if (project !== 'helix') projects.push('helix');
    if (project !== 'global') projects.push('global');
    
    // Extract domain search terms (words >= 4 chars, strictly excluding conversational stop words)
    const words = userPrompt.match(/\b[a-zA-Z_][a-zA-Z0-9_-]{3,}\b/g) || [];
    const stopWords = new Set([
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
      'directive', 'decision', 'settled', 'milestone', 'sealed', 'steps', 'step'
    ]);
    const queryTerms = words.filter(w => !stopWords.has(w.toLowerCase())).slice(0, 6);
    
    // High-precision entity gate: Only search memory if prompt mentions a code symbol,
    // class, function, filename, error code, or at least 2 distinct technical terms
    const hasCodeEntity = /\b([A-Z][a-zA-Z0-9]+[A-Z0-9][a-zA-Z0-9]*|[a-z0-9]+_[a-z0-9_]+|[a-zA-Z0-9_/\\-]+\.[a-z0-9]{2,4}|[A-Z]{1,4}[-_]?[0-9]{2,5})\b/.test(userPrompt);
    if (!hasCodeEntity && queryTerms.length < 2) return '';
    if (queryTerms.length === 0 || (userPrompt.trim().length < 20 && queryTerms.length < 2)) return '';
    const query = queryTerms.join(' ');

    try {
      const results = this.memory.search({ project: projects, query, limit, expand: false });
      if (!results || results.length === 0) return '';

      // Near-zero token format: single compact line per item with de-duplicated body (<20 tok)
      const items = results.map(r => {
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

  /**
   * Automatically classify task complexity to allocate dynamic reasoning effort.
   * Prevents burning 5,000+ reasoning tokens on trivial lookups, queries, or single-line fixes.
   */
  classifyTaskComplexity({ userPrompt = '', astSnippet = '', specSnippet = '' }) {
    // Strip XML tags and metadata to get the actual user request text
    const cleanPrompt = (userPrompt || '')
      .replace(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i, '$1')
      .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
      .toLowerCase()
      .trim();

    // 1. Surgical tier: Exact symbol locus is pre-resolved (~1,000 tokens)
    if (astSnippet && astSnippet.includes('[HELIX UNIVERSAL 100% AST TARGET]')) {
      return {
        tier: 'SURGICAL',
        guidance: `Adaptive Reasoning Budget: SURGICAL (~1,000 tokens). Exact symbol locus is pre-resolved above. Formulate the minimal linear patch directly without repository exploration.`
      };
    }

    // 2. Heavy Architectural Tier: Explicitly requested complex overhaul (Full capacity)
    const isHeavyArchitecture = /\b(?:refactor|architect|redesign|migrate|migration|overhaul|system\s+design|rearchitect)\b/i.test(cleanPrompt);
    if (isHeavyArchitecture) {
      return {
        tier: 'DEEP',
        guidance: `Adaptive Reasoning Budget: THOROUGH. Complex or multi-component requirements. Rigorously analyze invariants, error cases, and dependencies before acting.`
      };
    }

    // 3. Default to MINIMAL (<500 thinking tokens): chat, feedback, status, fixes, reviews, queries
    return {
      tier: 'MINIMAL',
      guidance: `Adaptive Reasoning Budget: MINIMAL (<500 tokens). Focus on concise, direct action without deep exploratory deliberation.`
    };
  }

  /**
   * Build the complete ephemeral context for PreInvocation hook.
   */
  shapePreInvocation({ workspaceDir, transcriptPath, conversationId, latestUserPrompt }) {
    // 0. Auto-sync lazy manager (scopes newly added plugins/MCPs, matches JIT skills)
    let jitContext = '';
    try {
      const syncResult = this.lazyManager.autoSync({ userPrompt: latestUserPrompt });
      if (syncResult && syncResult.jitMatches && syncResult.jitMatches.length > 0) {
        jitContext = this.lazyManager.formatJitContext(syncResult.jitMatches) || '';
      }
    } catch {}

    // 1. Evacuate stale context to SQLite & auto-shape transcript (<15ms synchronous)
    this.evacuateStaleContext({ transcriptPath, workspaceDir, conversationId });
    try {
      if (transcriptPath && fs.existsSync(transcriptPath)) {
        if (this.transcriptShaper.needsShaping(transcriptPath)) {
          this.transcriptShaper.shapeTranscript({ transcriptPath });
        }
      }
    } catch {}

    // 2. Retrieve relevant sharp memory
    const memorySnippet = this.retrieveSharpContext({ workspaceDir, conversationId, userPrompt: latestUserPrompt });

    // 3. Extract AST symbol locus with 100% precision
    let astSnippet = '';
    if (workspaceDir && latestUserPrompt) {
      try {
        astSnippet = extractTargetContext(workspaceDir, latestUserPrompt);
      } catch {}
    }

    // 4. Speculative Pre-Analysis (Working tree diff, prompt target symbols, and recent errors)
    let specSnippet = '';
    try {
      specSnippet = this.preAnalyzer.analyzeWorkspace({
        workspaceDir,
        userPrompt: latestUserPrompt,
        transcriptPath
      });
    } catch {}

    // Structure prompt for Maximum Prompt Cache Hit Rate:
    // [1] Static Protocol Header & Invariants (100% byte-stable prefix across all turns)
    // [2] Stable JIT Tools & Skills (stable per task type)
    // [3] Dynamic Tail (Dynamic AST target locus, retrieved memory, speculative workspace delta)
    const staticHeader = STATIC_PROTOCOL_HEADER;

    const stableSections = [];
    if (jitContext && jitContext.trim().length > 0) {
      stableSections.push(jitContext.trim());
    }

    const dynamicTail = [];
    if (memorySnippet && memorySnippet.trim().length > 0) {
      dynamicTail.push(memorySnippet.trim());
    }
    if (specSnippet && specSnippet.trim().length > 0) {
      dynamicTail.push(specSnippet.trim());
    }
    if (astSnippet && astSnippet.trim().length > 0) {
      dynamicTail.push(astSnippet.trim());
      dynamicTail.push(`CRITICAL EFFICIENCY DIRECTIVE: The exact target symbol has been pre-resolved above in [HELIX UNIVERSAL 100% AST TARGET]. Do NOT invoke read_file or grep to inspect it again. Formulate your minimal edit and invoke edit_file or a compound execution directly on Turn 1!`);
    }

    // 5. Automated Dynamic Reasoning Allocation (Adaptive Budget)
    const complexity = this.classifyTaskComplexity({
      userPrompt: latestUserPrompt,
      astSnippet,
      specSnippet
    });
    dynamicTail.push(complexity.guidance);

    if (stableSections.length === 0 && dynamicTail.length === 0) return null;

    const allSections = [...staticHeader, ...stableSections, ...dynamicTail];
    const sharpContext = allSections.join('\n\n');

    return sharpContext;
  }
}

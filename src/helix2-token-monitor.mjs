import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { privateDirectory } from './local-state.mjs';
import { STATE_DIR } from './paths.mjs';

/**
 * Helix2TokenMonitor
 *
 * Zero-cost offline telemetry ledger for Antigravity + Gemini 4 / Codex / Claude sessions.
 * Tracks real prompt/cache/output tokens (no artificial baseline) and real tool-compression
 * savings in ~/.helix/memory.sqlite.
 */
export class Helix2TokenMonitor {
  constructor({ directory } = {}) {
    this.directory = directory || process.env.HELIX_HOME || STATE_DIR;
    const dbFile = path.join(privateDirectory(this.directory), 'memory.sqlite');
    this.db = new DatabaseSync(dbFile);
    try {
      this.db.exec('PRAGMA busy_timeout = 2000; PRAGMA journal_mode = WAL;');
    } catch {}
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS token_audit_ledger(
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          step_index INTEGER NOT NULL,
          input_tokens INTEGER NOT NULL,
          cache_read_tokens INTEGER NOT NULL,
          output_tokens INTEGER NOT NULL,
          total_tokens INTEGER NOT NULL,
          baseline_tokens INTEGER NOT NULL,
          saved_percent REAL NOT NULL,
          timestamp INTEGER NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_token_ledger_unique ON token_audit_ledger(conversation_id, step_index);
        CREATE INDEX IF NOT EXISTS idx_token_ledger_conv ON token_audit_ledger(conversation_id);
      `);
    } catch {}

    // Schema-safe migrations for existing installations
    for (const ddl of [
      'ALTER TABLE token_audit_ledger ADD COLUMN model_name TEXT',
      'ALTER TABLE token_audit_ledger ADD COLUMN cache_hit_percent REAL DEFAULT 0',
      'ALTER TABLE token_audit_ledger ADD COLUMN effective_billable_tokens INTEGER DEFAULT 0',
      'ALTER TABLE token_audit_ledger ADD COLUMN tool_saved_tokens INTEGER DEFAULT 0'
    ]) {
      try { this.db.exec(ddl); } catch {}
    }

    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS tool_savings_ledger(
          id TEXT PRIMARY KEY,
          conversation_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          category TEXT NOT NULL,
          raw_bytes INTEGER NOT NULL,
          shaped_bytes INTEGER NOT NULL,
          saved_bytes INTEGER NOT NULL,
          est_saved_tokens INTEGER NOT NULL,
          detail TEXT,
          timestamp INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_tool_savings_conv ON tool_savings_ledger(conversation_id);
      `);
    } catch {}
  }

  close() {
    try { this.db.close(); } catch {}
  }

  /**
   * Records real tool-compression or read-bounding savings.
   */
  recordToolSavings({
    conversationId = 'default',
    toolName = 'run_command',
    category = 'generic',
    rawBytes = 0,
    shapedBytes = 0,
    detail = ''
  }) {
    const raw = Math.max(0, Math.round(Number(rawBytes) || 0));
    const shaped = Math.max(0, Math.round(Number(shapedBytes) || 0));
    const savedBytes = Math.max(0, raw - shaped);
    if (savedBytes <= 0) {
      return { recorded: false, savedBytes: 0, estSavedTokens: 0 };
    }
    const estSavedTokens = Math.round(savedBytes / 4);
    try {
      this.db.prepare(`
        INSERT INTO tool_savings_ledger (id, conversation_id, tool_name, category, raw_bytes, shaped_bytes, saved_bytes, est_saved_tokens, detail, timestamp)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        randomUUID(),
        String(conversationId || 'default'),
        String(toolName || 'run_command'),
        String(category || 'generic'),
        raw,
        shaped,
        savedBytes,
        estSavedTokens,
        detail ? String(detail).slice(0, 200) : null,
        Date.now()
      );
      return { recorded: true, savedBytes, estSavedTokens };
    } catch (e) {
      return { recorded: false, error: e.message };
    }
  }

  /**
   * Reads recent PLANNER_RESPONSE steps from transcript_full.jsonl or transcript.jsonl
   * and records real token usage and honest savings into SQLite.
   */
  recordStepMetrics({ transcriptPath, conversationId = 'default', modelName = null, cacheDiscountFactor = 0.10 }) {
    if (!transcriptPath) return { recorded: false, reason: 'no_transcript_path' };

    const fullPath = transcriptPath.replace(/transcript\.jsonl$/, 'transcript_full.jsonl');
    const targetPath = fs.existsSync(fullPath) ? fullPath : transcriptPath;
    if (!fs.existsSync(targetPath)) return { recorded: false, reason: 'file_not_found' };

    try {
      const stat = fs.statSync(targetPath);
      const readSize = Math.min(stat.size, 256 * 1024);
      const buffer = Buffer.alloc(readSize);
      const fd = fs.openSync(targetPath, 'r');
      fs.readSync(fd, buffer, 0, readSize, Math.max(0, stat.size - readSize));
      fs.closeSync(fd);

      const lines = buffer.toString('utf8').split('\n');
      const candidates = [];
      let detectedModel = modelName || null;

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) continue;
        try {
          const item = JSON.parse(trimmed);
          if (!detectedModel && item.type === 'USER_INPUT' && typeof item.content === 'string') {
            const m = item.content.match(/`Model Selection` from .*? to ([^.\n]+)/);
            if (m && m[1]) detectedModel = m[1].trim();
          }
          if (item.model || item.model_name || item.modelId) {
            detectedModel = item.model || item.model_name || item.modelId;
          }
          if (item.type === 'PLANNER_RESPONSE' && (item.input_tokens !== undefined || item.cache_read_tokens !== undefined)) {
            candidates.push(item);
          }
        } catch {}
      }

      if (candidates.length === 0) return { recorded: false, reason: 'no_metrics_found' };

      const convId = String(conversationId || 'default');
      const existingRows = this.db.prepare('SELECT step_index FROM token_audit_ledger WHERE conversation_id=?').all(convId);
      const existingSteps = new Set(existingRows.map(r => r.step_index));

      const toolRow = this.db.prepare('SELECT COALESCE(SUM(est_saved_tokens), 0) AS s FROM tool_savings_ledger WHERE conversation_id=?').get(convId);
      const convToolSavedTokens = toolRow ? (toolRow.s || 0) : 0;

      const insertStmt = this.db.prepare(`
        INSERT INTO token_audit_ledger (
          id, conversation_id, step_index, input_tokens, cache_read_tokens, output_tokens,
          total_tokens, baseline_tokens, saved_percent, timestamp,
          model_name, cache_hit_percent, effective_billable_tokens, tool_saved_tokens
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      let inserted = 0;
      let latestResult = null;
      const now = Date.now();

      for (const item of candidates) {
        const stepIndex = item.step_index || 0;
        if (existingSteps.has(stepIndex)) continue;

        const inputTokens = item.input_tokens || 0;
        const cacheReadTokens = item.cache_read_tokens || 0;
        const outputTokens = item.output_tokens || 0;
        const totalTokens = inputTokens + cacheReadTokens + outputTokens;
        const promptTokens = inputTokens + cacheReadTokens;
        const cacheHitPercent = promptTokens > 0
          ? Number(((cacheReadTokens / promptTokens) * 100).toFixed(2))
          : 0;
        const effectiveBillableTokens = inputTokens + Math.round(cacheReadTokens * cacheDiscountFactor) + outputTokens;
        const baselineTokens = totalTokens + convToolSavedTokens;
        const savedPercent = baselineTokens > 0
          ? Number((((baselineTokens - effectiveBillableTokens) / baselineTokens) * 100).toFixed(2))
          : 0;

        insertStmt.run(
          randomUUID(),
          convId,
          stepIndex,
          inputTokens,
          cacheReadTokens,
          outputTokens,
          totalTokens,
          baselineTokens,
          savedPercent,
          now,
          detectedModel,
          cacheHitPercent,
          effectiveBillableTokens,
          convToolSavedTokens
        );
        existingSteps.add(stepIndex);
        inserted++;
        latestResult = {
          conversationId: convId,
          stepIndex,
          inputTokens,
          cacheReadTokens,
          outputTokens,
          totalTokens,
          baselineTokens,
          effectiveBillableTokens,
          cacheHitPercent,
          toolSavedTokens: convToolSavedTokens,
          savedPercent,
          modelName: detectedModel
        };
      }

      if (inserted === 0) {
        const last = candidates[candidates.length - 1];
        return { recorded: false, reason: 'already_recorded', stepIndex: last.step_index || 0 };
      }

      return { recorded: true, inserted, ...latestResult };
    } catch (e) {
      return { recorded: false, error: e.message };
    }
  }

  /**
   * Retrieves summary audit statistics for a conversation with backwards-compatible fields.
   */
  getConversationSummary(conversationId) {
    const summary = this.getGlobalSummary({ conversationId });
    if (summary.error) return summary;
    let latestStep = null;
    try {
      latestStep = this.db.prepare(
        'SELECT * FROM token_audit_ledger WHERE conversation_id=? ORDER BY step_index DESC LIMIT 1'
      ).get(String(conversationId || 'default')) || null;
    } catch {}
    return {
      ...summary,
      totalSteps: summary.tokenSteps.count,
      totalTokens: summary.tokenSteps.totalTokens,
      totalBaseline: summary.tokenSteps.totalTokens + summary.cumulativeAvoidedContextTokens,
      overallSavedPercent: summary.combinedEffectiveSavingsPercent,
      latestStep
    };
  }

  /**
   * Retrieves global or per-conversation honest token and tool-compression telemetry.
   */
  getGlobalSummary({ conversationId = null } = {}) {
    try {
      const whereClause = conversationId ? ' WHERE conversation_id=?' : '';
      const params = conversationId ? [conversationId] : [];

      const stepAgg = this.db.prepare(`
        SELECT
          COUNT(*) AS count,
          COALESCE(SUM(input_tokens), 0) AS inputTokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens,
          COALESCE(SUM(output_tokens), 0) AS outputTokens,
          COALESCE(SUM(total_tokens), 0) AS totalTokens,
          COALESCE(SUM(CASE WHEN effective_billable_tokens > 0 THEN effective_billable_tokens ELSE input_tokens + ROUND(cache_read_tokens * 0.10) + output_tokens END), 0) AS effectiveBillableTokens,
          COALESCE(AVG(cache_hit_percent), 0) AS avgCacheHitPercent
        FROM token_audit_ledger${whereClause}
      `).get(...params);

      const effectiveBillableTokens = stepAgg.effectiveBillableTokens || 0;

      const modelRows = this.db.prepare(`
        SELECT COALESCE(model_name, 'unknown') AS model, COUNT(*) AS steps,
               COALESCE(SUM(total_tokens), 0) AS totalTokens
        FROM token_audit_ledger${whereClause}
        GROUP BY COALESCE(model_name, 'unknown')
        ORDER BY steps DESC
      `).all(...params);

      const toolAgg = this.db.prepare(`
        SELECT
          COUNT(*) AS count,
          COALESCE(SUM(raw_bytes), 0) AS rawBytes,
          COALESCE(SUM(shaped_bytes), 0) AS shapedBytes,
          COALESCE(SUM(saved_bytes), 0) AS savedBytes,
          COALESCE(SUM(est_saved_tokens), 0) AS estSavedTokens
        FROM tool_savings_ledger${whereClause}
      `).get(...params);

      const categoryRows = this.db.prepare(`
        SELECT category, COUNT(*) AS count,
               COALESCE(SUM(raw_bytes), 0) AS rawBytes,
               COALESCE(SUM(shaped_bytes), 0) AS shapedBytes,
               COALESCE(SUM(saved_bytes), 0) AS savedBytes,
               COALESCE(SUM(est_saved_tokens), 0) AS estSavedTokens
        FROM tool_savings_ledger${whereClause}
        GROUP BY category
        ORDER BY savedBytes DESC
      `).all(...params);

      const compressionPercent = toolAgg.rawBytes > 0
        ? Number(((toolAgg.savedBytes / toolAgg.rawBytes) * 100).toFixed(2))
        : 0;

      const stepToolRow = this.db.prepare(`
        SELECT COALESCE(SUM(tool_saved_tokens), 0) AS stepAvoided
        FROM token_audit_ledger${whereClause}
      `).get(...params);

      const cumulativeAvoidedContextTokens = Math.max(
        toolAgg.estSavedTokens || 0,
        stepToolRow?.stepAvoided || 0
      );

      const denom = (stepAgg.totalTokens || 0) + cumulativeAvoidedContextTokens;
      const combinedEffectiveSavingsPercent = denom > 0
        ? Number((((denom - effectiveBillableTokens) / denom) * 100).toFixed(2))
        : compressionPercent;

      const promptTotal = (stepAgg.inputTokens || 0) + (stepAgg.cacheReadTokens || 0);
      const weightedCacheHitPercent = promptTotal > 0
        ? Number((((stepAgg.cacheReadTokens || 0) / promptTotal) * 100).toFixed(2))
        : 0;

      return {
        conversationId,
        tokenSteps: {
          count: stepAgg.count || 0,
          inputTokens: stepAgg.inputTokens || 0,
          cacheReadTokens: stepAgg.cacheReadTokens || 0,
          outputTokens: stepAgg.outputTokens || 0,
          totalTokens: stepAgg.totalTokens || 0,
          effectiveBillableTokens,
          avgCacheHitPercent: weightedCacheHitPercent || Number((stepAgg.avgCacheHitPercent || 0).toFixed(2)),
          models: modelRows
        },
        toolSavings: {
          count: toolAgg.count || 0,
          rawBytes: toolAgg.rawBytes || 0,
          shapedBytes: toolAgg.shapedBytes || 0,
          savedBytes: toolAgg.savedBytes || 0,
          compressionPercent,
          estSavedTokens: toolAgg.estSavedTokens || 0,
          byCategory: categoryRows
        },
        cumulativeAvoidedContextTokens,
        combinedEffectiveSavingsPercent
      };
    } catch (e) {
      return { error: e.message };
    }
  }
}

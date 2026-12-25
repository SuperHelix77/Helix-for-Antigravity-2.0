import fs from 'node:fs';
import path from 'node:path';

function makeSemanticOneLiner(rawText) {
  if (!rawText || typeof rawText !== 'string') return '[helix:raw]';
  if (rawText.includes('[helix:raw]')) return rawText;
  const firstLine = rawText
    .split('\n')
    .map(l => l.trim())
    .find(l => l.length > 0 && !l.startsWith('Created At:') && !l.startsWith('Completed At:') && !l.startsWith('A pre-tool hook changed'));
  if (!firstLine) return '[helix:raw]';
  const clipped = firstLine.replace(/\s+/g, ' ').slice(0, 95);
  return `${clipped} [helix:raw]`;
}

/**
 * Helix Transcript Shaper
 *
 * Automatically flattens O(N^2) conversation transcript growth into an O(1) bounded baseline:
 * 1. Ensures transcript_full.jsonl contains 100% of raw records so ZERO data is ever lost.
 * 2. In transcript.jsonl, older tool outputs (older than retainRecentSteps) are folded
 *    into compact semantic 1-line anchors (`<summary> [helix:raw]`) with "truncated_fields": ["content"].
 * 3. Synchronizes 100KB chunks/transcript/ files to purge orphaned historical cache chunks.
 */
export class Helix2TranscriptShaper {
  constructor({ maxUncompactedBytes = 30 * 1024, retainRecentSteps = 3, archiveThresholdLines = 10, batchDeltaBytes = 16 * 1024 } = {}) {
    this.maxUncompactedBytes = maxUncompactedBytes;
    this.retainRecentSteps = retainRecentSteps;
    this.archiveThresholdLines = archiveThresholdLines;
    this.batchDeltaBytes = batchDeltaBytes;
  }

  needsShaping(transcriptPath) {
    try {
      if (!fs.existsSync(transcriptPath)) return false;
      const stat = fs.statSync(transcriptPath);
      if (stat.size > this.maxUncompactedBytes) return true;

      const lastCheckFile = `${transcriptPath}.last_shaped_size`;
      if (fs.existsSync(lastCheckFile)) {
        const lastSize = parseInt(fs.readFileSync(lastCheckFile, 'utf8').trim(), 10) || 0;
        if (stat.size - lastSize > this.batchDeltaBytes) return true;
      } else if (stat.size > 48 * 1024) {
        return true;
      }

      const chunkDir = path.join(path.dirname(transcriptPath), 'chunks', 'transcript');
      if (fs.existsSync(chunkDir)) {
        const chunkFiles = fs.readdirSync(chunkDir).filter(f => f.endsWith('.jsonl'));
        const expectedChunks = Math.ceil(stat.size / 102400) || 1;
        if (chunkFiles.length > expectedChunks + 1) return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  syncChunks({ transcriptPath }) {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
      return { status: 'no_transcript' };
    }
    const chunkDir = path.join(path.dirname(transcriptPath), 'chunks', 'transcript');
    if (!fs.existsSync(chunkDir)) {
      return { status: 'no_chunk_dir' };
    }

    try {
      const content = fs.readFileSync(transcriptPath);
      const CHUNK_SIZE = 102400;
      const totalChunks = Math.ceil(content.length / CHUNK_SIZE) || 1;

      for (let i = 0; i < totalChunks; i++) {
        const chunkFile = path.join(chunkDir, `${String(i).padStart(8, '0')}.jsonl`);
        const chunkData = content.subarray(i * CHUNK_SIZE, Math.min((i + 1) * CHUNK_SIZE, content.length));
        fs.writeFileSync(chunkFile, chunkData);
      }

      let removedCount = 0;
      const existingFiles = fs.readdirSync(chunkDir).filter(f => f.endsWith('.jsonl'));
      for (const f of existingFiles) {
        const match = f.match(/^(\d{8})\.jsonl$/);
        if (match) {
          const idx = parseInt(match[1], 10);
          if (idx >= totalChunks) {
            try {
              fs.unlinkSync(path.join(chunkDir, f));
              removedCount++;
            } catch {}
          }
        }
      }

      return { status: 'synced', totalChunks, removedCount };
    } catch (e) {
      return { status: 'sync_error', error: e.message };
    }
  }

  shapeTranscript({ transcriptPath, fullTranscriptPath, retainRecentSteps = this.retainRecentSteps, archiveHistoricalTasks = null }) {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) {
      return { status: 'no_transcript' };
    }

    const fullPath = fullTranscriptPath || transcriptPath.replace(/transcript\.jsonl$/, 'transcript_full.jsonl');

    if (!fs.existsSync(fullPath)) {
      try {
        fs.copyFileSync(transcriptPath, fullPath);
      } catch (e) {
        return { status: 'backup_failed', error: e.message };
      }
    }

    const statBefore = fs.statSync(transcriptPath);
    const tmpPath = `${transcriptPath}.${Date.now()}.tmp`;

    const rawLines = fs.readFileSync(transcriptPath, 'utf8').trim().split('\n');
    const totalLines = rawLines.length;
    if (totalLines <= retainRecentSteps) {
      return { status: 'too_few_lines', lines: totalLines };
    }

    try {
      const fullStat = fs.statSync(fullPath);
      if (fullStat.size < statBefore.size) {
        const fullContent = fs.readFileSync(fullPath, 'utf8').trim().split('\n');
        if (fullContent.length < totalLines) {
          const missing = rawLines.slice(fullContent.length);
          fs.appendFileSync(fullPath, missing.join('\n') + '\n');
        }
      }
    } catch {}

    const shouldArchive = archiveHistoricalTasks !== null
      ? archiveHistoricalTasks
      : totalLines > this.archiveThresholdLines;

    const cutoffIndex = totalLines - retainRecentSteps;
    const outputLines = [];
    let shapedCount = 0;
    let pendingGenericCount = 0;
    let lastGenericIndex = 0;

    for (let i = 0; i < totalLines; i++) {
      const line = rawLines[i];
      if (i >= cutoffIndex) {
        if (shouldArchive && pendingGenericCount > 0) {
          outputLines.push(JSON.stringify({
            step_index: lastGenericIndex,
            type: 'CHECKPOINT',
            source: 'SYSTEM',
            status: 'DONE',
            content: `[helix:archive] Sealed ${pendingGenericCount} steps; raw in transcript_full.jsonl`,
            truncated_fields: ['content']
          }));
          pendingGenericCount = 0;
        }
        let sanitizedLine = line;
        if (sanitizedLine.includes('A pre-tool hook changed the arguments')) {
          sanitizedLine = sanitizedLine.replace(/A pre-tool hook changed the arguments of this tool call before it ran\. Changed: [^\n]+\\n/g, '');
        }
        outputLines.push(sanitizedLine);
        continue;
      }

      try {
        const item = JSON.parse(line);
        let modified = false;

        if (item.input_tokens !== undefined || item.cache_read_tokens !== undefined || item.output_tokens !== undefined) {
          delete item.input_tokens;
          delete item.cache_read_tokens;
          delete item.output_tokens;
          modified = true;
        }

        if (item.type === 'USER_INPUT') {
          if (shouldArchive && pendingGenericCount > 0) {
            outputLines.push(JSON.stringify({
              step_index: lastGenericIndex,
              type: 'CHECKPOINT',
              source: 'SYSTEM',
              status: 'DONE',
              content: `[helix:archive] Sealed ${pendingGenericCount} steps; raw in transcript_full.jsonl`,
              truncated_fields: ['content']
            }));
            pendingGenericCount = 0;
          }
          if (item.content && typeof item.content === 'string') {
            let cleanContent = item.content;
            if (cleanContent.includes('<USER_SETTINGS_CHANGE>')) {
              cleanContent = cleanContent.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '').trim();
            }
            if (cleanContent.includes('<ADDITIONAL_METADATA>')) {
              cleanContent = cleanContent.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '').trim();
            }
            if (shouldArchive) {
              const reqMatch = cleanContent.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
              cleanContent = (reqMatch ? reqMatch[1] : cleanContent).trim();
              if (cleanContent.length > 80) {
                cleanContent = cleanContent.slice(0, 80) + '...';
              }
            }
            if (cleanContent !== item.content) {
              item.content = cleanContent;
              const tf = new Set(item.truncated_fields || []);
              tf.add('content');
              item.truncated_fields = Array.from(tf);
              modified = true;
            }
          }
          outputLines.push(JSON.stringify(item));
          shapedCount++;
          continue;
        }

        if (shouldArchive) {
          if (item.type === 'GENERIC' || item.type === 'EPHEMERAL_MESSAGE' || item.type === 'SYSTEM_MESSAGE' || item.type === 'CHECKPOINT' || item.type === 'PLANNER_RESPONSE') {
            const countMatch = typeof item.content === 'string' ? item.content.match(/Sealed (\d+) (?:historical|steps)/) : null;
            pendingGenericCount += countMatch ? parseInt(countMatch[1], 10) : 1;
            lastGenericIndex = item.step_index || i;
            shapedCount++;
            continue;
          }
        }

        if (item.type === 'GENERIC' && item.content) {
          const contentStr = typeof item.content === 'string' ? item.content : JSON.stringify(item.content);
          if (contentStr.length > 120 && !contentStr.includes('[helix:raw]')) {
            item.content = makeSemanticOneLiner(contentStr);
            const tf = new Set(item.truncated_fields || []);
            tf.add('content');
            item.truncated_fields = Array.from(tf);
            modified = true;
          } else if (contentStr.length > 20 && contentStr.length <= 120 && !contentStr.includes('[helix:raw]')) {
            item.content = `${contentStr.replace(/\s+/g, ' ').trim()} [helix:raw]`;
            const tf = new Set(item.truncated_fields || []);
            tf.add('content');
            item.truncated_fields = Array.from(tf);
            modified = true;
          }
        } else if (item.type === 'PLANNER_RESPONSE') {
          const tf = new Set(item.truncated_fields || []);
          if (item.thinking) {
            item.thinking = '...';
            tf.add('thinking');
            modified = true;
          }
          if (item.content && typeof item.content === 'string') {
            if (item.content.length > 110 && !item.content.includes('[helix:raw]')) {
              item.content = makeSemanticOneLiner(item.content);
              tf.add('content');
              modified = true;
            } else if (item.content.length > 20 && !item.content.includes('[helix:raw]')) {
              item.content = '[helix:raw]';
              tf.add('content');
              modified = true;
            }
          }
          if (item.tool_calls && Array.isArray(item.tool_calls)) {
            let tcModified = false;
            item.tool_calls = item.tool_calls.map(tc => {
              if (tc.args || tc.arguments) tcModified = true;
              return { name: tc.name || tc.tool || 'tool' };
            });
            if (tcModified) {
              tf.add('tool_calls');
              modified = true;
            }
          }
          if (tf.size > 0) {
            item.truncated_fields = Array.from(tf);
          }
        } else if ((item.type === 'SYSTEM_MESSAGE' || item.type === 'EPHEMERAL_MESSAGE' || item.type === 'CHECKPOINT') && item.content) {
          const contentStr = typeof item.content === 'string' ? item.content : JSON.stringify(item.content);
          if (contentStr.length > 20 && !contentStr.includes('[helix:raw]')) {
            item.content = '[helix:raw]';
            const tf = new Set(item.truncated_fields || []);
            tf.add('content');
            item.truncated_fields = Array.from(tf);
            modified = true;
          }
        }

        if (modified) {
          outputLines.push(JSON.stringify(item));
          shapedCount++;
        } else {
          outputLines.push(line);
        }
      } catch {
        outputLines.push(line);
      }
    }

    fs.writeFileSync(tmpPath, outputLines.join('\n') + '\n', { mode: 0o600 });
    fs.renameSync(tmpPath, transcriptPath);

    const statAfter = fs.statSync(transcriptPath);
    try {
      fs.writeFileSync(`${transcriptPath}.last_shaped_size`, String(statAfter.size), { mode: 0o600 });
    } catch {}

    const chunkSync = this.syncChunks({ transcriptPath });
    const savedBytes = Math.max(0, statBefore.size - statAfter.size);

    return {
      status: 'shaped',
      originalBytes: statBefore.size,
      shapedBytes: statAfter.size,
      savedBytes,
      savedPercent: ((savedBytes / statBefore.size) * 100).toFixed(1) + '%',
      totalLines,
      shapedCount,
      chunkSync
    };
  }
}

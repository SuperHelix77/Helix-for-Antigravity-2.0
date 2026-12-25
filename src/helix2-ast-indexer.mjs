import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const BRACE_LANG_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx',
  '.go', '.rs', '.swift', '.java', '.kt',
  '.c', '.h', '.cpp', '.cc', '.cxx', '.hpp', '.hh',
  '.m', '.mm', '.metal'
]);

/**
 * Helix2AstIndexer
 *
 * Provides surgical symbol-level inspection rather than reading 400-line blocks.
 * Extracts function, class, kernel, and method definitions across Python, JS/TS,
 * Go, Rust, Swift, C/C++, Objective-C++, and Metal with mtime caching.
 */
export class Helix2AstIndexer {
  constructor({ maxCacheEntries = 250 } = {}) {
    this.symbolCache = new Map();
    this.maxCacheEntries = maxCacheEntries;
  }

  extractSymbol(filePath, symbolName) {
    if (!fs.existsSync(filePath)) {
      throw new Error(`File does not exist: ${filePath}`);
    }

    const stat = fs.statSync(filePath);
    const cacheKey = `${filePath}:${stat.mtimeMs}:${symbolName}`;
    if (this.symbolCache.has(cacheKey)) {
      return this.symbolCache.get(cacheKey);
    }

    const content = fs.readFileSync(filePath, 'utf8');
    const ext = path.extname(filePath).toLowerCase();

    let result = null;
    if (ext === '.py') {
      result = this.#extractPythonSymbol(content, symbolName, filePath);
    } else if (BRACE_LANG_EXTS.has(ext)) {
      result = this.#extractBraceSymbol(content, symbolName, filePath);
    } else {
      result = this.#extractGenericSymbol(content, symbolName, filePath);
    }

    this.symbolCache.set(cacheKey, result);
    if (this.symbolCache.size > this.maxCacheEntries) {
      const firstKey = this.symbolCache.keys().next().value;
      this.symbolCache.delete(firstKey);
    }

    return result;
  }

  #extractPythonSymbol(content, symbolName, filePath) {
    const lines = content.split('\n');
    const bare = symbolName.split('.').pop();
    let startLine = -1;
    let baseIndent = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const match = line.match(/^(\s*)(?:async\s+)?(?:def|class)\s+([a-zA-Z0-9_]+)\b/);
      if (match && match[2] === bare) {
        startLine = i;
        baseIndent = match[1].length;
        break;
      }
    }

    if (startLine === -1) return null;

    let endLine = startLine;
    for (let i = startLine + 1; i < lines.length; i++) {
      const line = lines[i];
      if (line.trim() === '') continue;

      const currentIndent = line.search(/\S/);
      if (currentIndent !== -1 && currentIndent <= baseIndent) {
        break;
      }
      endLine = i;
    }

    const extractedCode = lines.slice(startLine, endLine + 1).join('\n');
    const digest = createHash('sha256').update(extractedCode, 'utf8').digest('hex');

    return {
      symbol: symbolName,
      filePath,
      startLine: startLine + 1,
      endLine: endLine + 1,
      totalLines: endLine - startLine + 1,
      code: extractedCode,
      sha256: digest
    };
  }

  #extractBraceSymbol(content, symbolName, filePath) {
    const lines = content.split('\n');
    const bare = symbolName.split('.').pop().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let startLine = -1;
    let isObjcContainer = false;

    const kwDecl = new RegExp(`(?:function|class|interface|struct|enum|type|trait|impl|protocol|actor|func|fn|const|let|var|export|@(?:interface|implementation|protocol))\\s+${bare}\\b`);
    const fnOrMethodDecl = new RegExp(`(?:^|[\\s*&:])${bare}\\s*\\(`);
    const objcMethodDecl = new RegExp(`^\\s*[-+]\\s*\\([^)]+\\)\\s*${bare}\\b`);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
      if (kwDecl.test(line) || objcMethodDecl.test(line)) {
        startLine = i;
        isObjcContainer = /^@(?:interface|implementation|protocol)\b/.test(trimmed);
        break;
      }
      if (fnOrMethodDecl.test(line) && (line.includes('{') || (lines[i + 1] || '').includes('{'))) {
        startLine = i;
        break;
      }
    }

    if (startLine === -1) {
      return this.#extractGenericSymbol(content, symbolName, filePath);
    }

    let endLine = startLine;
    if (isObjcContainer) {
      for (let i = startLine + 1; i < lines.length; i++) {
        endLine = i;
        if (/^\s*@end\b/.test(lines[i])) break;
      }
    } else {
      let openBraces = 0;
      let foundFirstBrace = false;
      for (let i = startLine; i < lines.length; i++) {
        const line = lines[i];
        for (let k = 0; k < line.length; k++) {
          const char = line[k];
          if (char === '/' && line[k + 1] === '/') break;
          if (char === '{') {
            openBraces++;
            foundFirstBrace = true;
          } else if (char === '}') {
            openBraces--;
          }
        }
        endLine = i;
        if (foundFirstBrace && openBraces <= 0) {
          break;
        }
      }
    }

    const extractedCode = lines.slice(startLine, endLine + 1).join('\n');
    const digest = createHash('sha256').update(extractedCode, 'utf8').digest('hex');

    return {
      symbol: symbolName,
      filePath,
      startLine: startLine + 1,
      endLine: endLine + 1,
      totalLines: endLine - startLine + 1,
      code: extractedCode,
      sha256: digest
    };
  }

  #extractGenericSymbol(content, symbolName, filePath) {
    const lines = content.split('\n');
    const bare = symbolName.split('.').pop();
    const index = lines.findIndex(l => l.includes(bare));
    if (index === -1) return null;

    const start = Math.max(0, index - 2);
    const end = Math.min(lines.length - 1, index + 25);
    const slice = lines.slice(start, end + 1).join('\n');

    return {
      symbol: symbolName,
      filePath,
      startLine: start + 1,
      endLine: end + 1,
      totalLines: end - start + 1,
      code: slice,
      sha256: createHash('sha256').update(slice).digest('hex')
    };
  }
}

/**
 * HyperSABMemory — Comment-Preserving JSONC Utilities
 * Supports // line comments, /* block comments * /, and trailing commas in
 * existing IDE MCP configs (.vscode/mcp.json, .cursor/mcp.json, .mcp.json)
 * with zero external dependencies and fail-closed validation.
 */

const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function decodeStrictUtf8(bytes: Buffer): string {
  try {
    return STRICT_UTF8_DECODER.decode(bytes);
  } catch (err) {
    throw new SyntaxError(`Invalid UTF-8 encoding: ${err instanceof Error ? err.message : String(err)}`);
  }
}

interface JsoncEntrySpan {
  key: string;
  keyStart: number;
  valueStart: number;
  valueEnd: number;
  commaAfter?: number;
}

interface ScannedObject {
  openBrace: number;
  closeBrace: number;
  entries: JsoncEntrySpan[];
  hasTrailingComma: boolean;
}

function stripBom(input: string): { hasBom: boolean; body: string } {
  if (input.startsWith('\uFEFF')) {
    return { hasBom: true, body: input.slice(1) };
  }
  return { hasBom: false, body: input };
}

function detectEol(text: string): string {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strips // line comments, /* block comments * /, and trailing commas before } or ]
 * while preserving strings and failing closed on unterminated strings or block comments.
 */
export function stripJsoncComments(input: string): string {
  const { body } = stripBom(input);
  let noComments = '';
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    const next = body[i + 1];

    if (inLineComment) {
      if (ch === '\r' || ch === '\n') {
        inLineComment = false;
        noComments += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      } else if (ch === '\r' || ch === '\n') {
        noComments += ch;
      }
      continue;
    }

    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }

    noComments += ch;
  }

  if (inString) {
    throw new SyntaxError('Unterminated string literal in JSONC');
  }
  if (inBlockComment) {
    throw new SyntaxError('Unterminated block comment in JSONC');
  }

  // Strip trailing commas outside strings before } or ], rejecting leading or double commas.
  let out = '';
  inString = false;
  escaped = false;
  let lastSig = '';
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
        lastSig = '"';
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let look = i + 1;
      while (look < noComments.length && /\s/.test(noComments[look])) {
        look += 1;
      }
      const canDropTrailingComma = lastSig !== '' && lastSig !== '{' && lastSig !== '[' && lastSig !== ',' && lastSig !== ':';
      if (canDropTrailingComma && (noComments[look] === '}' || noComments[look] === ']')) {
        continue;
      }
    }
    out += ch;
    if (!/\s/.test(ch)) {
      lastSig = ch;
    }
  }

  return out;
}

export function validateNoDuplicateKeys(input: string): void {
  const { body } = stripBom(input);
  const start = skipWsAndComments(body, 0);
  if (start < body.length) {
    scanValue(body, start, true);
  }
}

export function parseJsonc<T = unknown>(input: string): T {
  const parsed = JSON.parse(stripJsoncComments(input)) as T;
  validateNoDuplicateKeys(input);
  return parsed;
}

export function hasJsoncSyntax(input: string): boolean {
  const { body } = stripBom(input);
  try {
    JSON.parse(body);
    return false;
  } catch {
    parseJsonc(input);
    return true;
  }
}

export function skipWsAndComments(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (/\s/.test(ch)) {
      i += 1;
    } else if (ch === '/' && next === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
    } else if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      if (i >= text.length) throw new SyntaxError('Unterminated block comment');
      i += 2;
    } else {
      break;
    }
  }
  return i;
}

function scanStringEnd(text: string, quoteIdx: number): number {
  let i = quoteIdx + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
    } else if (ch === '"') {
      return i + 1;
    } else {
      i += 1;
    }
  }
  throw new SyntaxError('Unterminated string literal');
}

function scanCompositeEnd(text: string, openIdx: number): number {
  const closeChar = text[openIdx] === '{' ? '}' : ']';
  let depth = 0;
  let i = openIdx;
  while (i < text.length) {
    i = skipWsAndComments(text, i);
    if (i >= text.length) break;
    const ch = text[i];
    if (ch === '"') {
      i = scanStringEnd(text, i);
    } else if (ch === '{' || ch === '[') {
      depth += 1;
      i += 1;
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
      i += 1;
      if (depth === 0 && ch === closeChar) return i;
    } else {
      i += 1;
    }
  }
  throw new SyntaxError('Unterminated JSONC object or array');
}

function scanValue(text: string, start: number, recurse: boolean): { valueStart: number; valueEnd: number } {
  const valueStart = skipWsAndComments(text, start);
  if (valueStart >= text.length) {
    throw new SyntaxError('Unexpected end of JSONC input');
  }
  const ch = text[valueStart];
  if (ch === '"') return { valueStart, valueEnd: scanStringEnd(text, valueStart) };
  if (ch === '{') {
    return {
      valueStart,
      valueEnd: recurse ? scanObject(text, valueStart, true).closeBrace + 1 : scanCompositeEnd(text, valueStart)
    };
  }
  if (ch === '[') {
    if (!recurse) return { valueStart, valueEnd: scanCompositeEnd(text, valueStart) };
    let i = skipWsAndComments(text, valueStart + 1);
    while (i < text.length) {
      if (text[i] === ']') return { valueStart, valueEnd: i + 1 };
      i = scanValue(text, i, true).valueEnd;
      i = skipWsAndComments(text, i);
      if (text[i] === ',') {
        i = skipWsAndComments(text, i + 1);
        if (text[i] === ']') return { valueStart, valueEnd: i + 1 };
      } else if (text[i] === ']') {
        return { valueStart, valueEnd: i + 1 };
      } else {
        throw new SyntaxError('Expected comma or closing bracket in JSONC array');
      }
    }
    throw new SyntaxError('Unterminated JSONC array');
  }
  let i = valueStart;
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c) || c === ',' || c === '}' || c === ']' || (c === '/' && (text[i + 1] === '/' || text[i + 1] === '*'))) {
      break;
    }
    i += 1;
  }
  return { valueStart, valueEnd: i };
}

export function scanObject(text: string, openBrace: number, recurse = false): ScannedObject {
  const entries: JsoncEntrySpan[] = [];
  const seen = new Set<string>();
  let i = skipWsAndComments(text, openBrace + 1);
  let hasTrailingComma = false;

  while (i < text.length) {
    if (text[i] === '}') {
      return { openBrace, closeBrace: i, entries, hasTrailingComma };
    }
    if (text[i] !== '"') {
      throw new SyntaxError('Expected object property key in JSONC');
    }
    const keyStart = i;
    const keyEnd = scanStringEnd(text, keyStart);
    const key = JSON.parse(text.slice(keyStart, keyEnd)) as string;
    if (seen.has(key)) {
      throw new SyntaxError(`Duplicate key "${key}" in JSONC`);
    }
    seen.add(key);
    const colon = skipWsAndComments(text, keyEnd);
    if (text[colon] !== ':') {
      throw new SyntaxError('Expected colon after key in JSONC');
    }
    const { valueStart, valueEnd } = scanValue(text, colon + 1, recurse);
    const afterVal = skipWsAndComments(text, valueEnd);
    let commaAfter: number | undefined;
    if (text[afterVal] === ',') {
      commaAfter = afterVal;
      i = skipWsAndComments(text, afterVal + 1);
      hasTrailingComma = text[i] === '}';
    } else if (text[afterVal] === '}') {
      hasTrailingComma = false;
      i = afterVal;
    } else {
      throw new SyntaxError('Expected comma or closing brace in JSONC object');
    }
    entries.push({ key, keyStart, valueStart, valueEnd, commaAfter });
  }
  throw new SyntaxError('Unterminated JSONC object');
}

export function lineIndentAt(text: string, pos: number): string {
  const lineStart = Math.max(text.lastIndexOf('\n', pos - 1), text.lastIndexOf('\r', pos - 1)) + 1;
  const match = text.slice(lineStart, pos).match(/^[ \t]*/);
  return match?.[0] ?? '';
}

export function formatIndentedValue(value: unknown, indent: string, eol: string): string {
  return JSON.stringify(value, null, 2)
    .split('\n')
    .map((line, index) => (index === 0 ? line : indent + line))
    .join(eol);
}

function insertPropertyIntoObject(
  body: string,
  obj: ScannedObject,
  propKey: string,
  propValue: unknown,
  eol: string
): string {
  const baseIndent = lineIndentAt(body, obj.openBrace);
  const propIndent = obj.entries.length > 0
    ? lineIndentAt(body, obj.entries[obj.entries.length - 1].keyStart)
    : baseIndent + '  ';

  let updated = body;
  let closePos = obj.closeBrace;

  if (obj.entries.length > 0) {
    const last = obj.entries[obj.entries.length - 1];
    if (last.commaAfter === undefined) {
      updated = updated.slice(0, last.valueEnd) + ',' + updated.slice(last.valueEnd);
      closePos += 1;
    }
  }

  // Insert right before the closing brace line's leading indentation when multiline.
  let insertPos = closePos;
  while (insertPos > obj.openBrace && (updated[insertPos - 1] === ' ' || updated[insertPos - 1] === '\t')) {
    insertPos -= 1;
  }
  const precedesNewline = insertPos > obj.openBrace && (updated[insertPos - 1] === '\n' || updated[insertPos - 1] === '\r');
  const formatted = JSON.stringify(propKey) + ': ' + formatIndentedValue(propValue, propIndent, eol) + (obj.hasTrailingComma ? ',' : '');

  if (precedesNewline) {
    return updated.slice(0, insertPos) + propIndent + formatted + eol + updated.slice(insertPos);
  }
  return updated.slice(0, closePos) + eol + propIndent + formatted + eol + baseIndent + updated.slice(closePos);
}

function removeEntrySpan(body: string, entries: JsoncEntrySpan[], idx: number): string {
  const target = entries[idx];
  let removeStart = target.keyStart;
  while (removeStart > 0 && (body[removeStart - 1] === ' ' || body[removeStart - 1] === '\t')) {
    removeStart -= 1;
  }
  let removeEnd = target.commaAfter !== undefined ? target.commaAfter + 1 : target.valueEnd;
  const atLineStart = removeStart === 0 || body[removeStart - 1] === '\n' || body[removeStart - 1] === '\r';
  if (atLineStart) {
    let after = removeEnd;
    while (after < body.length && (body[after] === ' ' || body[after] === '\t')) after += 1;
    if (body[after] === '\r' && body[after + 1] === '\n') removeEnd = after + 2;
    else if (body[after] === '\n' || body[after] === '\r') removeEnd = after + 1;
  }

  let nextBody = body.slice(0, removeStart) + body.slice(removeEnd);
  if (target.commaAfter === undefined && idx > 0) {
    const prev = entries[idx - 1];
    if (prev.commaAfter !== undefined) {
      nextBody = nextBody.slice(0, prev.commaAfter) + nextBody.slice(prev.commaAfter + 1);
    }
  }
  return nextBody;
}

export function upsertJsoncProperty(
  originalText: string,
  propKey: string,
  propValue: unknown
): string {
  const parsed: unknown = parseJsonc(originalText);
  if (!isPlainObject(parsed)) {
    throw new Error('expected a JSON object');
  }
  const { hasBom, body } = stripBom(originalText);
  const eol = detectEol(body);
  const rootOpen = skipWsAndComments(body, 0);
  if (body[rootOpen] !== '{') {
    throw new Error('expected a JSON object');
  }
  const rootObj = scanObject(body, rootOpen);
  const existing = rootObj.entries.find((entry) => entry.key === propKey);
  let nextBody: string;
  if (existing) {
    const indent = lineIndentAt(body, existing.keyStart);
    nextBody = body.slice(0, existing.valueStart) + formatIndentedValue(propValue, indent, eol) + body.slice(existing.valueEnd);
  } else {
    nextBody = insertPropertyIntoObject(body, rootObj, propKey, propValue, eol);
  }
  const finalText = (hasBom ? '\uFEFF' : '') + nextBody;
  const verified = parseJsonc<Record<string, unknown>>(finalText);
  if (JSON.stringify(verified[propKey]) !== JSON.stringify(propValue)) {
    throw new Error(`JSON property update failed verification for "${propKey}"`);
  }
  return finalText;
}

export function removeJsoncProperty(
  originalText: string,
  propKey: string
): { changed: boolean; text: string } {
  const parsed: unknown = parseJsonc(originalText);
  if (!isPlainObject(parsed) || !(propKey in parsed)) {
    return { changed: false, text: originalText };
  }
  const { hasBom, body } = stripBom(originalText);
  const rootOpen = skipWsAndComments(body, 0);
  const rootObj = scanObject(body, rootOpen);
  const idx = rootObj.entries.findIndex((entry) => entry.key === propKey);
  if (idx === -1) return { changed: false, text: originalText };
  const nextBody = removeEntrySpan(body, rootObj.entries, idx);
  const finalText = (hasBom ? '\uFEFF' : '') + nextBody;
  const verified = parseJsonc<Record<string, unknown>>(finalText);
  if (propKey in verified) {
    throw new Error(`JSON property removal failed verification for "${propKey}"`);
  }
  return { changed: true, text: finalText };
}

export function upsertJsoncServerEntry(
  originalText: string,
  bucketKey: 'mcpServers' | 'servers',
  serverName: string,
  entryValue: Record<string, unknown>
): string {
  const parsed: unknown = parseJsonc(originalText);
  if (!isPlainObject(parsed)) {
    throw new Error('expected a JSON object');
  }
  const bucket = parsed[bucketKey];
  if (bucket !== undefined && !isPlainObject(bucket)) {
    throw new Error(bucketKey + ' must be a JSON object');
  }

  const { hasBom, body } = stripBom(originalText);
  const eol = detectEol(body);

  // Always use span-based edits so formatting, whitespace, comments, BOM, and EOL are preserved.
  const rootOpen = skipWsAndComments(body, 0);
  if (body[rootOpen] !== '{') {
    throw new Error('expected a JSON object');
  }
  const rootObj = scanObject(body, rootOpen);
  const bucketSpan = rootObj.entries.find((entry) => entry.key === bucketKey);
  let nextBody: string;
  if (!bucketSpan) {
    nextBody = insertPropertyIntoObject(body, rootObj, bucketKey, { [serverName]: entryValue }, eol);
  } else {
    const bucketOpen = skipWsAndComments(body, bucketSpan.valueStart);
    if (body[bucketOpen] !== '{') {
      throw new Error(bucketKey + ' must be a JSON object');
    }
    const bucketObj = scanObject(body, bucketOpen);
    const existingServer = bucketObj.entries.find((entry) => entry.key === serverName);
    if (existingServer) {
      const indent = lineIndentAt(body, existingServer.keyStart);
      nextBody = body.slice(0, existingServer.valueStart) + formatIndentedValue(entryValue, indent, eol) + body.slice(existingServer.valueEnd);
    } else {
      nextBody = insertPropertyIntoObject(body, bucketObj, serverName, entryValue, eol);
    }
  }

  const finalText = (hasBom ? '\uFEFF' : '') + nextBody;
  const verified = parseJsonc<Record<string, unknown>>(finalText);
  const verifiedBucket = verified[bucketKey];
  if (!isPlainObject(verifiedBucket) || JSON.stringify(verifiedBucket[serverName]) !== JSON.stringify(entryValue)) {
    throw new Error('JSONC merge failed verification');
  }
  return finalText;
}

export function removeJsoncServerEntry(
  originalText: string,
  bucketKey: 'mcpServers' | 'servers',
  serverName: string
): { changed: boolean; text: string } {
  const parsed: unknown = parseJsonc(originalText);
  if (!isPlainObject(parsed)) {
    return { changed: false, text: originalText };
  }
  const bucket = parsed[bucketKey];
  if (!isPlainObject(bucket) || !(serverName in bucket)) {
    return { changed: false, text: originalText };
  }

  const { hasBom, body } = stripBom(originalText);

  // Always use span-based edits so formatting, whitespace, comments, BOM, and EOL are preserved.
  const rootOpen = skipWsAndComments(body, 0);
  const rootObj = scanObject(body, rootOpen);
  const bucketSpan = rootObj.entries.find((entry) => entry.key === bucketKey);
  if (!bucketSpan) return { changed: false, text: originalText };
  const bucketOpen = skipWsAndComments(body, bucketSpan.valueStart);
  const bucketObj = scanObject(body, bucketOpen);
  const idx = bucketObj.entries.findIndex((entry) => entry.key === serverName);
  if (idx === -1) return { changed: false, text: originalText };

  const nextBody = removeEntrySpan(body, bucketObj.entries, idx);
  const finalText = (hasBom ? '\uFEFF' : '') + nextBody;
  const verified = parseJsonc<Record<string, unknown>>(finalText);
  const verifiedBucket = verified[bucketKey];
  if (!isPlainObject(verifiedBucket) || serverName in verifiedBucket) {
    throw new Error('JSONC entry removal failed verification');
  }
  return { changed: true, text: finalText };
}

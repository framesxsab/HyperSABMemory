import type { MemoryRecord } from '../memory/sqliteStore.js';
import type { TaskRecord } from '../memory/taskLedger.js';
import { sourceKey } from '../memory/groundedSearch.js';
import type { TaskSourceInspection } from './taskSources.js';

/**
 * Deterministic Statement Semantics for Supersession Precision:
 *
 * 1. Unicode NFC + whitespace normalization:
 *    - Normalizes both candidate text and retired statement with Unicode NFC.
 *    - Matches collapsed whitespace runs (`\s+`) so `"Use  old cache"` matches `"Use old cache"`.
 *    - Uses Unicode-aware word boundaries (`\p{L}\p{N}_`) rather than ASCII `\w`.
 *    - Treats hyphenated/alphanumeric identifier extensions (`cache-v2`, `v10`, `v1beta`)
 *      as distinct tokens, never false matches.
 *
 * 2. Preserved retired-decision leak protections (existing relay invariants):
 *    - Exact standalone statements (`Use old cache`, `Decision: Use old cache.`,
 *      `1| Decision: Use old cache`, `L2: Use old cache`, `Rationale: v1`, `1| Rationale: Use v1.`).
 *    - Verbatim retired decisions inside reference clauses (`Supersedes <retired>`,
 *      `Do not revert to <retired>`, `Replaced <retired> because ...`).
 *
 * 3. Precision exemptions (prevent false suppression of legitimate qualified/negated evidence):
 *    - Post-qualified clauses: when the retired statement does NOT terminate with sentence-final
 *      punctuation (`.`, `!`, `?`), an immediate inline qualifier/exception (`only`, `except`,
 *      `unless`, `for`, `in`, `on`, `when`, `if`, `while`, `until`, `during`, `under`, `without`,
 *      `provided`, `solely`, `strictly`, `exclusively`, `temporarily`, `instead`, `within`,
 *      `outside`, `with`, or a scoped parenthetical like `(fixtures only)`) marks the statement as
 *      a distinct qualified rule and is ALLOWED.
 *    - Direct inline negation: when the retired phrase is immediately preceded by a direct
 *      negation (`do not`, `don't`, `never`, `avoid`, `cannot`, `can't`, `must not`,
 *      `should not`, `stop`) with no intervening reference verb (`revert to`, `supersedes`, etc.),
 *      it is a negation rather than an endorsement and is ALLOWED.
 *
 * 4. Historical records & source bytes:
 *    - Never mutates `tasks.json`, `memory_store.json`, `decisionPins`, or source files.
 */

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const SENTENCE_END_RE = /[.!?]$/;
const POST_QUALIFIER_RE =
  /^\s+(?:only|except|unless|until|while|when|whenever|if|during|under|without|provided|solely|strictly|exclusively|for|in|on|within|outside|temporarily|instead|with)\b/iu;
const POST_PAREN_QUALIFIER_RE =
  /^\s*\([^)]*(?:only|except|unless|fixture|fixtures|test|tests|testing|dev|local|temp|temporary|fallback|legacy|deprecated|historical|debug)[^)]*\)/iu;
const DIRECT_NEGATION_PREFIX_RE =
  /(?:^|[\s([—–\-:;,.])(?:do\s+not|don['’]t|never|avoid|cannot|can['’]t|must\s+not|should\s+not|won['’]t|no\s+longer|stop)\s+$/iu;

const LEADING_PREFIX_RE = /^((?:\s*\d+\|\s*|\s*L\d+:\s*|\s*[-*+•]\s+|\s*(?:Decision|Rationale|Summary|Next action|Prior plan(?:\s*\([^)]*\))?):\s*)+)/iu;
const ABBREVIATION_END_RE = /(?:^|[\s([—–\-:;,.])(?:e\.g|i\.e|vs|etc|cf|approx|fig|no|mr|ms|mrs|dr|prof|st|inc|ltd|jr|sr)\.$/iu;
const PIPE_BOUNDARY_RE = /\s+\|\s+/gu;

interface StatementSegment {
  text: string;
  trailing: string;
}

export interface StatementUnit {
  lineIndex: number;
  pipeIndex: number;
  prefix: string;
  text: string;
  fullText: string;
  rawSegment: string;
  joinAfter: string;
  pipeAfter: string;
}

function splitLineStatements(line: string): { prefix: string; segments: StatementSegment[] } {
  const prefixMatch = line.match(LEADING_PREFIX_RE);
  const prefix = prefixMatch ? prefixMatch[1] : '';
  const body = line.slice(prefix.length);
  if (!body) return { prefix, segments: [] };

  const segments: StatementSegment[] = [];
  let start = 0;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];

    // Pipe-delimited snippet separator (` | `), distinct from line-prefix `1| `.
    if (ch === '|' && i > start && /\s/u.test(body[i - 1])) {
      PIPE_BOUNDARY_RE.lastIndex = i - 1;
      let back = i - 1;
      while (back > start && /\s/u.test(body[back - 1])) back -= 1;
      let fwd = i + 1;
      while (fwd < body.length && /\s/u.test(body[fwd])) fwd += 1;
      if (fwd > i + 1 && fwd < body.length) {
        const text = body.slice(start, back);
        if (text.trim()) {
          segments.push({ text, trailing: body.slice(back, fwd) });
        }
        start = fwd;
        i = fwd - 1;
        continue;
      }
    }

    // Full-width CJK sentence terminators split even without following ASCII space.
    if (ch === '。' || ch === '！' || ch === '？' || ch === '；') {
      let fwd = i + 1;
      while (fwd < body.length && /\s/u.test(body[fwd])) fwd += 1;
      if (fwd < body.length) {
        segments.push({ text: body.slice(start, i + 1), trailing: body.slice(i + 1, fwd) });
        start = fwd;
        i = fwd - 1;
      }
      continue;
    }

    // Standard sentence/clause terminators followed by whitespace.
    if (ch === '.' || ch === '!' || ch === '?') {
      const next = body[i + 1];
      if (!next || !/\s/u.test(next)) continue;

      if (ch === '.') {
        // Do not split after known abbreviations (`e.g. `, `i.e. `, `vs. `, `etc. `).
        // Note: an ellipsis followed by whitespace (`... Next`) IS a valid statement boundary.
        const upToDot = body.slice(start, i + 1);
        if (ABBREVIATION_END_RE.test(upToDot)) continue;
      }

      let fwd = i + 1;
      while (fwd < body.length && /\s/u.test(body[fwd])) fwd += 1;
      if (fwd < body.length) {
        // Do not split mid-sentence when a period is followed by a lowercase continuation
        // (e.g. "Replaced Use SQLite for task coordination. because locks differed.").
        if (ch === '.' && /\p{Ll}/u.test(body[fwd])) continue;
        segments.push({ text: body.slice(start, i + 1), trailing: body.slice(i + 1, fwd) });
        start = fwd;
        i = fwd - 1;
      }
      continue;
    }

    if (ch === ';') {
      const next = body[i + 1];
      if (!next || !/\s/u.test(next)) continue;
      let fwd = i + 1;
      while (fwd < body.length && /\s/u.test(body[fwd])) fwd += 1;
      if (fwd < body.length) {
        segments.push({ text: body.slice(start, i + 1), trailing: body.slice(i + 1, fwd) });
        start = fwd;
        i = fwd - 1;
      }
    }
  }

  const tail = body.slice(start);
  if (tail.trim()) {
    segments.push({ text: tail, trailing: '' });
  }
  return { prefix, segments };
}

/** Split text into statement units matching filterStatementLines boundaries (lines, pipes, sentences, semicolons). */
export function splitStatementUnits(value: string): StatementUnit[] {
  if (!value || !value.trim()) return [];
  const units: StatementUnit[] = [];
  const rawLines = value.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex += 1) {
    const rawLine = rawLines[lineIndex];
    if (!rawLine.trim()) continue;
    const pipeParts = rawLine.split(/(\s+\|\s+)/u);
    for (let i = 0; i < pipeParts.length; i += 2) {
      const pipePart = pipeParts[i];
      if (!pipePart.trim()) continue;
      const pipeAfter = i + 1 < pipeParts.length ? pipeParts[i + 1] : '';
      const pipeIndex = i / 2;
      const { prefix, segments } = splitLineStatements(pipePart);
      for (let j = 0; j < segments.length; j += 1) {
        const seg = segments[j];
        const isLastInPipe = j === segments.length - 1;
        let text = seg.text;
        let joinAfter = seg.trailing;
        // Strip statement-list semicolon only when separating segments inside a pipe part.
        if (!isLastInPipe && (text.endsWith(';') || text.endsWith('；'))) {
          const delim = text.slice(-1);
          text = text.slice(0, -1).trimEnd();
          joinAfter = `${delim}${seg.trailing}`;
        }
        if (!text.trim()) continue;
        units.push({
          lineIndex,
          pipeIndex,
          prefix,
          text,
          fullText: `${prefix}${text}`,
          rawSegment: seg.text,
          joinAfter,
          pipeAfter: isLastInPipe ? pipeAfter : ''
        });
      }
    }
  }
  return units;
}

function normalizeWhitespace(input: string): string {
  return input.normalize('NFC').replace(/\s+/gu, ' ').trim();
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildFlexiblePattern(needle: string): RegExp {
  const parts = normalizeWhitespace(needle).split(' ').map(escapeRegExp);
  return new RegExp(parts.join('\\s+'), 'giu');
}

function isUnicodeBoundaryOk(char: string | undefined, edgeChar: string): boolean {
  if (!char) return true;
  if (!WORD_CHAR_RE.test(edgeChar)) return true;
  return !WORD_CHAR_RE.test(char);
}

function isIdentifierContinuation(after: string, edgeChar: string): boolean {
  if (!after || !WORD_CHAR_RE.test(edgeChar)) return false;
  // Treat hyphenated identifier suffixes like `cache-v2` or `api-key` as distinct tokens.
  return /^-[\p{L}\p{N}_]/u.test(after);
}

/** Deterministic exact-statement match with Unicode boundaries, qualification, and negation precision. */
function hasRetiredStatement(haystackRaw: string, needleRaw: string): boolean {
  const needle = normalizeWhitespace(needleRaw);
  if (!needle) return false;
  const haystack = haystackRaw.normalize('NFC');
  const needleEndsSentence = SENTENCE_END_RE.test(needle);
  const firstEdge = [...needle][0] ?? '';
  const lastEdge = [...needle].at(-1) ?? '';

  const pattern = buildFlexiblePattern(needle);
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(haystack)) !== null) {
    const idx = match.index;
    const end = idx + match[0].length;
    const before = idx > 0 ? haystack[idx - 1] : undefined;
    const afterChar = end < haystack.length ? haystack[end] : undefined;

    const leftOk = isUnicodeBoundaryOk(before, firstEdge);
    const rightOk = isUnicodeBoundaryOk(afterChar, lastEdge);
    if (!leftOk || !rightOk) continue;

    const afterSlice = haystack.slice(end);
    if (isIdentifierContinuation(afterSlice, lastEdge)) continue;

    const beforeSlice = haystack.slice(0, idx);
    // Allow direct inline negation (e.g. "Do not use old cache"), while keeping
    // "Do not revert to <retired>" and "Supersedes <retired>" suppressed.
    if (!needleEndsSentence && DIRECT_NEGATION_PREFIX_RE.test(beforeSlice)) {
      continue;
    }

    // Allow post-qualified rules/exceptions (e.g. "Use old cache only in fixtures",
    // "Use old cache except when offline") when the retired statement is not a
    // sentence-terminated verbatim reference quote.
    if (!needleEndsSentence && (POST_QUALIFIER_RE.test(afterSlice) || POST_PAREN_QUALIFIER_RE.test(afterSlice))) {
      continue;
    }

    return true;
  }
  return false;
}

/** Supersession is independent of file freshness. Keep stale and conflicting captures for validation. */
export function projectTask(task: Readonly<TaskRecord>) {
  const retired = new Set(task.supersededDecisions);
  const retiredList = [...retired].filter(Boolean);
  const paths = new Set(task.supersededPaths?.map(sourceKey));
  const eligible = (path: string) => !paths.has(sourceKey(path));
  const allowsDecision = (value: string) => !retired.has(value);
  // Suppress exact superseded statements deterministically (including inside Decision/Rationale/numbered lines,
  // guidance, and verbatim references) while preserving qualified rules, negations, and Unicode/identifier distinctions.
  const allowsStatement = (value: string) =>
    !retiredList.length || retiredList.every((statement) => !hasRetiredStatement(value, statement));

  const filterSingleSegment = (line: string): string | null => {
    if (!retiredList.length) return line;
    if (allowsStatement(line)) return line;
    const { prefix, segments } = splitLineStatements(line);
    if (segments.length <= 1) return null;
    const kept = segments.filter((seg) => allowsStatement(seg.text));
    if (kept.length === 0) return null;
    const rebuilt = kept
      .map((seg, idx) => (idx < kept.length - 1 ? seg.text + (seg.trailing || ' ') : seg.text))
      .join('')
      .trimEnd();
    return rebuilt ? `${prefix}${rebuilt}` : null;
  };

  const filterLine = (line: string): string | null => {
    if (!retiredList.length) return line;
    // Fast path: untouched lines keep original bytes, whitespace, and punctuation verbatim.
    if (allowsStatement(line)) return line;
    // Split pipe-delimited multi-excerpt lines (`L1: ... | L2: ...`) BEFORE stripping per-item prefixes.
    const pipeParts = line.split(/(\s+\|\s+)/u);
    if (pipeParts.length > 1) {
      const kept: Array<{ text: string; sep: string }> = [];
      for (let i = 0; i < pipeParts.length; i += 2) {
        const filtered = filterSingleSegment(pipeParts[i]);
        if (filtered !== null) {
          kept.push({ text: filtered, sep: i + 1 < pipeParts.length ? pipeParts[i + 1] : '' });
        }
      }
      if (kept.length === 0) return null;
      return kept
        .map((item, idx) => (idx < kept.length - 1 ? item.text + (item.sep || ' | ') : item.text))
        .join('')
        .trimEnd();
    }
    return filterSingleSegment(line);
  };

  const filterStatementLines = (value: string): string => {
    if (!retiredList.length || !value) return value;
    if (allowsStatement(value)) return value;
    const lineBreak = value.includes('\r\n') ? '\r\n' : '\n';
    const rawLines = value.split(/\r?\n/);
    const out: string[] = [];
    for (const rawLine of rawLines) {
      if (!rawLine.trim()) {
        if (out.length > 0 && out[out.length - 1].trim()) out.push(rawLine);
        continue;
      }
      const filtered = filterLine(rawLine);
      if (filtered !== null) out.push(filtered);
    }
    while (out.length > 0 && !out[out.length - 1].trim()) out.pop();
    return out.join(lineBreak);
  };

  const projectNextAction = (value: string | undefined | null): string => {
    if (!value) return '';
    if (!retiredList.length) return value;
    if (retired.has(value)) return '';
    return filterStatementLines(value);
  };

  const classify = (pin: TaskSourceInspection) => !eligible(pin.path) ? 'SUPERSEDED' as const
    : pin.status === 'current' ? 'VERIFIED' as const : 'DRIFTED' as const;
  const active = {
    ...task,
    decisions: task.decisions.filter(allowsDecision),
    nextAction: projectNextAction(task.nextAction),
    sourceRefs: task.sourceRefs.filter((ref) => eligible(ref.path)),
    evidenceRefs: task.evidenceRefs.filter((ref) => eligible(ref.path))
  };
  const projectMemoryRecord = (record: Readonly<MemoryRecord>): MemoryRecord | null => {
    if (!allowsDecision(record.content)) return null;
    const filteredContent = retiredList.length ? filterStatementLines(record.content) : record.content;
    if (!filteredContent.trim()) return null;

    const hadArtifacts = Boolean(record.artifacts?.length);
    const hadEvidence = Boolean(record.evidence?.length);
    const filteredArtifacts = record.artifacts && paths.size > 0
      ? record.artifacts.filter(eligible)
      : record.artifacts;
    const filteredEvidence = record.evidence && paths.size > 0
      ? record.evidence.filter((ref) => eligible(ref.path))
      : record.evidence;
    if ((hadArtifacts || hadEvidence) && !(filteredArtifacts?.length || filteredEvidence?.length)) {
      return null;
    }

    const filteredIntent = record.intent !== undefined
      ? (retiredList.length ? filterStatementLines(record.intent) : record.intent)
      : undefined;
    const filteredErrors = record.errorsAndFixes !== undefined
      ? (retiredList.length ? filterStatementLines(record.errorsAndFixes) : record.errorsAndFixes)
      : undefined;
    const filteredNext = record.nextSteps !== undefined
      ? (retiredList.length ? projectNextAction(record.nextSteps) : record.nextSteps)
      : undefined;

    const contentChanged = filteredContent !== record.content;
    const artifactsChanged = filteredArtifacts !== undefined && record.artifacts !== undefined && filteredArtifacts.length !== record.artifacts.length;
    const evidenceChanged = filteredEvidence !== undefined && record.evidence !== undefined && filteredEvidence.length !== record.evidence.length;
    const intentChanged = record.intent !== undefined && filteredIntent !== record.intent;
    const errorsChanged = record.errorsAndFixes !== undefined && filteredErrors !== record.errorsAndFixes;
    const nextChanged = record.nextSteps !== undefined && filteredNext !== record.nextSteps;

    if (!contentChanged && !artifactsChanged && !evidenceChanged && !intentChanged && !errorsChanged && !nextChanged) {
      return record;
    }

    const cleaned: MemoryRecord = { ...record, content: filteredContent };
    if (artifactsChanged) {
      if (filteredArtifacts!.length > 0) cleaned.artifacts = filteredArtifacts;
      else delete cleaned.artifacts;
    }
    if (evidenceChanged) {
      if (filteredEvidence!.length > 0) cleaned.evidence = filteredEvidence;
      else delete cleaned.evidence;
    }
    if (intentChanged) {
      if (filteredIntent?.trim()) cleaned.intent = filteredIntent;
      else delete cleaned.intent;
    }
    if (errorsChanged) {
      if (filteredErrors?.trim()) cleaned.errorsAndFixes = filteredErrors;
      else delete cleaned.errorsAndFixes;
    }
    if (nextChanged) {
      if (filteredNext?.trim()) cleaned.nextSteps = filteredNext;
      else delete cleaned.nextSteps;
    }
    return cleaned;
  };

  return {
    active,
    supersededDecisions: task.decisions.filter((d) => retired.has(d)),
    eligible,
    allowsDecision,
    allowsStatement,
    filterStatementLines,
    projectNextAction,
    projectMemoryRecord,
    classify
  };
}

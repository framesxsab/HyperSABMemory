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
  /(?:^|[\s([—–\-:;,.])(?:do\s+not|don['’]t|never|avoid|cannot|can['’]t|must\s+not|should\s+not|stop)\s+$/iu;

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
  const filterStatementLines = (value: string) =>
    !retiredList.length ? value : value.split(/\r?\n/).filter(allowsStatement).join('\n');
  const classify = (pin: TaskSourceInspection) => !eligible(pin.path) ? 'SUPERSEDED' as const
    : pin.status === 'current' ? 'VERIFIED' as const : 'DRIFTED' as const;
  const active = {
    ...task,
    decisions: task.decisions.filter(allowsDecision),
    sourceRefs: task.sourceRefs.filter((ref) => eligible(ref.path)),
    evidenceRefs: task.evidenceRefs.filter((ref) => eligible(ref.path))
  };
  return {
    active,
    supersededDecisions: task.decisions.filter((d) => retired.has(d)),
    eligible,
    allowsDecision,
    allowsStatement,
    filterStatementLines,
    classify
  };
}

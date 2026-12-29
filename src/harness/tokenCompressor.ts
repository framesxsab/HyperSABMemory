import { observe } from '../harness/requestTrace.js';
/**
 * HyperSABMemory — Token Compressor Utility
 * Ensures context harness headers never exceed specified token ceilings.
 */

export const TASK_CAPSULE_TOKEN_BUDGET = 600;

export interface CompressionOptions {
  maxTokens?: number;
  preserveFocus?: boolean;
}

export interface PrioritySection {
  id: string;
  heading?: string;
  items: string[];
  /** Higher values are selected earlier (default: 0). */
  priority?: number;
  /** Protected sections/items are allocated before optional ones. */
  protect?: boolean;
  /** If true, preserve original item order when rendering selected items. */
  preserveItemOrder?: boolean;
  /** Optional closing delimiter (e.g. `</STATE_FOCUS>`). */
  footer?: string;
  /** Optional fallback line when no items fit (e.g. `- none recorded`). */
  emptyLine?: string;
}

/**
 * Slices a JS string to at most `maxChars` UTF-16 code units without splitting
 * a surrogate pair (preserving valid Unicode for emoji and astral scripts).
 */
export function sliceUtf16Safe(text: string, maxChars: number): string {
  const limit = Math.floor(maxChars);
  if (limit <= 0 || !text) return '';
  if (text.length <= limit) return text;
  let end = limit;
  const lastCode = text.charCodeAt(end - 1);
  // If the last code unit is a high surrogate (0xD800..0xDBFF), exclude it so we don't leave a lone surrogate.
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Trims to a clean line or whitespace boundary when doing so keeps at least 60%
 * of the allowed character budget; otherwise falls back to a surrogate-safe slice.
 */
function sliceCleanBoundary(text: string, maxChars: number): string {
  const safe = sliceUtf16Safe(text, maxChars);
  if (safe.length === text.length || safe.length < 16) return safe;
  const minKeep = Math.floor(safe.length * 0.6);
  const lastNewline = safe.lastIndexOf('\n');
  if (lastNewline >= minKeep) return safe.slice(0, lastNewline);
  const lastSpace = Math.max(safe.lastIndexOf(' '), safe.lastIndexOf('\t'));
  if (lastSpace >= minKeep) return safe.slice(0, lastSpace);
  return safe;
}

export class TokenCompressor {
  // Approximate character-to-token ratio (4 chars ≈ 1 token)
  private static CHARS_PER_TOKEN = 4;

  /**
   * Estimates token count for a given text string.
   */
  public static estimateTokens(text: string): number {
    if (!text) return 0;
    return Math.ceil(text.length / this.CHARS_PER_TOKEN);
  }

  /**
   * Safely truncates text so `estimateTokens(result) <= maxTokens` ALWAYS holds,
   * including tiny budgets (0-24) and strings containing astral Unicode characters.
   */
  public static compressText(text: string, maxTokens: number = 1500, onClip?: (retainedLength: number) => void): string {
    if (!text) return '';
    const budget = Number.isFinite(maxTokens) ? Math.floor(maxTokens) : 0;
    if (budget <= 0) return '';

    const currentTokens = this.estimateTokens(text);
    if (currentTokens <= budget) {
      return text;
    }

    const maxChars = budget * this.CHARS_PER_TOKEN;
    const omitted = currentTokens - budget;

    // Pick the most informative truncation marker that leaves meaningful room for content.
    const candidates = [
      `\n... [HyperSABMemory: Compressed ${omitted} tokens] ...`,
      `\n... [${omitted}t omitted]`,
      '...'
    ];

    for (const marker of candidates) {
      const contentBudget = maxChars - marker.length;
      if (contentBudget >= Math.max(16, Math.floor(maxChars * 0.35))) {
        const truncated = sliceCleanBoundary(text, contentBudget);
        if (truncated.length > 0) {
          const out = `${truncated}${marker}`;
          if (this.estimateTokens(out) <= budget) {
            onClip?.(truncated.length);
            return out;
          }
        }
      }
    }

    // Ultra-tiny budget (e.g. 1-24 tokens): prioritize actual content over metadata marker.
    const prefix = sliceUtf16Safe(text, maxChars);
    onClip?.(prefix.length);
    return prefix;
  }

  /**
   * Assembles structured sections by priority while protecting delimiters and complete items.
   * Guarantees `estimateTokens(output) <= maxTokens` and never splits a fact mid-line or mid-codepoint.
   */
  public static compressStructuredSections(
    sections: PrioritySection[],
    maxTokens: number,
    options?: { separator?: string }
  ): string {
    const budget = Number.isFinite(maxTokens) ? Math.floor(maxTokens) : 0;
    if (budget <= 0 || sections.length === 0) return '';
    const sep = options?.separator ?? '\n';

    const selected = new Map<string, string[]>();
    for (const sec of sections) {
      selected.set(sec.id, []);
    }

    const render = (): string => {
      const blocks: string[] = [];
      for (const sec of sections) {
        const items = selected.get(sec.id) ?? [];
        if (items.length === 0 && !sec.emptyLine && !sec.footer) continue;
        const lines: string[] = [];
        if (sec.heading) lines.push(sec.heading);
        if (items.length > 0) {
          lines.push(...items);
        } else if (sec.emptyLine) {
          lines.push(sec.emptyLine);
        }
        if (sec.footer) lines.push(sec.footer);
        if (lines.length > 0) blocks.push(lines.join('\n'));
      }
      return blocks.join(sep);
    };

    // Pass 1: Allocate protected sections first, highest priority first.
    const ordered = sections
      .map((sec, order) => ({ sec, order }))
      .sort((a, b) =>
        Number(Boolean(b.sec.protect)) - Number(Boolean(a.sec.protect)) ||
        (b.sec.priority ?? 0) - (a.sec.priority ?? 0) ||
        a.order - b.order
      );

    // Reserve structural headings/footers when they fit cleanly.
    for (const { sec } of ordered) {
      const bucket = selected.get(sec.id)!;
      for (const item of sec.items) {
        if (!item) continue;
        bucket.push(item);
        if (this.estimateTokens(render()) > budget) {
          bucket.pop();
          // Protected sections still try subsequent shorter complete items.
          if (!sec.protect) break;
        }
      }
    }

    const finalText = render();
    if (this.estimateTokens(finalText) <= budget) {
      observe('sections', t => {
        // Optional facts stop at the first overflow. Preserve their original ordinals.
        if (t.handoffFacts && selected.has('facts')) {
          t.rendered = [...new Set(t.handoffFacts.slice(0, selected.get('facts')!.length))];
        }
        return {
        original: this.estimateTokens(sections.map(s => [s.heading, ...(s.items.length ? s.items : [s.emptyLine]), s.footer]
          .filter(Boolean).join('\n')).filter(Boolean).join(sep)),
        budget, used: this.estimateTokens(finalText),
        sections: sections.slice(0, 12).map((s, index) => {
          const kept = selected.get(s.id)!;
          const excluded = s.items.filter(Boolean).length - kept.length;
          let next = 0;
          return { index, role: ['title','focus','tasks','next','facts','checkpoints','identity','memory'].includes(s.id) ? s.id : 'other',
            omitted: !kept.length && !!excluded, considered: s.items.length, kept: kept.length, excluded, clipped: 0, protected: !!s.protect,
            warning: excluded && s.protect ? 'TOKEN_BUDGET: review full task before continuing' : undefined,
            ordinals: s.items.flatMap((item, i) => {
              if (item !== kept[next]) return [];
              next++;
              return [i];
            }).slice(0, 24) };
        })
        };
      });
      return finalText;
    }

    // If even empty structural shells exceed tiny budgets, emit protected content first within cap.
    const fallbackText = sections
      .filter((sec) => sec.protect)
      .flatMap((sec) => [sec.heading, ...sec.items, sec.footer].filter((v): v is string => Boolean(v)))
      .join('\n');
    const fallback = this.compressText(fallbackText || finalText, budget);
    observe('structural overflow', () => ({ budget, used: this.estimateTokens(fallback), reason: 'TOKEN_BUDGET',
      warning: 'Protected content may be incomplete. Read the full task.' }));
    return fallback;
  }

  /**
   * Formats git diffs into a compact token-efficient representation.
   */
  public static formatCompactDiff(diffRaw: string, maxLines: number = 20): string {
    if (!diffRaw) return 'No uncommitted changes';
    const lines = diffRaw.split('\n');
    if (lines.length <= maxLines) return diffRaw;

    const headCount = Math.ceil(maxLines / 2);
    const tailCount = Math.max(0, maxLines - headCount);
    const summaryHead = lines.slice(0, headCount).join('\n');
    const summaryTail = tailCount > 0 ? lines.slice(-tailCount).join('\n') : '';
    return summaryTail
      ? `${summaryHead}\n... [+${lines.length - maxLines} lines omitted] ...\n${summaryTail}`
      : `${summaryHead}\n... [+${lines.length - maxLines} lines omitted] ...`;
  }

  /**
   * Summarized file read: keep head/tail lines instead of dumping the whole file.
   */
  public static summarizeRead(content: string, maxLines: number = 24): string {
    if (!content) return '(empty)';
    const lines = content.split('\n');
    if (lines.length <= maxLines) return content;

    const headCount = Math.ceil(maxLines * 0.66);
    const tailCount = Math.max(0, maxLines - headCount);
    const head = lines.slice(0, headCount).join('\n');
    const tail = tailCount > 0 ? lines.slice(-tailCount).join('\n') : '';
    return tail
      ? `${head}\n... [summarized read: ${lines.length - maxLines} lines omitted] ...\n${tail}`
      : `${head}\n... [summarized read: ${lines.length - maxLines} lines omitted] ...`;
  }
}

import { describe, it, expect } from 'vitest';
import { TokenCompressor, sliceUtf16Safe } from '../src/harness/tokenCompressor.js';
import { buildContextBlock } from '../src/memory/contextBlock.js';
import { ContextHarness } from '../src/harness/contextHarness.js';
import type { MemoryRecord } from '../src/memory/sqliteStore.js';

describe('Workstream 3 — Intelligent Context Compression', () => {
  it('enforces estimateTokens(out) <= maxTokens for EVERY budget 0..64 (fixes 0-24 overflow)', () => {
    const sample = 'Objective: Fix authentication token race condition.\nBlocker: Redis pool saturates under burst.\nNext: Add bounded retry with jitter.\n'.repeat(10);
    for (let budget = 0; budget <= 64; budget++) {
      const compressed = TokenCompressor.compressText(sample, budget);
      expect(TokenCompressor.estimateTokens(compressed)).toBeLessThanOrEqual(budget);
    }
    expect(TokenCompressor.compressText(sample, -5)).toBe('');
    expect(TokenCompressor.compressText(sample, Number.NaN)).toBe('');
    expect(TokenCompressor.compressText(sample, 0)).toBe('');
  });

  it('never splits UTF-16 surrogate pairs (emoji / astral Unicode) when slicing or compressing', () => {
    const hasLoneSurrogate = (text: string): boolean => {
      for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = text.charCodeAt(i + 1);
          if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
          i++;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
          return true;
        }
      }
      return false;
    };

    const unicode = '🚀🔧✅ Objective: Fix UTF-16 café naïve 日本語 🔐 '.repeat(25);
    expect(sliceUtf16Safe('ab🚀cd', 3)).toBe('ab');
    expect(sliceUtf16Safe('ab🚀cd', 4)).toBe('ab🚀');
    for (let budget = 0; budget <= 40; budget++) {
      const out = TokenCompressor.compressText(unicode, budget);
      expect(TokenCompressor.estimateTokens(out)).toBeLessThanOrEqual(budget);
      expect(hasLoneSurrogate(out)).toBe(false);
    }
  });

  it('protects active objective, blockers, next action, and delimiters over unrelated noise', () => {
    const noise = Array.from({ length: 40 }, (_, i) => `- Unrelated background note #${i}: boilerplate text about old scripts`);
    const out = TokenCompressor.compressStructuredSections([
      {
        id: 'objective',
        protect: true,
        priority: 100,
        heading: '## Objective',
        items: ['Fix checkout rounding bug in src/pricing.ts']
      },
      {
        id: 'blockers',
        protect: true,
        priority: 95,
        heading: '## Blockers',
        items: ['Tax fixture snapshot pending update']
      },
      {
        id: 'next',
        protect: true,
        priority: 90,
        heading: '## Next action',
        items: ['Run npm test tests/pricing.test.ts and inspect diff']
      },
      {
        id: 'noise',
        priority: 10,
        heading: '## Notes',
        items: noise
      }
    ], 120, { separator: '\n\n' });

    expect(TokenCompressor.estimateTokens(out)).toBeLessThanOrEqual(120);
    expect(out).toContain('## Objective');
    expect(out).toContain('Fix checkout rounding bug in src/pricing.ts');
    expect(out).toContain('## Blockers');
    expect(out).toContain('Tax fixture snapshot pending update');
    expect(out).toContain('## Next action');
    expect(out).toContain('Run npm test tests/pricing.test.ts and inspect diff');
  });

  it('buildContextBlock keeps complete facts, preserves delimiters, and boosts active task paths', () => {
    const now = new Date().toISOString();
    const records: MemoryRecord[] = [
      ...Array.from({ length: 20 }, (_, i) => ({
        id: `noise-${i}`,
        category: 'decision' as const,
        content: `Unrelated decision ${i} about marketing landing page styling and CSS color variables`,
        artifacts: [`docs/marketing-${i}.md`],
        timestamp: now,
        status: 'active' as const
      })),
      {
        id: 'target',
        category: 'bug',
        content: 'Rounding bug occurs when discount exceeds subtotal in pricing engine',
        artifacts: ['src/pricing.ts'],
        nextSteps: 'Clamp discount to subtotal before computing tax',
        timestamp: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
        status: 'active'
      },
      {
        id: 'dup',
        category: 'bug',
        content: 'Rounding bug occurs when discount exceeds subtotal in pricing engine',
        artifacts: ['src/pricing.ts'],
        nextSteps: 'Clamp discount to subtotal before computing tax',
        timestamp: now,
        status: 'active'
      }
    ];

    const block = buildContextBlock(records, 'Order service', {
      activePaths: ['src/pricing.ts'],
      taskTerms: ['rounding', 'discount', 'pricing'],
      verifiedPaths: ['src/pricing.ts'],
      maxTokens: 200
    });

    expect(TokenCompressor.estimateTokens(block)).toBeLessThanOrEqual(200);
    expect(block).toContain('[CONTEXT BLOCK]');
    expect(block).toContain('Rounding bug occurs when discount exceeds subtotal in pricing engine');
    // Deduplicated: should appear only once even though two records share identical normalized content + nextSteps.
    expect(block.match(/Rounding bug occurs when discount exceeds subtotal/g)?.length).toBe(1);

    // Tiny budgets (0..24) must never overflow either.
    for (let b = 0; b <= 24; b++) {
      const tiny = buildContextBlock(records, 'Order service', { maxTokens: b });
      expect(TokenCompressor.estimateTokens(tiny)).toBeLessThanOrEqual(b);
    }
  });

  it('ContextHarness strictly respects tiny and constrained ceilings while keeping identity and focus tags', () => {
    const bigDiff = Array.from({ length: 120 }, (_, i) => `+ const line${i} = "payload-${i}";`).join('\n');
    const bigFile = Array.from({ length: 120 }, (_, i) => `export function fn${i}() { return ${i}; }`).join('\n');
    for (const ceiling of [0, 8, 16, 24, 80, 250, 1500]) {
      const harness = new ContextHarness(ceiling);
      const header = harness.generateHeader({
        workspaceName: 'demo-app',
        activeFile: 'src/pricing.ts',
        modifiedFiles: ['src/pricing.ts'],
        recentDiff: bigDiff,
        activeFileContent: bigFile,
        memorySummary: 'Active bug: rounding error in discount calculation'
      });
      expect(TokenCompressor.estimateTokens(header)).toBeLessThanOrEqual(ceiling);
      if (ceiling >= 250) {
        expect(header).toContain('<STATE_FOCUS>');
        expect(header).toContain('</STATE_FOCUS>');
        expect(header).toContain('demo-app');
        expect(header).toContain('src/pricing.ts');
      }
    }
  });
});

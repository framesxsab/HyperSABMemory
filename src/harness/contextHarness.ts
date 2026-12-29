import { observe } from '../harness/requestTrace.js';
/**
 * HyperSABMemory — Context State Harness Engine
 * Formats terminal/IDE context state headers into rich, compressed prompts for AI agents.
 */

import { HashAnchorEngine } from './hashAnchor.js';
import { MinimalChangeEngine, type MinimalChangeIntensity } from './minimalChange.js';
import { TokenCompressor } from './tokenCompressor.js';
import { resolveGhostLine } from './ghostPaths.js';

export interface HarnessState {
  workspaceName: string;
  workspaceDir?: string;
  activeFile?: string;
  cursorLine?: number;
  cursorColumn?: number;
  gitBranch?: string;
  lastCommitHash?: string;
  lastCommitTime?: string;
  modifiedFiles: string[];
  recentDiff?: string;
  memorySummary?: string;
  contextBlock?: string;
  structuralGraphSummary?: string;
  tokenCeiling?: number;
  activeFileContent?: string;
  minimalChangeIntensity?: MinimalChangeIntensity;
}

export class ContextHarness {
  private tokenCeiling: number;
  private minimalChange: MinimalChangeEngine;

  constructor(tokenCeiling: number = 1500, minimalChangeIntensity: MinimalChangeIntensity = 'full') {
    this.tokenCeiling = tokenCeiling;
    this.minimalChange = new MinimalChangeEngine({ intensity: minimalChangeIntensity });
  }

  /**
   * Generates the structured context harness header for AI agent prompt injection.
   */
  public generateHeader(state: HarnessState): string {
    const intensity = state.minimalChangeIntensity;
    const rules = intensity
      ? new MinimalChangeEngine({ intensity })
      : this.minimalChange;

    const activeFileStr = state.activeFile
      ? `${state.activeFile}${state.cursorLine ? ` (L${state.cursorLine}:C${state.cursorColumn || 1})` : ''}`
      : 'None';

    const branchStr = state.gitBranch || 'main';
    const commitStr = state.lastCommitHash
      ? `${state.lastCommitHash.slice(0, 7)} (${state.lastCommitTime || 'recent'})`
      : 'Initial';

    const modifiedStr = state.modifiedFiles.length > 0
      ? state.modifiedFiles.slice(0, 5).join(', ') + (state.modifiedFiles.length > 5 ? ` +${state.modifiedFiles.length - 5} more` : '')
      : 'Clean';

    const compactDiff = TokenCompressor.formatCompactDiff(state.recentDiff || '', 10);
    const memorySection = state.contextBlock || state.memorySummary || 'Initialized';

    let hashline = '';
    if (state.activeFile && state.activeFileContent) {
      const lineCount = state.activeFileContent.split('\n').length;
      hashline = HashAnchorEngine.formatHashline(state.activeFile, state.activeFileContent, 1, lineCount);
    }

    const summarizedFocus = state.activeFileContent
      ? TokenCompressor.summarizeRead(state.activeFileContent, 16)
      : '';

    const ghostLine = resolveGhostLine({
      workspaceDir: state.workspaceDir,
      activeFile: state.activeFile,
      modifiedFiles: state.modifiedFiles
    });

    const buildRaw = (diffText: string, focusText: string, includeStructural: boolean, memoryText: string): string => {
      const parts = [
        '[HYPERSABMEMORY :: CONTEXT HARNESS]',
        `┌─ Workspace: ${state.workspaceName} | Branch: ${branchStr} | Checkpoint: ${commitStr}`,
        `├─ Active Focus: ${activeFileStr}`,
        `├─ Hashline: ${hashline || 'n/a'}`,
        `├─ Modified Files: [${modifiedStr}]`,
        ...(includeStructural ? [`├─ Structural Knowledge: ${state.structuralGraphSummary || 'Structural knowledge graph ready'}`] : []),
        `├─ Temporal Memory: ${memoryText}`,
        `└─ Diff Snapshot:\n${diffText}`,
        ...(focusText ? [`\n[SUMMARIZED READ]\n${focusText}\n`] : []),
        rules.generateMinimalChangeHeader(),
        '',
        '<STATE_FOCUS>',
        'Ensure all edits maintain non-blocking execution, adhere to project Rules.md, rely on the live Context Block for authoritative current memory, and treat Memory.md as historical or potentially outdated workspace notes (automatic projection retired).',
        `</STATE_FOCUS>${ghostLine ? `\n${ghostLine}` : ''}`
      ];
      return parts.join('\n');
    };

    // Priority-based assembly: shed optional read excerpt and diff detail before touching
    // protected objective, constraints, ghost paths, or state delimiters.
    const full = buildRaw(compactDiff, summarizedFocus, true, memorySection);
    const finish = (text: string, mode: string, memoryLength = memorySection.length) => {
      observe('header', t => {
        // Minimal rendering reorders individual lines and loses fact boundaries.
        const ranges = mode === 'minimal' ? undefined : t.facts;
        t.rendered = ranges?.filter(f => f.end <= memoryLength).map(f => f.member);
        return { mode, members: t.rendered,
          clipped: ranges?.filter(f => f.start < memoryLength && f.end > memoryLength).map(f => f.member),
          omitted: ranges?.filter(f => f.start >= memoryLength).map(f => f.member), budget: this.tokenCeiling, original: TokenCompressor.estimateTokens(full),
        used: TokenCompressor.estimateTokens(text), droppedRead: !!summarizedFocus && mode !== 'full',
        clippedMemory: mode === 'minimal' || memoryLength < memorySection.length, shortenedDiff: mode !== 'full' && mode !== 'noRead', omittedStructure: mode === 'slimmed' || mode === 'minimal' };
      });
      return text;
    };
    if (TokenCompressor.estimateTokens(full) <= this.tokenCeiling) {
      return finish(full, 'full');
    }

    const noRead = buildRaw(compactDiff, '', true, memorySection);
    if (TokenCompressor.estimateTokens(noRead) <= this.tokenCeiling) {
      return finish(noRead, 'noRead');
    }

    const shortDiff = TokenCompressor.formatCompactDiff(state.recentDiff || '', 4);
    const trimmedDiff = buildRaw(shortDiff, '', true, memorySection);
    if (TokenCompressor.estimateTokens(trimmedDiff) <= this.tokenCeiling) {
      return finish(trimmedDiff, 'trimmedDiff');
    }

    let retainedLength = memorySection.length;
    const compressedMemory = TokenCompressor.compressText(
      memorySection,
      Math.max(40, Math.floor(this.tokenCeiling * 0.35)),
      length => { retainedLength = length; }
    );
    const slimmed = buildRaw(
      state.recentDiff ? '[diff omitted to preserve state delimiters]' : 'No uncommitted changes',
      '',
      false,
      compressedMemory
    );
    if (TokenCompressor.estimateTokens(slimmed) <= this.tokenCeiling) {
      return finish(slimmed, 'slimmed', retainedLength);
    }

    // Ultra-tiny ceiling fallback: keep structural identity + ghost warning + hard ceiling.
    return finish(TokenCompressor.compressStructuredSections([
      {
        id: 'identity',
        protect: true,
        priority: 100,
        items: [
          '[HYPERSABMEMORY :: CONTEXT HARNESS]',
          `Workspace: ${state.workspaceName} | Branch: ${branchStr} | Focus: ${activeFileStr}`,
          ...(ghostLine ? [ghostLine] : [])
        ]
      },
      {
        id: 'memory',
        priority: 80,
        items: memorySection.split('\n').filter(Boolean)
      },
      {
        id: 'focus',
        priority: 60,
        heading: '<STATE_FOCUS>',
        footer: '</STATE_FOCUS>',
        items: ['Rely on live Context Block; Memory.md is historical.']
      }
    ], this.tokenCeiling), 'minimal');
  }
}

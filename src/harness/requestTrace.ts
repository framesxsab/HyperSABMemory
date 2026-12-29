import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

type Fields = Record<string, unknown>;
export interface RequestObserver {
  expected?: string;
  rendered?: number[];
  handoffFacts?: number[];
  facts?: Array<{ member: number; start: number; end: number }>;
  event(stage: string, fields: Fields): void;
  member(id: string): number;
}
export const requests = new AsyncLocalStorage<RequestObserver>();

// Callers supply only internal labels, numbers, booleans and request-local ordinals.
export function observe(stage: string, collect: (observer: RequestObserver) => Fields) {
  const observer = requests.getStore();
  if (!observer) return;
  try { observer.event(stage, collect(observer)); } catch { /* diagnostics cannot change a read */ }
}

export class RequestTrace implements RequestObserver {
  readonly traceId = randomUUID();
  readonly timestamp = new Date().toISOString();
  rendered?: number[];
  handoffFacts?: number[];
  facts?: Array<{ member: number; start: number; end: number }>;
  private start = performance.now();
  private previous = this.start;
  private ids = new Map<string, number>();
  private stages: Fields[] = [];
  private bytes = 0;
  private dropped = 0;
  constructor(readonly expected?: string) {}
  member(id: string) {
    if (!this.ids.has(id) && this.ids.size < 256) this.ids.set(id, this.ids.size + 1);
    return this.ids.get(id) ?? 0;
  }
  event(stage: string, fields: Fields) {
    const now = performance.now();
    const item = { stage, atMs: now - this.start, sincePreviousMs: now - this.previous, ...fields };
    this.previous = now;
    const size = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (this.bytes + size > 12000 || this.stages.length >= 48) { this.dropped++; return; }
    this.bytes += size;
    this.stages.push(item);
  }
  finish(route: string, outcome: string, delivered: Fields) {
    const report = { schemaVersion: 1, traceId: this.traceId, timestamp: this.timestamp, route,
      durationMs: performance.now() - this.start, outcome, stages: this.stages, delivered,
      droppedStages: this.dropped, truncated: !!this.dropped || this.ids.size >= 256,
      compliance: 'not_verified', unobservedStages: 'skipped_or_unavailable' };
    if (Buffer.byteLength(JSON.stringify(report)) > 16 * 1024) {
      report.delivered = {};
      report.truncated = true;
    }
    return report;
  }
}

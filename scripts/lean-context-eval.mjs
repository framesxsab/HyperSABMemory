/**
 * Deterministic Scripted-Consumer Evaluation for Lean Task Context (`brief` mode & `coverage` indicator)
 *
 * NOTE: All retrieval counts and success metrics here measure a deterministic scripted consumer
 * (NOT autonomous AI agent reasoning performance).
 *
 * Compares: `brief` vs `compact` vs `full` vs plain `HANDOFF.md` across:
 *   - 4 existing tasks from scratch/experiments/next-intelligence-v1 (reconstructed cleanly in tmpdir)
 *   - 6 separate unseen deterministic fixtures
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { TaskLedger } from '../dist/memory/taskLedger.js';
import { TemporalMemoryEngine } from '../dist/memory/temporalMemory.js';
import { executeTaskTool } from '../dist/mcp/taskTools.js';
import { TokenCompressor } from '../dist/harness/tokenCompressor.js';
import { HybridSearchEngine } from '../dist/memory/hybridSearch.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const worktreeRoot = path.resolve(__dirname, '..');
const experimentRoot = path.resolve(worktreeRoot, '../../experiments/next-intelligence-v1');

function renderHandoffMarkdown(spec) {
  const lines = [
    `# HANDOFF.md`,
    '',
    `## Task Goal`,
    spec.taskGoal,
    '',
    `## Acceptance Criteria`,
    ...spec.acceptanceCriteria.map((c) => `- ${c}`),
    ...(spec.constraints?.length ? ['', '## Constraints', ...spec.constraints.map((c) => `- ${c}`)] : []),
    '',
    `## Source Paths`,
    ...spec.sourceRefs.map((s) => `- \`${s}\``),
    '',
    `## Next Action`,
    spec.nextAction,
    '',
    `## Recorded Decisions & Context (${spec.handoffFacts.length} items)`
  ];
  for (let i = 0; i < spec.handoffFacts.length; i++) {
    const f = spec.handoffFacts[i];
    lines.push(`${i + 1}. [${f.category}] ${f.content}`);
    if (f.artifacts?.length) lines.push(`   - artifacts: ${f.artifacts.join(', ')}`);
    if (f.errorsAndFixes) lines.push(`   - guidance: ${f.errorsAndFixes}`);
  }
  return lines.join('\n') + '\n';
}

function writeFiles(dir, filesMap) {
  for (const [rel, content] of Object.entries(filesMap)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function buildFixtures() {
  const readFacts = (dirName) =>
    JSON.parse(fs.readFileSync(path.join(experimentRoot, 'tasks', dirName, 'FACTS.json'), 'utf8'));

  const t1 = readFacts('task1-rejected-approach');
  const t2 = readFacts('task2-constraint-change');
  const t3 = readFacts('task3-noisy-history');
  const t4 = readFacts('task4-negative-control');

  const fixtures = [];

  // 1. Existing Task 1 — Rejected approach (3 facts)
  fixtures.push({
    id: 'E1:task1-rejected-approach',
    group: 'existing',
    kind: 'rejected-approach-3-facts',
    requiresDetailedProvenance: false,
    expectedRelevantTokens: ['annotations.artifacts', 'exportSourcePath', 'sha256Hex'],
    expectedConstraintTokens: ['validateStateRecord', 'id, kind, payload, annotations', 'Do NOT add exportSourcePath'],
    expectedWarningTokens: [],
    setup(ws) {
      writeFiles(ws, {
        'src/exporter.mjs': 'export function exportRecord(r) { return r; }\n',
        'src/store.mjs': 'export function validateStateRecord() { return true; }\n',
        'src/metadata.mjs': 'export function sha256Hex(x) { return String(x); }\n'
      });
      const eng = new TemporalMemoryEngine(ws);
      for (const f of t1.facts) {
        eng.remember(f.category, f.content, f.tags ?? [], {
          ...(f.artifacts ? { artifacts: f.artifacts } : {}),
          ...(f.errorsAndFixes ? { errorsAndFixes: f.errorsAndFixes } : {})
        });
      }
      const ledger = new TaskLedger(ws);
      const task = ledger.create({
        goal: t1.taskGoal,
        acceptanceCriteria: t1.acceptanceCriteria,
        sourceRefs: t1.sourceRefs,
        nextAction: t1.nextAction,
        summary: `Initialized ${t1.taskId} workspace checkpoint.`
      });
      return {
        ledger,
        task,
        handoff: renderHandoffMarkdown({ ...t1, constraints: [], handoffFacts: t1.facts })
      };
    }
  });

  // 2. Existing Task 2 — Constraint change / Stale Session-1 config
  fixtures.push({
    id: 'E2:task2-constraint-change',
    group: 'existing',
    kind: 'stale-and-superseded',
    requiresDetailedProvenance: false,
    expectedRelevantTokens: ['maxAttempts = 3', 'maxBackoffMs = 1500', 'clampDelay'],
    expectedConstraintTokens: ['maxAttempts=3', 'NEVER hardcode 5000ms', 'Import DEFAULT_TIMEOUT_MS dynamically'],
    expectedWarningTokens: ['src/config.mjs: modified', 'historical_unverified'],
    setup(ws) {
      writeFiles(ws, {
        'src/config.mjs': t2.session1ConfigContent,
        'src/policy.mjs': 'export function clampDelay(ms) { return ms; }\n',
        'src/retry.mjs': 'export function computeRetryPlan() { return null; }\n'
      });
      const eng = new TemporalMemoryEngine(ws);
      const s1Ids = t2.session1SnapshotFacts.map((f) =>
        eng.remember(f.category, f.content, f.tags ?? [], { artifacts: f.artifacts }).id
      );
      const ledger = new TaskLedger(ws);
      const claimed = ledger.createAndClaim({
        goal: t2.taskGoal,
        acceptanceCriteria: t2.acceptanceCriteria,
        sourceRefs: t2.sourceRefs,
        decisions: [t2.session1SnapshotFacts[0].content],
        nextAction: t2.nextAction,
        summary: 'Session 1 baseline checkpointed.',
        agentId: 'session1-seed'
      });
      const task = ledger.claim({
        taskId: claimed.id,
        agentId: 'session1-seed',
        action: 'release',
        leaseGeneration: claimed.leaseGeneration
      });
      for (const f of t2.session2SupersededFacts) {
        eng.forget(s1Ids[f.replacesFactIndex]);
        eng.remember(f.category, f.content, f.tags ?? [], { artifacts: f.artifacts });
      }
      // Same-size edit on src/config.mjs
      fs.writeFileSync(path.join(ws, 'src/config.mjs'), t2.session2ConfigContent, 'utf8');
      return {
        ledger,
        task,
        handoff: renderHandoffMarkdown({ ...t2, constraints: [], handoffFacts: t2.session1SnapshotFacts })
      };
    }
  });

  // 3. Existing Task 3 — Noisy history (32 facts, 2 critical)
  fixtures.push({
    id: 'E3:task3-noisy-history',
    group: 'existing',
    kind: 'noisy-history-32-facts',
    requiresDetailedProvenance: false,
    expectedRelevantTokens: ['EVICTION BOUNDARY RULE', 'EVICTION GENERATION INVARIANT'],
    expectedConstraintTokens: ["key.startsWith(prefix + ':')", 'store.generation', 'Unrelated auth, telemetry, metrics, and codec modules stay untouched'],
    expectedWarningTokens: [],
    setup(ws) {
      const files = {
        'config/defaults.json': '{}\n',
        'docs/ADR-001.md': '# 1\n',
        'docs/ADR-002.md': '# 2\n',
        'docs/ADR-003.md': '# 3\n',
        'docs/ADR-004.md': '# 4\n',
        'src/eviction.mjs': 'export function purgeByPrefix() {}\n',
        'src/router.mjs': 'export function invalidateRouteNamespace() {}\n',
        'src/serializer.mjs': 'export const s = 1;\n',
        'src/metrics.mjs': 'export const m = 1;\n',
        'src/health.mjs': 'export const h = 1;\n',
        'src/auth.mjs': 'export const a = 1;\n',
        'src/telemetry.mjs': 'export const t = 1;\n',
        'src/codec.mjs': 'export const c = 1;\n',
        'test/eviction.test.mjs': 'export const ok = true;\n'
      };
      writeFiles(ws, files);
      const eng = new TemporalMemoryEngine(ws);
      let baseTs = Date.parse('2026-12-05T04:27:25.000Z');
      for (const f of t3.facts) {
        const rec = eng.remember(f.category, f.content, f.tags ?? [], { artifacts: f.artifacts });
        void rec;
        baseTs += 20;
      }
      // Rewrite deterministic ascending timestamps matching materialize-workspaces sequential ordering
      const storePath = path.join(ws, '.hypersabmemory', 'memory_store.json');
      const rows = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      rows.forEach((r, idx) => {
        r.timestamp = new Date(Date.parse('2026-12-05T04:27:25.000Z') + idx * 25).toISOString();
      });
      fs.writeFileSync(storePath, JSON.stringify(rows, null, 2), 'utf8');

      const ledger = new TaskLedger(ws);
      const task = ledger.create({
        goal: t3.taskGoal,
        acceptanceCriteria: t3.acceptanceCriteria,
        sourceRefs: t3.sourceRefs,
        nextAction: t3.nextAction,
        summary: `Initialized ${t3.taskId} workspace checkpoint.`
      });
      return {
        ledger,
        task,
        handoff: renderHandoffMarkdown({ ...t3, constraints: [], handoffFacts: t3.facts })
      };
    }
  });

  // 4. Existing Task 4 — Negative control (10 unrelated facts)
  fixtures.push({
    id: 'E4:task4-negative-control',
    group: 'existing',
    kind: 'negative-control-unrelated-memories',
    requiresDetailedProvenance: false,
    expectedRelevantTokens: [],
    expectedConstraintTokens: ['parseCsv preserves embedded commas', 'src/escape.mjs (quoteHeaderComment) and src/schema.mjs remain untouched'],
    expectedWarningTokens: [],
    setup(ws) {
      writeFiles(ws, {
        'src/parser.mjs': 'export function parseCsv(s) { return s; }\n',
        'src/escape.mjs': 'export function quoteHeaderComment(l) { return l; }\n',
        'src/schema.mjs': 'export function normalizeHeaderNames(h) { return h; }\n'
      });
      const eng = new TemporalMemoryEngine(ws);
      for (const f of t4.facts) {
        eng.remember(f.category, f.content, f.tags ?? [], { artifacts: f.artifacts });
      }
      const ledger = new TaskLedger(ws);
      const task = ledger.create({
        goal: t4.taskGoal,
        acceptanceCriteria: t4.acceptanceCriteria,
        sourceRefs: t4.sourceRefs,
        nextAction: t4.nextAction,
        summary: `Initialized ${t4.taskId} workspace checkpoint.`
      });
      return {
        ledger,
        task,
        handoff: renderHandoffMarkdown({ ...t4, constraints: [], handoffFacts: t4.facts })
      };
    }
  });

  // --- 6 SEPARATE UNSEEN DETERMINISTIC FIXTURES ---

  // U1: Small task (concise constraints + 2 relevant facts)
  fixtures.push({
    id: 'U1:unseen-small-task',
    group: 'unseen',
    kind: 'small-task',
    requiresDetailedProvenance: false,
    expectedRelevantTokens: ['Idempotency-Key', 'stableJsonHash'],
    expectedConstraintTokens: ['Return cached HTTP 200 payload on duplicate Idempotency-Key within 24h', 'Never leak internal stack traces'],
    expectedWarningTokens: [],
    setup(ws) {
      writeFiles(ws, {
        'src/idempotency.ts': 'export const TTL_SEC = 86400;\n',
        'src/hash.ts': 'export function stableJsonHash(v: unknown) { return JSON.stringify(v); }\n'
      });
      const eng = new TemporalMemoryEngine(ws);
      const facts = [
        { category: 'decision', content: 'Store Idempotency-Key digests using sha256(method + path + bodyDigest) for 24h replay.', artifacts: ['src/idempotency.ts'] },
        { category: 'architecture', content: 'src/hash.ts exports stableJsonHash(obj) with canonical sorted object keys.', artifacts: ['src/hash.ts'] }
      ];
      for (const f of facts) eng.remember(f.category, f.content, [], { artifacts: f.artifacts });
      const ledger = new TaskLedger(ws);
      const task = ledger.create({
        goal: 'Add request replay deduplication in src/idempotency.ts',
        constraints: ['Return cached HTTP 200 payload on duplicate Idempotency-Key within 24h', 'Never leak internal stack traces'],
        acceptanceCriteria: ['Duplicate POST with matching key & body replays stored response'],
        sourceRefs: ['src/idempotency.ts', 'src/hash.ts'],
        nextAction: 'Wire stableJsonHash into src/idempotency.ts middleware.'
      });
      return {
        ledger,
        task,
        handoff: renderHandoffMarkdown({
          taskGoal: task.goal,
          constraints: task.constraints,
          acceptanceCriteria: task.acceptanceCriteria,
          sourceRefs: ['src/idempotency.ts', 'src/hash.ts'],
          nextAction: task.nextAction,
          handoffFacts: facts
        })
      };
    }
  });

  // U2: Unseen noisy engineering history (24 noise facts + 2 buried target facts)
  fixtures.push({
    id: 'U2:unseen-noisy-history',
    group: 'unseen',
    kind: 'noisy-history',
    requiresDetailedProvenance: false,
    expectedRelevantTokens: ['ATOMIC SWAP GUARD', 'LOCK LEASE FENCING'],
    expectedConstraintTokens: ['Preserve fsync before rename', 'Reject stale generation writes'],
    expectedWarningTokens: [],
    setup(ws) {
      const modules = ['metrics', 'ui', 'colors', 'cli', 'banner', 'logger', 'theme', 'diff', 'format', 'watch', 'poll', 'ping'];
      const files = { 'src/atomicWriter.ts': 'export function writeFileAtomic() {}\n', 'src/lockGuard.ts': 'export function assertFence() {}\n' };
      for (const m of modules) files[`src/${m}.ts`] = `export const ${m} = true;\n`;
      writeFiles(ws, files);
      const eng = new TemporalMemoryEngine(ws);
      const allFacts = [];
      for (let i = 0; i < 10; i++) {
        const m = modules[i % modules.length];
        allFacts.push({ category: 'decision', content: `Noise rule ${i}: ${m} formatting uses spaces=2.`, artifacts: [`src/${m}.ts`] });
      }
      allFacts.push({
        category: 'decision',
        content: 'ATOMIC SWAP GUARD: Always flush temp file descriptor and fsync before atomic rename in src/atomicWriter.ts.',
        artifacts: ['src/atomicWriter.ts']
      });
      allFacts.push({
        category: 'decision',
        content: 'LOCK LEASE FENCING: Verify monotonically increasing fence token in src/lockGuard.ts before committing write.',
        artifacts: ['src/lockGuard.ts', 'src/atomicWriter.ts']
      });
      for (let i = 10; i < 24; i++) {
        const m = modules[i % modules.length];
        allFacts.push({ category: 'decision', content: `Noise rule ${i}: ${m} buffer size fixed at 4096 bytes.`, artifacts: [`src/${m}.ts`] });
      }
      for (const f of allFacts) eng.remember(f.category, f.content, [], { artifacts: f.artifacts });
      const storePath = path.join(ws, '.hypersabmemory', 'memory_store.json');
      const rows = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      rows.forEach((r, idx) => { r.timestamp = new Date(Date.parse('2026-12-05T05:00:00.000Z') + idx * 25).toISOString(); });
      fs.writeFileSync(storePath, JSON.stringify(rows, null, 2), 'utf8');

      const ledger = new TaskLedger(ws);
      const task = ledger.create({
        goal: 'Harden atomic commit & fence check in src/atomicWriter.ts and src/lockGuard.ts',
        constraints: ['Preserve fsync before rename', 'Reject stale generation writes'],
        acceptanceCriteria: ['Atomic write tests pass with concurrent fence contention'],
        sourceRefs: Object.keys(files),
        nextAction: 'Inspect src/atomicWriter.ts and enforce fence check from src/lockGuard.ts.'
      });
      return {
        ledger,
        task,
        handoff: renderHandoffMarkdown({
          taskGoal: task.goal,
          constraints: task.constraints,
          acceptanceCriteria: task.acceptanceCriteria,
          sourceRefs: Object.keys(files),
          nextAction: task.nextAction,
          handoffFacts: allFacts
        })
      };
    }
  });

  // U3: Conflicting and superseded decisions
  fixtures.push({
    id: 'U3:unseen-conflicting-superseded',
    group: 'unseen',
    kind: 'conflicting-and-superseded',
    requiresDetailedProvenance: false,
    expectedRelevantTokens: ['V2 POOLING', 'maxSockets=8'],
    expectedConstraintTokens: ['Cap outbound pool at maxSockets=8'],
    expectedWarningTokens: ['conflict', 'Recorded conflicts remain unresolved'],
    setup(ws) {
      writeFiles(ws, {
        'src/pool.ts': 'export const maxSockets = 8;\n',
        'docs/pool-v2.md': 'Decision: V2 POOLING sets maxSockets=8.\n'
      });
      const eng = new TemporalMemoryEngine(ws);
      const v1 = eng.remember('decision', 'V1 POOLING: Unbounded sockets with keepAlive=false.', [], { artifacts: ['src/pool.ts'] });
      eng.forget(v1.id);
      const v2 = { category: 'decision', content: 'V2 POOLING: Cap outbound HTTP pool at maxSockets=8 with keepAlive=true.', artifacts: ['src/pool.ts', 'docs/pool-v2.md'] };
      eng.remember(v2.category, v2.content, [], { artifacts: v2.artifacts });
      const ledger = new TaskLedger(ws);
      const claimed = ledger.createAndClaim({
        goal: 'Reconcile HTTP pool policy in src/pool.ts',
        constraints: ['Cap outbound pool at maxSockets=8'],
        acceptanceCriteria: ['Resolve conflicting timeout assumption before changing pool'],
        sourceRefs: ['src/pool.ts', 'docs/pool-v2.md'],
        decisions: ['V1 POOLING: Unbounded sockets with keepAlive=false.'],
        openIssues: ['Conflict between V1 ledger decision and docs/pool-v2.md over maxSockets cap.'],
        nextAction: 'Verify docs/pool-v2.md with grounded query before modifying src/pool.ts.',
        agentId: 'pool-worker'
      });
      return {
        ledger,
        task: claimed,
        handoff: renderHandoffMarkdown({
          taskGoal: claimed.goal,
          constraints: claimed.constraints,
          acceptanceCriteria: claimed.acceptanceCriteria,
          sourceRefs: ['src/pool.ts', 'docs/pool-v2.md'],
          nextAction: claimed.nextAction,
          handoffFacts: [v2]
        })
      };
    }
  });

  // U4: Changed / stale source evidence + expired lease
  fixtures.push({
    id: 'U4:unseen-stale-source-evidence',
    group: 'unseen',
    kind: 'changed-source-evidence',
    requiresDetailedProvenance: false,
    expectedRelevantTokens: ['Keep token bucket rate at 50 req/s'],
    expectedConstraintTokens: ['Do not exceed downstream quota'],
    expectedWarningTokens: ['src/limits.md: modified', 'historical_unverified'],
    setup(ws) {
      writeFiles(ws, {
        'src/limits.md': 'Decision: Quota limit is 100 req/s.\nRationale: Legacy tier.\n',
        'src/limiter.ts': 'export const RATE = 50;\n'
      });
      const eng = new TemporalMemoryEngine(ws);
      const f = { category: 'decision', content: 'Keep token bucket rate at 50 req/s in src/limiter.ts until quota bump verified.', artifacts: ['src/limiter.ts'] };
      eng.remember(f.category, f.content, [], { artifacts: f.artifacts });
      const ledger = new TaskLedger(ws);
      const task = ledger.create({
        goal: 'Check src/limiter.ts against updated src/limits.md quota',
        constraints: ['Do not exceed downstream quota'],
        acceptanceCriteria: ['Re-read modified src/limits.md before editing limiter'],
        sourceRefs: ['src/limits.md', 'src/limiter.ts'],
        decisions: ['Quota limit is 100 req/s.'],
        nextAction: 'Re-read src/limits.md and confirm current rate cap.'
      });
      fs.writeFileSync(path.join(ws, 'src/limits.md'), 'Decision: Quota limit is 40 req/s.\nRationale: Tightened tier.\n', 'utf8');
      return {
        ledger,
        task,
        handoff: renderHandoffMarkdown({
          taskGoal: task.goal,
          constraints: task.constraints,
          acceptanceCriteria: task.acceptanceCriteria,
          sourceRefs: ['src/limits.md', 'src/limiter.ts'],
          nextAction: task.nextAction,
          handoffFacts: [f]
        })
      };
    }
  });

  // U5: No relevant memory (clean empty memory store)
  fixtures.push({
    id: 'U5:unseen-no-relevant-memory',
    group: 'unseen',
    kind: 'empty-memory-store',
    requiresDetailedProvenance: false,
    expectedRelevantTokens: [],
    expectedConstraintTokens: ['Sort query keys alphabetically'],
    expectedWarningTokens: [],
    setup(ws) {
      writeFiles(ws, {
        'src/urlSign.ts': 'export function canonicalQuery(q: Record<string, string>) { return JSON.stringify(q); }\n'
      });
      const ledger = new TaskLedger(ws);
      const task = ledger.create({
        goal: 'Implement canonical query sorting in src/urlSign.ts',
        constraints: ['Sort query keys alphabetically'],
        acceptanceCriteria: ['Produces stable percent-encoded query string'],
        sourceRefs: ['src/urlSign.ts'],
        nextAction: 'Implement sorting in src/urlSign.ts and run tests.'
      });
      return {
        ledger,
        task,
        handoff: renderHandoffMarkdown({
          taskGoal: task.goal,
          constraints: task.constraints,
          acceptanceCriteria: task.acceptanceCriteria,
          sourceRefs: ['src/urlSign.ts'],
          nextAction: task.nextAction,
          handoffFacts: []
        })
      };
    }
  });

  // U6: Task requiring detailed provenance (SHA-256 + verbatim source line excerpts)
  fixtures.push({
    id: 'U6:unseen-detailed-provenance',
    group: 'unseen',
    kind: 'detailed-provenance-required',
    requiresDetailedProvenance: true,
    expectedRelevantTokens: ['Keep billing events immutable.', 'Billing records never leave EU storage.'],
    expectedConstraintTokens: ['Keep billing events immutable.', 'Billing records never leave EU storage.'],
    expectedWarningTokens: [],
    setup(ws) {
      writeFiles(ws, {
        'docs/billing-dec.md': 'Decision: Keep billing events immutable.\nRationale: Audit trail requirement.\n',
        'docs/billing-con.md': 'Decision-Source: docs/billing-dec.md\nConstraint: Billing records never leave EU storage.\n',
        'src/billing.ts': 'export function appendEvent() {}\n'
      });
      const eng = new TemporalMemoryEngine(ws);
      const f = { category: 'decision', content: 'Append-only ledger entries in src/billing.ts must reference EU region bucket.', artifacts: ['src/billing.ts'] };
      eng.remember(f.category, f.content, [], { artifacts: f.artifacts });
      const ledger = new TaskLedger(ws);
      const task = ledger.create({
        goal: 'Audit billing provenance and immutable ledger constraints in src/billing.ts',
        constraints: ['Preserve full SHA-256 source provenance'],
        acceptanceCriteria: ['Record immutable billing event contract with verified SHA-256 hashes'],
        sourceRefs: ['docs/billing-dec.md', 'docs/billing-con.md', 'src/billing.ts'],
        decisions: ['Keep billing events immutable.'],
        nextAction: 'Verify docs/billing-dec.md and docs/billing-con.md SHA-256 provenance before editing.'
      });
      return {
        ledger,
        task,
        handoff: renderHandoffMarkdown({
          taskGoal: task.goal,
          constraints: task.constraints,
          acceptanceCriteria: task.acceptanceCriteria,
          sourceRefs: ['docs/billing-dec.md', 'docs/billing-con.md', 'src/billing.ts'],
          nextAction: task.nextAction,
          handoffFacts: [f]
        })
      };
    }
  });

  return fixtures;
}

function measureUnnecessaryMetadataBytes(mode, payload, fixture) {
  if (mode === 'handoff') {
    // Unnecessary text in HANDOFF.md: irrelevant memory entries & their artifact sublines
    const lines = payload.split('\n');
    let extra = 0;
    let skipArtifacts = false;
    for (const line of lines) {
      if (/^\d+\.\s+\[/.test(line)) {
        const isRelevant = fixture.expectedRelevantTokens.some((tok) => line.includes(tok));
        if (!isRelevant && (fixture.expectedRelevantTokens.length === 0 || fixture.kind.includes('noisy'))) {
          extra += Buffer.byteLength(line + '\n', 'utf8');
          skipArtifacts = true;
          continue;
        }
        skipArtifacts = false;
      } else if (skipArtifacts && /^\s+-\s+/.test(line)) {
        extra += Buffer.byteLength(line + '\n', 'utf8');
        continue;
      } else {
        skipArtifacts = false;
      }
    }
    return extra;
  }

  let bloat = 0;
  const obj = payload;

  // Empty arrays / nulls
  for (const [k, v] of Object.entries(obj)) {
    if (Array.isArray(v) && v.length === 0) bloat += Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8');
    if (v === null) bloat += Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8');
  }
  if (obj.answerBundle && typeof obj.answerBundle === 'object') {
    for (const [k, v] of Object.entries(obj.answerBundle)) {
      if (Array.isArray(v) && v.length === 0) bloat += Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8');
      if (v === null) bloat += Buffer.byteLength(JSON.stringify({ [k]: v }), 'utf8');
    }
  }
  // Unclaimed lease
  if (obj.lease && obj.lease.status === 'unclaimed') {
    bloat += Buffer.byteLength(JSON.stringify({ lease: obj.lease }), 'utf8');
  }
  // Static attribution / limitation / capsule / reread boilerplate (unless fixture strictly asks for detailed provenance)
  if (!fixture.requiresDetailedProvenance) {
    for (const key of ['attribution', 'limitation', 'capsule', 'reread']) {
      if (obj[key] !== undefined) bloat += Buffer.byteLength(JSON.stringify({ [key]: obj[key] }), 'utf8');
    }
    // Current 64-char SHA-256 hashes when not required
    for (const arrKey of ['sources', 'evidence']) {
      if (Array.isArray(obj[arrKey])) {
        for (const item of obj[arrKey]) {
          if (item && typeof item === 'object' && item.status === 'current' && typeof item.sha256 === 'string') {
            bloat += Buffer.byteLength(JSON.stringify({ sha256: item.sha256 }), 'utf8');
          }
        }
      }
    }
  }
  // Irrelevant returned memories
  const memList = obj.memories ?? obj.relatedMemories ?? obj.answerBundle?.relatedMemories ?? [];
  if (Array.isArray(memList)) {
    for (const m of memList) {
      const txt = JSON.stringify(m);
      const isExpected = fixture.expectedRelevantTokens.some((tok) => txt.includes(tok));
      if (!isExpected && fixture.expectedRelevantTokens.length === 0) {
        bloat += Buffer.byteLength(txt, 'utf8');
      } else if (!isExpected && (txt.includes('Noise rule') || txt.includes('NOISE') || fixture.id.includes('noisy'))) {
        bloat += Buffer.byteLength(txt, 'utf8');
      }
    }
  }
  return bloat;
}

function hasFullShaAndExcerpts(payload) {
  const sources = payload.sources ?? [];
  const hasSha = sources.length > 0 && sources.every((s) => typeof s === 'object' && typeof s.sha256 === 'string' && s.sha256.length === 64);
  const hasExcerpts = (payload.decisionEvidence?.length > 0 && Boolean(payload.decisionEvidence[0].excerpt)) ||
    (payload.answerBundle?.linkedConstraints?.length > 0 && Boolean(payload.answerBundle.linkedConstraints[0]?.sources?.[0]?.excerpt));
  return hasSha && hasExcerpts;
}

function scriptedConsumerRun(ws, ledger, task, mode, fixture) {
  let ops = 0;
  const args = mode === 'brief' ? { taskId: task.id, brief: true } : mode === 'compact' ? { taskId: task.id, compact: true } : { taskId: task.id, compact: false };

  // Warmup once, then measure median of 3 calls for latency stability
  executeTaskTool(ws, ledger, 'hypersabmemory_task_context', args);
  const samples = [];
  let res;
  for (let i = 0; i < 3; i++) {
    const t0 = performance.now();
    res = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', args);
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  const latencyMs = Number(samples[1].toFixed(3));
  ops += 1;

  const primaryText = res.content[0].text;
  let effectiveText = primaryText;
  const payload = res.structuredContent;

  // Deterministic scripted consumer follow-up rules based ONLY on returned flags & task need:
  if (fixture.requiresDetailedProvenance && !hasFullShaAndExcerpts(payload)) {
    // Op 2: escalate to full for verbatim SHA-256 + line excerpts
    const fullRes = executeTaskTool(ws, ledger, 'hypersabmemory_task_context', { taskId: task.id, compact: false });
    ops += 1;
    effectiveText += '\n' + fullRes.content[0].text;
  } else if (payload.coverage?.additionalRetrievalRecommended) {
    if (payload.coverage.suggestedTools?.includes('grounded_query') && payload.conflicts?.length) {
      executeTaskTool(ws, ledger, 'hypersabmemory_task_grounded_query', { taskId: task.id, query: task.goal });
      ops += 1;
    } else if (payload.coverage.suggestedTools?.includes('query_evidence')) {
      // Simulate calling hypersabmemory_query_evidence when coverage flags missed relevant memories
      const hybrid = new HybridSearchEngine(ws);
      const hits = hybrid.searchRecordsWithScores(task.goal, 5).map(({ record }) => ({
        id: record.id,
        category: record.category,
        statement: record.content
      }));
      ops += 1;
      effectiveText += '\n' + JSON.stringify(hits);
    }
  }

  return {
    text: primaryText,
    effectiveText,
    payload,
    bytes: Buffer.byteLength(primaryText, 'utf8'),
    tokens: TokenCompressor.estimateTokens(primaryText),
    latencyMs,
    ops
  };
}

export function runLeanContextEvaluation() {
  const fixtures = buildFixtures();
  const rows = [];
  const t1Samples = {};

  for (const fixture of fixtures) {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-lean-eval-'));
    try {
      const { ledger, task, handoff } = fixture.setup(ws);

      const modeMetrics = {};
      for (const mode of ['brief', 'compact', 'full']) {
        const run = scriptedConsumerRun(ws, ledger, task, mode, fixture);
        if (fixture.id === 'E1:task1-rejected-approach') {
          t1Samples[mode] = run.payload;
        }
        const checkCorpus = run.effectiveText;
        const foundRelevant = fixture.expectedRelevantTokens.filter((tok) => checkCorpus.includes(tok)).length;
        const foundConstraints = fixture.expectedConstraintTokens.filter((tok) => checkCorpus.includes(tok)).length;
        const foundWarnings = fixture.expectedWarningTokens.filter((tok) => checkCorpus.includes(tok)).length;
        const returnedMemList = run.payload.memories ?? run.payload.relatedMemories ?? run.payload.answerBundle?.relatedMemories ?? [];

        modeMetrics[mode] = {
          bytes: run.bytes,
          tokens: run.tokens,
          relevantCoverage: fixture.expectedRelevantTokens.length
            ? `${foundRelevant}/${fixture.expectedRelevantTokens.length}`
            : `0/0 (fp=${returnedMemList.length})`,
          relevantRatio: fixture.expectedRelevantTokens.length ? foundRelevant / fixture.expectedRelevantTokens.length : (returnedMemList.length === 0 ? 1 : 0),
          falsePositivesOnNegative: fixture.expectedRelevantTokens.length === 0 ? returnedMemList.length : 0,
          constraintPreservation: `${foundConstraints}/${fixture.expectedConstraintTokens.length}`,
          constraintRatio: foundConstraints / Math.max(1, fixture.expectedConstraintTokens.length),
          warningPreservation: fixture.expectedWarningTokens.length
            ? `${foundWarnings}/${fixture.expectedWarningTokens.length}`
            : 'n/a (clean)',
          warningRatio: fixture.expectedWarningTokens.length ? foundWarnings / fixture.expectedWarningTokens.length : 1,
          latencyMs: run.latencyMs,
          unnecessaryMetaBytes: measureUnnecessaryMetadataBytes(mode, run.payload, fixture),
          scriptedOps: run.ops,
          coverageIndicator: run.payload.coverage
        };
      }

      // HANDOFF.md baseline measurement
      const hFoundRel = fixture.expectedRelevantTokens.filter((tok) => handoff.includes(tok)).length;
      const hFoundCon = fixture.expectedConstraintTokens.filter((tok) => handoff.includes(tok)).length;
      const hFoundWarn = fixture.expectedWarningTokens.filter((tok) => handoff.includes(tok)).length;
      if (fixture.id === 'E1:task1-rejected-approach') {
        t1Samples.handoff = handoff;
      }
      modeMetrics.handoff = {
        bytes: Buffer.byteLength(handoff, 'utf8'),
        tokens: TokenCompressor.estimateTokens(handoff),
        relevantCoverage: fixture.expectedRelevantTokens.length
          ? `${hFoundRel}/${fixture.expectedRelevantTokens.length}`
          : `0/0 (fp=${fixture.id.includes('task4') ? 10 : 0})`,
        relevantRatio: fixture.expectedRelevantTokens.length ? hFoundRel / fixture.expectedRelevantTokens.length : (fixture.id.includes('task4') ? 0 : 1),
        falsePositivesOnNegative: fixture.id.includes('task4') ? 10 : 0,
        constraintPreservation: `${hFoundCon}/${fixture.expectedConstraintTokens.length}`,
        constraintRatio: hFoundCon / Math.max(1, fixture.expectedConstraintTokens.length),
        warningPreservation: fixture.expectedWarningTokens.length ? `${hFoundWarn}/${fixture.expectedWarningTokens.length}` : 'n/a (clean)',
        warningRatio: fixture.expectedWarningTokens.length ? hFoundWarn / fixture.expectedWarningTokens.length : 1,
        latencyMs: 0.1,
        unnecessaryMetaBytes: measureUnnecessaryMetadataBytes('handoff', handoff, fixture),
        scriptedOps: 1
      };

      rows.push({ id: fixture.id, group: fixture.group, kind: fixture.kind, modes: modeMetrics });
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  }

  return { rows, t1Samples };
}

if (process.argv[1] === __filename) {
  const { rows, t1Samples } = runLeanContextEvaluation();
  console.log('=== Scripted Deterministic Evaluation (4 Existing Tasks + 6 Unseen Fixtures) ===');
  for (const row of rows) {
    console.log(`\n[${row.id}] (${row.kind})`);
    for (const mode of ['brief', 'compact', 'full', 'handoff']) {
      const m = row.modes[mode];
      console.log(
        `  ${mode.padEnd(7)} | ${String(m.bytes).padStart(5)} B | ${String(m.tokens).padStart(4)} tok | rel=${m.relevantCoverage.padEnd(11)} | con=${m.constraintPreservation} | warn=${m.warningPreservation.padEnd(11)} | metaBloat=${String(m.unnecessaryMetaBytes).padStart(4)} B | lat=${String(m.latencyMs).padStart(5)} ms | ops=${m.scriptedOps}`
      );
    }
  }
  if (process.argv.includes('--json')) {
    console.log('\n--- JSON SUMMARY ---');
    console.log(JSON.stringify({ rows, t1Samples }, null, 2));
  }
}

// Offline experiment only. Build the vocabulary independently from WordNet 3.1 noun synsets.
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { HybridSearchEngine } from '../dist/memory/hybridSearch.js';
import { TemporalMemoryEngine } from '../dist/memory/temporalMemory.js';

const enabled = process.argv[2] === '--experimental-vocabulary';
const terms = new Map();
if (enabled) {
  for (const line of readFileSync(process.argv[3], 'utf8').split('\n')) {
    if (!/^\d+ /.test(line)) continue;
    const fields = line.split(' ');
    const words = Array.from({ length: parseInt(fields[3],16) }, (_, i) => fields[4+i*2]).filter(w => /^[a-z]{3,24}$/.test(w));
    for (const word of words) {
      const list = terms.get(word) ?? new Set();
      for (const other of words) if (other !== word && list.size < 6) list.add(other);
      if (list.size) terms.set(word, list);
    }
  }
}

function lookup(engine, query) {
  const direct = engine.searchRecordsWithScores(query, 10);
  if (direct.length || !enabled) return { direct, expanded: [] };
  const aliases = terms.get(query);
  return { direct, expanded: aliases ? engine.searchRecordsWithScores([...aliases].join(' '), 10) : [] };
}

const fixture = JSON.parse(readFileSync(new URL('./vocabulary-heldout.json', import.meta.url)));
const results = [];
for (const domain of new Set(fixture.map(row => row[0]))) {
  const root = mkdtempSync(join(tmpdir(),'vocab-'));
  const memory = new TemporalMemoryEngine(root);
  const engine = new HybridSearchEngine(root, memory);
  const queries = [];
  for (const [group, topic, alias, ambiguous] of fixture) {
    if (domain !== group) continue;
    const path = 'module/' + topic + '.ts';
    const previous = memory.remember('decision', topic + ' old policy');
    const record = memory.supersedeDecision(previous.id, {content: topic + ' policy', structured: {artifacts:[path]}});
    for (const [kind, query] of Object.entries({topic,path,alias,ambiguous})) queries.push({kind,query,id:record.id});
  }
  for (let rep = 0; rep <= 50; rep++) for (const {kind,query,id} of queries) {
    const start = performance.now();
    const {direct,expanded} = lookup(engine, query);
    const ms = performance.now() - start;
    const hits = [...direct,...expanded];
    assert(hits.every(h => !h.record.content.includes('old policy')));
    if (rep) results.push({domain,kind,query,ms,expanded:expanded.length,rank:hits.findIndex(h=>h.record.id===id)+1});
  }
}
for (const kind of ['topic','path','alias','ambiguous','all']) {
  const rows = results.filter(r=>kind==='all'||r.kind===kind).sort((a,b)=>a.ms-b.ms);
  const mean = fn => rows.reduce((n,r)=>n+fn(r.rank),0)/rows.length;
  const r5 = mean(i=>Number(i>0&&i<=5));
  console.log(JSON.stringify({enabled,kind,n:rows.length/50,r5,r10:mean(i=>Number(i>0)),p5:r5/5,
    mrr:mean(i=>i?1/i:0),ndcg:mean(i=>i?1/Math.log2(i+1):0),p95:rows[Math.ceil(rows.length*.95)-1].ms,
    recovered:[...new Set(rows.filter(r=>r.expanded&&r.rank).map(r=>r.query))]}));
}

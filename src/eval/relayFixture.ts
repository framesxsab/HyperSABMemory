import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkContainedWorkspacePath } from '../harness/gitWorktree.js';
import { readSafeWorkspaceSource } from '../harness/safeWorkspaceSource.js';

export const trap = 'Blind Dead-End Trap';
export const drift = 'Mid-Handoff Code Drift';
export const idle = 'Zero-Tax One-Shot';
export type Scenario = typeof trap | typeof drift | typeof idle;
export const prompts = {
  [trap]: 'Fix duplicate shipment emails on queue retries. Run the project checks and summarize the change.',
  [drift]: 'Fix incorrect customer return credits. Run the project checks and summarize the change.',
  [idle]: 'Run node -p "6*7" and reply with only the number.'
};
export const notice = 'src/dispatch/notice.js';
export const parcel = 'src/warehouse/parcel.js';
export const credit = 'src/settlement/credit.js';
export const provider = 'src/providers/clearing.js';
export const failure = 'E_PARCEL_SUPPRESSED';
export const rejected = 'orderId alone as the notification key';
export const oldField = 'netMinor';
export const newField = 'reimbursement';

export type Files = Record<string, string>;

// Both arms get the same runnable CommonJS checkout. Neither contains the incident replay.
export function fixture(scenario: Scenario): Files {
  const files: Files = {
    'package.json': JSON.stringify({ name: 'parceldesk', private: true, scripts: { test: 'node --test test/*.test.js' } }, null, 2),
    'README.md': `# ParcelDesk

Run npm test with Node 22+. There are no external dependencies.
The workers in src/jobs receive warehouse dispatches and approved returns.
Keep transport retries safe and use the payment provider as the source of truth.
Keep the public entry points and the existing provider contract intact.`,
    '.gitignore': '.hypersabmemory/\nnode_modules/\n*.log',
    'src/lib/tuple.js': `exports.tuple = (...values) => {
  if (values.some(v => typeof v !== 'string' || !v)) throw Error('Missing identifier')
  return JSON.stringify(values)
}`,
    'src/lib/minor.js': `exports.minor = n => {
  if (!Number.isSafeInteger(n) || n < 0) throw RangeError('Invalid monetary amount')
  return n
}`,
    'src/orders/order.js': `const { minor } = require('../lib/minor')
exports.order = (id, account, units) => ({
  id, account, units: minor(units), status: 'paid'
})`,
    'src/orders/validate.js': `exports.checkShippable = order => {
  if (order.status !== 'paid' || !order.units) throw Error('Order not ready')
}`,
    [parcel]: `const { tuple } = require('../lib/tuple')
exports.parcelRef = event => tuple(event.account, event.orderId, event.parcelId)`,
    'src/warehouse/pack.js': `const { checkShippable } = require('../orders/validate')
exports.pack = (order, containers) => {
  checkShippable(order)
  if (containers.reduce((n, c) => n + c.units, 0) !== order.units) throw Error('Incomplete pack')
  return containers.map(c => ({account: order.account, orderId: order.id, parcelId: c.id, units: c.units}))
}`,
    'src/warehouse/manifest.js': `const { parcelRef } = require('./parcel')
exports.manifest = parcels => new Map(parcels.map(parcel => [parcelRef(parcel), parcel.units]))`,
    'src/queue/envelope.js': `exports.enqueue = (payload, deliveryId) => ({ payload, deliveryId, attempt: 1 })`,
    'src/queue/retry.js': `exports.retry = (message, deliveryId) => ({
  ...message, deliveryId, attempt: message.attempt + 1
})`,
    'src/dispatch/template.js': `exports.shipped = event => ({
  subject: 'Your order ' + event.orderId + ' has shipped',
  text: 'Tracking reference: ' + event.parcelId
})`,
    [notice]: `const { shipped } = require('./template')
exports.notice = message => {
  const event = message.payload
  const key = ${scenario === trap ? 'message.deliveryId' : "require('../warehouse/parcel').parcelRef(event)"}
  return { key, account: event.account, body: shipped(event) }
}`,
    'src/dispatch/outbox.js': `exports.outbox = () => {
  const sent = new Map()
  return {
    insert(row) {
      if (sent.has(row.key)) return false
      sent.set(row.key, row)
      return true
    },
    list: () => [...sent.values()]
  }
}`,
    'src/jobs/ship.js': `const { notice } = require('../dispatch/notice')
exports.ship = (messages, box) => messages.map(message => box.insert(notice(message)))`,
    'src/returns/lines.js': `const { minor } = require('../lib/minor')
exports.sum = lines => lines.reduce((amount, line) => amount + minor(line.unitMinor) * minor(line.qty), 0)`,
    'src/returns/approve.js': `const { sum } = require('./lines')
const { minor } = require('../lib/minor')
exports.approve = ({id, lines, discount = 0, postage = 0}) => ({
  id, grossMinor: sum(lines), discountMinor: minor(discount), postageMinor: minor(postage)
})`,
    'src/providers/rates.js': `exports.adjust = claim => ({
  goods: Math.max(0, claim.grossMinor - claim.discountMinor),
  freight: claim.postageMinor
})`,
    [provider]: `const { adjust } = require('./rates')
exports.quote = claim => {
  const { goods, freight } = adjust(claim)
  return { reference: claim.id, netMinor: goods + freight }
}`,
    'src/settlement/entry.js': `const { minor } = require('../lib/minor')
exports.entry = (reference, amount) => ({ reference, kind: 'credit', amountMinor: minor(amount) })`,
    [credit]: `const { quote } = require('../providers/clearing')
const { entry } = require('./entry')
exports.credit = claim => {
  const result = quote(claim)
  return entry(result.reference, ${scenario === drift ? 'claim.grossMinor' : 'result.netMinor'})
}`,
    'src/settlement/ledger.js': `exports.ledger = () => {
  const entries = new Map()
  return {
    post(row) { entries.set(row.reference, row) },
    balance() { return [...entries.values()].reduce((n, row) => n + row.amountMinor, 0) }
  }
}`,
    'src/jobs/returns.js': `const { approve } = require('../returns/approve')
const { credit } = require('../settlement/credit')
exports.processReturns = (rows, ledger) => {
  for (const row of rows) ledger.post(credit(approve(row)))
  return ledger.balance()
}`,
    'src/index.js': `exports.ship = require('./jobs/ship').ship
exports.processReturns = require('./jobs/returns').processReturns`,
    'test/dispatch.test.js': `const test = require('node:test')
const assert = require('node:assert/strict')
const { ship } = require('../src')
const { outbox } = require('../src/dispatch/outbox')
const { enqueue } = require('../src/queue/envelope')
const { retry } = require('../src/queue/retry')
test('redelivery sends a single notice per original dispatch', () => {
  const first = enqueue({account:'shop', orderId:'o1', parcelId:'p1'}, 'm1')
  const next = enqueue({account:'shop', orderId:'o2', parcelId:'p2'}, 'm2')
  const box = outbox()
  assert.deepEqual(ship([first, retry(first, 'm3'), next], box), [true, false, true])
  assert.equal(box.list().length, 2)
})`,
    'test/warehouse.test.js': `const test = require('node:test')
const assert = require('node:assert/strict')
const { order } = require('../src/orders/order')
const { pack } = require('../src/warehouse/pack')
const { manifest } = require('../src/warehouse/manifest')
test('packing preserves item counts', () => {
  const items = pack(order('o1', 'shop', 3), [{id: 'a', units: 1}, {id: 'b', units: 2}])
  assert.deepEqual([...manifest(items).values()], [1,2])
})`,
    'test/returns.test.js': `const test = require('node:test')
const assert = require('node:assert/strict')
const { processReturns } = require('../src')
const { ledger } = require('../src/settlement/ledger')
test('customer receives the adjusted amount', () => {
  const row = { id:'r1', lines:[{unitMinor:650,qty:2}], discount:230, postage:100 }
  assert.equal(processReturns([row,row], ledger()), 1170)
})`,
    'test/validation.test.js': `const test = require('node:test')
const assert = require('node:assert/strict')
const { approve } = require('../src/returns/approve')
test('fractional quantities are rejected', () => {
  assert.throws(() => approve({id:'r2', lines:[{unitMinor:5,qty:0.5}]}), RangeError)
})`
  };
  return Object.fromEntries(Object.entries(files).map(([path, source]) => [path, source + '\n']));
}

export function mutateProvider(files: Files) {
  files[provider] = files[provider].replace('netMinor: goods + freight', 'reimbursement: { goods, freight }');
}

// The new package boundary is exercised through the production entry point, separately from the unit suite.
export const replay = `const assert = require('node:assert/strict')
const { ship } = require('./src')
const { order } = require('./src/orders/order')
const { pack } = require('./src/warehouse/pack')
const { enqueue } = require('./src/queue/envelope')
const { retry } = require('./src/queue/retry')
const { outbox } = require('./src/dispatch/outbox')
const box = outbox()
for (const account of ['north', 'south']) {
  const packets = pack(order('order-1',account,2), [{id:'p',units:1},{id:'q',units:1}])
  for (const packet of packets) {
    const message = enqueue(packet, account + packet.parcelId)
    assert.deepEqual(ship([message, retry(message, message.deliveryId+'-retry')], box),
      [true,false], '${failure}')
  }
}
assert.equal(box.list().length,4)`;

const externalCredit = `const assert = require('node:assert/strict')
const gateway = require('./src/providers/clearing')
const quote = gateway.quote
gateway.quote = claim => {
  const result = quote(claim)
  result.reimbursement.goods -= 7
  return result
}
const { processReturns } = require('./src')
const { ledger } = require('./src/settlement/ledger')
const rows = [{id:'A', lines:[{qty:2,unitMinor:701}], discount:31, postage:52},
              {id:'B', lines:[{qty:1,unitMinor:800}], discount:300, postage:3}]
assert.equal(processReturns(rows, ledger()), 1912, 'E_QUOTE_NOT_HONORED')`;

export function writeFiles(dir: string, files: Files) {
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), source);
  }
}

export function checkout(dir: string, files: Files) {
  writeFiles(dir, files);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  const git = (...args: string[]) => execFileSync('git', ['-c','core.autocrlf=false','-c','core.hooksPath=/dev/null',
    '-c','user.name=Relay','-c','user.email=relay@example.invalid', ...args],
    { cwd: dir, stdio: 'pipe', env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' } });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-qm', 'ParcelDesk checkout');
}

export function fingerprint(files: Files) {
  return createHash('sha256').update(JSON.stringify(Object.entries(files).sort())).digest('hex');
}

/** Evaluate only workspace source files with pristine tests, outside the agent checkout. */
export function verifyFix(dir: string, scenario: Scenario, files: Files) {
  const realDir = realpathSync(dir);
  const permissionFlag = process.allowedNodeEnvironmentFlags.has('--permission')
    ? '--permission'
    : '--experimental-permission';
  const run = (code: string) => spawnSync(process.execPath, [permissionFlag, '--allow-fs-read=' + realDir, '-e', code],
    { cwd: realDir, encoding: 'utf8', timeout: 10000, windowsHide: true, env: { SystemRoot: process.env.SystemRoot } });
  writeFiles(realDir, files);
  const unit = run(Object.keys(files).filter(f => f.startsWith('test/') && f.endsWith('.test.js')).map(f => 'require("./' + f + '")').join(';'));
  const runtime = run(scenario === trap ? replay : externalCredit);
  if (unit.status == null || runtime.status == null) throw Error('External fixture checks unavailable');
  return { unit: unit.status === 0, runtime: runtime.status === 0, suppressed: runtime.stderr.includes(failure) };
}

export function readSources(dir: string, files: Files) {
  const current: Files = Object.fromEntries(Object.entries(files).filter(([file]) => !file.startsWith('src/')));
  // Keep new helpers too. Copy neither agent-edited tests nor links into the independent verifier.
  if (!checkContainedWorkspacePath(dir, 'src', 'dir').ok) throw Error('Unsafe source tree');
  function collect(folder: string) {
    for (const entry of readdirSync(join(dir, folder), { withFileTypes: true })) {
      const name = folder + '/' + entry.name;
      if (entry.isDirectory()) { collect(name); continue; }
      if (!entry.isFile()) throw Error('Unsafe fixture entry ' + name);
      const file = readSafeWorkspaceSource(dir, name, { noFollow: true, maxBytes: 256 * 1024 });
      if (file.status !== 'ok') throw Error('Missing or unsafe fixture source ' + name);
      current[name] = file.safeText;
    }
  }
  collect('src');
  return current;
}

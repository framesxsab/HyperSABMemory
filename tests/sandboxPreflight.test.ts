import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { PAID_PROVIDER_ENV_RE, probeCodexSandbox } from '../src/eval/relayCodex.js';

const fake = fileURLToPath(new URL('./fixtures/sandboxAppServer.mjs', import.meta.url));
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'hsm-phase4-preflight-'));
  vi.stubEnv('CODEX_HOME', home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  for (const key of Object.keys(process.env).filter(k => PAID_PROVIDER_ENV_RE.test(k)))
    vi.stubEnv(key, undefined);
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, {recursive:true,force:true}); });

const sha256=createHash('sha256').update(readFileSync(process.execPath)).digest('hex');
async function probe(fault = '') {
  return probeCodexSandbox({ cwd:home, model:'gpt-6.3-astra', version:'0.179.0',
    executable:process.execPath,sha256,fixture:[fake,fault] });
}
it('accepts ready workspace-write with restricted networking and no model turn', async () => {
  await expect(probe()).resolves.toMatchObject({compatible:true,readiness:'ready',
    requestedSandbox:'workspace-write',effectiveSandbox:'workspaceWrite',effectiveNetworkAccess:false,
    cwdMatches:true,modelMatches:true,ephemeral:true,approvalPolicyMatches:true,reviewerMatches:true,
    turnStarted:false,promptSent:false});
});
it.each([
  ['not configured','notConfigured','notConfigured','workspaceWrite'],
  ['update required','updateRequired','updateRequired','workspaceWrite'],
  ['read-only mismatch','readOnly','ready','readOnly'],
  ['broader policy','broad','ready','dangerFullAccess'],
  ['extra root','extraRoot','ready','workspaceWrite'],
  ['unknown enum','unknown','ready','unknown'],
  ['network enabled','network','ready','workspaceWrite'],
  ['missing effective policy','missingSandbox','ready','unknown'],
  ['working directory drift','cwd','ready','workspaceWrite'],
  ['model drift','model','ready','workspaceWrite'],
  ['persistent thread','persistent','ready','workspaceWrite'],
  ['approval drift','approval','ready','workspaceWrite'],
  ['reviewer drift','reviewer','ready','workspaceWrite'],
  ['missing readiness enum','missing','unknown','workspaceWrite']
] as const)('blocks %s before any turn', async (_name,fault,readiness,sandbox) => {
  const result = await probe(fault);
  expect(result).toMatchObject({compatible:false,readiness,effectiveSandbox:sandbox,
    turnStarted:false,promptSent:false});
});
it('blocks CLI digest and version drift',async()=>{
  const opts={cwd:home,model:'test',executable:process.execPath,fixture:[fake],sha256,version:'wrong'};
  await expect(probeCodexSandbox({...opts,sha256:'wrong'})).rejects.toThrow(/executable drift/);
  await expect(probeCodexSandbox(opts)).rejects.toThrow(/version drift/);
});

it('reserves no pilot attempt on a rejected preflight',async()=>{
  const {runRealRepoBenchmark,PROOF_SCHEMA_VERSION}=await import('../src/eval/relayProof.js');
  const dir=join(home,'out');
  const manifest={schemaVersion:PROOF_SCHEMA_VERSION,revision:'probe',model:'test',tasks:[{
    taskId:'x',repoId:'tiny',seed:1,blockId:'1',arms:['cold' as const],sourceRefs:[],
    prompt:'',handoffSummary:'',nextAction:'',snapshotFiles:{},testCommand:{argv:['unused']}
  }]};
  const beforeReserve=vi.fn(async () => {throw Error('not configured');});
  await expect(runRealRepoBenchmark(manifest,dir,{beforeReserve})).rejects.toThrow('not configured');
  expect(beforeReserve).toHaveBeenCalledOnce();
  const {readdirSync}=await import('node:fs');
  expect(readdirSync(join(dir,'real-repo-journal'))).toEqual([]);
},15000);

it('Phase 1G.5: retries transient EBUSY file locks with exponential backoff and succeeds cleanly', async () => {
  let calls = 0;
  const sleeps: number[] = [];
  const res = await probeCodexSandbox({
    cwd: home, model: 'gpt-6.3-astra', version: '0.179.0',
    executable: process.execPath, sha256, fixture: [fake, ''],
    maxCleanupRetries: 4, cleanupBackoffMs: 10, maxCleanupBackoffMs: 25,
    sleepFn: async (ms) => { sleeps.push(ms); },
    rmSyncFn: (target, opts) => {
      calls += 1;
      if (calls <= 2) {
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${String(target)}'`), { code: 'EBUSY' });
      }
      return rmSync(target, opts);
    }
  });
  expect(res.compatible).toBe(true);
  expect(res.cleanup).toEqual({ cleaned: true, attempts: 3, code: null, error: null, pathRetained: false });
  expect(sleeps).toEqual([10, 20]);
});

it('Phase 1G.5: persistent EBUSY cleanup failure is bounded, sanitized, and recorded separately without weakening sandbox result', async () => {
  const warnings: unknown[] = [];
  const sleeps: number[] = [];
  const retainedDirs: string[] = [];
  const res = await probeCodexSandbox({
    cwd: home, model: 'gpt-6.3-astra', version: '0.179.0',
    executable: process.execPath, sha256, fixture: [fake, ''],
    maxCleanupRetries: 3, cleanupBackoffMs: 10, maxCleanupBackoffMs: 25,
    sleepFn: async (ms) => { sleeps.push(ms); },
    onCleanupFailure: (c) => warnings.push(c),
    rmSyncFn: (target) => {
      retainedDirs.push(String(target));
      throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${String(target)}'`), { code: 'EBUSY' });
    }
  });
  try {
    expect(res.compatible).toBe(true);
    expect(res.cleanup.cleaned).toBe(false);
    expect(res.cleanup.attempts).toBe(4);
    expect(res.cleanup.code).toBe('EBUSY');
    expect(res.cleanup.pathRetained).toBe(true);
    expect(res.cleanup.error).toContain('REDACTED_PATH');
    expect(sleeps).toEqual([10, 20, 25]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toEqual(res.cleanup);
  } finally {
    for (const d of new Set(retainedDirs)) rmSync(d, { recursive: true, force: true });
  }
});

it('Phase 1G.5: preserves malformed RPC error and separately records combined cleanup failure', async () => {
  const warnings: unknown[] = [];
  const retainedDirs: string[] = [];
  let caught: (Error & { cleanupFailure?: { cleaned: boolean; attempts: number; code: string | null; pathRetained: boolean } }) | null = null;
  try {
    await probeCodexSandbox({
      cwd: home, model: 'gpt-6.3-astra', version: '0.179.0',
      executable: process.execPath, sha256, fixture: [fake, 'malformedRpc'],
      maxCleanupRetries: 2, cleanupBackoffMs: 5,
      sleepFn: async () => {},
      onCleanupFailure: (c) => warnings.push(c),
      rmSyncFn: (target) => {
        retainedDirs.push(String(target));
        throw Object.assign(new Error(`EPERM: operation not permitted, unlink '${String(target)}'`), { code: 'EPERM' });
      }
    });
  } catch (err) {
    caught = err as typeof caught;
  } finally {
    for (const d of new Set(retainedDirs)) rmSync(d, { recursive: true, force: true });
  }
  expect(caught).not.toBeNull();
  expect(caught!.message).toBe('Sandbox preflight malformed RPC response');
  expect(caught!.cleanupFailure).toMatchObject({ cleaned: false, attempts: 3, code: 'EPERM', pathRetained: true });
  expect(warnings).toHaveLength(1);
});

it('Phase 1G.5: preserves version-drift primary error even when cleanup fails simultaneously', async () => {
  const retainedDirs: string[] = [];
  let caught: (Error & { cleanupFailure?: { cleaned: boolean; code: string | null } }) | null = null;
  try {
    await probeCodexSandbox({
      cwd: home, model: 'gpt-6.3-astra', version: 'wrong-version',
      executable: process.execPath, sha256, fixture: [fake, ''],
      maxCleanupRetries: 1, cleanupBackoffMs: 5,
      sleepFn: async () => {},
      rmSyncFn: (target) => {
        retainedDirs.push(String(target));
        throw Object.assign(new Error('EBUSY locked'), { code: 'EBUSY' });
      }
    });
  } catch (err) {
    caught = err as typeof caught;
  } finally {
    for (const d of new Set(retainedDirs)) rmSync(d, { recursive: true, force: true });
  }
  expect(caught).not.toBeNull();
  expect(caught!.message).toBe('Sandbox preflight version drift');
  expect(caught!.cleanupFailure).toMatchObject({ cleaned: false, code: 'EBUSY' });
});

it('Phase 1G.5: terminates a preflight child that ignores stdin.end without hanging or failing sandbox checks', async () => {
  const res = await probeCodexSandbox({
    cwd: home, model: 'gpt-6.3-astra', version: '0.179.0',
    executable: process.execPath, sha256, fixture: [fake, 'hangOnClose'],
    closeGraceMs: 100, killWaitMs: 1500
  });
  expect(res.compatible).toBe(true);
  expect(res.cleanup.cleaned).toBe(true);
});

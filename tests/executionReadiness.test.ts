import {it,expect,vi} from 'vitest';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {probeCodexSandbox,runCodex,PAID_PROVIDER_ENV_RE} from '../src/eval/relayCodex.js';

const mock=vi.hoisted(()=>({fault:'',logins:0}));
vi.mock('node:child_process',async original=>{
  const actual=await original<typeof import('node:child_process')>();
  return {...actual,
    spawnSync:()=>{mock.logins++;return {status:0,stdout:'Logged in using ChatGPT'};},
    spawn:(exe:string,args:string[],opts:import('node:child_process').SpawnOptions)=>{
      if(args[0]==='app-server'){
        if(process.platform==='win32') expect(readFileSync(join(opts.env!.CODEX_HOME!,'config.toml'),'utf8')).toBe('[windows]\nsandbox = "mxc"\n');
        args=[fixture,mock.fault];
      }
      return actual.spawn(exe,args,opts);
    }
  };
});
const fixture=fileURLToPath(new URL('./fixtures/sandboxAppServer.mjs', import.meta.url));
const sha256=createHash('sha256').update(readFileSync(process.execPath)).digest('hex');
it.each(['ready','missing','notConfigured','updateRequired','broad','network','extraRoot','model','approval',
  'reviewer','cwd','persistent','missingSandbox','version','digest','auth'])('checks execution home after ready probe (%s)',async fault=>{
  const cwd=mkdtempSync(join(tmpdir(),'phase4-test-'));
  try{
    vi.stubEnv('CODEX_HOME',cwd);
    for(const key of Object.keys(process.env).filter(k=>PAID_PROVIDER_ENV_RE.test(k)))vi.stubEnv(key,undefined);
    if(fault!=='auth')writeFileSync(join(cwd,'auth.json'),JSON.stringify({auth_mode:'chatgpt'}));
    const request={cwd,model:'fixture',version:'0.179.0',sha256,executable:process.execPath};
    expect((await probeCodexSandbox({...request,fixture:[fixture]})).compatible).toBe(true);
    mock.fault=fault;
    mock.logins=0;
    const methods:string[]=[];
    const result=runCodex({cwd,model:request.model,files:[],context:'',prompt:'',requireSubscriptionAuth:true,
      transport:{executable:process.execPath},expectedCli:{sha256:fault==='digest'?'wrong':sha256,
        version:fault==='version'?'wrong':request.version},
      beforeSend:({method})=>{
        if(method==='turn/start'||method==='thread/inject_items')throw Error('synthetic stop before delivery');
        methods.push(method);
      }});
    await expect(result).rejects.toThrow(fault==='ready'?/synthetic stop/:fault==='auth'?/authentication/:/configuration drift/);
    expect(mock.logins).toBe(['digest','auth'].includes(fault)?0:1);
    if(['missing','notConfigured','updateRequired'].includes(fault))
      expect(methods).toEqual(['initialize','initialized','windowsSandbox/readiness']);
    if(fault==='ready')expect(methods).toEqual(['initialize','initialized','windowsSandbox/readiness','thread/start']);
  }finally{vi.unstubAllEnvs();rmSync(cwd,{recursive:true,force:true});}
},15000);

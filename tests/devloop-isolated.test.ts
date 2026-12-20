import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { setupMiniWorkspace } from './devloop-fixture.ts';
import { createDevLoopHost, createDevLoopOrchestrator, fileSha256, createScriptedDevWorker, createScriptedReviewWorker, approve, writeFiles } from '../src/devloop/index.ts';
import { createTaskWorkspace } from '../src/devloop/workspace.ts';
import { createProposalWorkers } from '../src/devloop/proposal-workers.ts';

const f = 'src/feature/index.ts';
function fixture() {
  const w = setupMiniWorkspace();
  const notices: string[] = [];
  const open = () => {
    const orch = createDevLoopOrchestrator({projectDir:w.projectDir, stateDir:w.stateDir, sharedDir:w.sharedDir,
      defaultGateDir:w.gateDir,defaultOutputParentDir:w.outDir});
    const host = createDevLoopHost({orchestrator:orch,devWorker:createScriptedDevWorker([writeFiles({[f]:'export const value = 2;\n'})]),
      reviewWorker:createScriptedReviewWorker([approve()]),onNotice:kind=>notices.push(kind)});
    return {host,close(){host.close();orch.close();}};
  };
  return {w,notices,open};
}

test('stop while a real separate gate is blocked: commit first, no later review', async () => {
  const {w,notices,open}=fixture();
  const marker=join(w.root,'started');
  const check=join(w.gateDir,'check.mjs');
  writeFileSync(check, "import {writeFileSync} from 'node:fs'; writeFileSync("+JSON.stringify(marker)+", String(process.pid)); await new Promise(r=>setTimeout(r,6000));");
  writeFileSync(join(w.gateDir,'scripts.sha256'),fileSha256(check)+' check.mjs\n');
  const a=open();
  try {
    const id=a.host.createTask({goal:'gate stop'}).job.jobId;
    await a.host.step(id);
    const pending=a.host.step(id);
    const limit=Date.now()+15000;
    while (!existsSync(marker) && Date.now()<limit) await wait(30);
    assert.ok(existsSync(marker));
    const start=Date.now();
    const stopped=a.host.stop(id);
    assert.equal(stopped.abortedInflight,true);
    assert.equal(stopped.job?.status,'STOPPED');
    assert.ok(Date.now()-start<2500);
    await pending;
    assert.equal(a.host.status(id)?.job.status,'STOPPED');
    assert.equal(a.host.status(id)?.counts.review,0);
    assert.deepEqual(notices,['accepted','stopped']);
    const pid=Number(readFileSync(marker,'utf8'));
    if (process.platform==='win32') {
      for(let i=0;i<50;i++) {try {process.kill(pid,0);} catch {break;} await wait(40);}
      assert.throws(()=>process.kill(pid,0));
    }
  } finally {a.close();w.cleanup();}
});

test('two hosts share notice claims and a terminal job survives a later stop',async()=>{
  const {w,notices,open}=fixture();
  const a=open(), b=open();
  try {
    const id=a.host.createTask({goal:'dedup'}).job.jobId;
    await a.host.runUntilSettled(id);
    await b.host.step(id);
    assert.equal(b.host.stop(id).job?.status,'READY_FOR_OWNER');
    assert.deepEqual(notices,['accepted','completed']);
  } finally {a.close();b.close();w.cleanup();}
});

test('candidate rejects aliases, stale hashes, hidden files and stale exports',()=>{
  const w=setupMiniWorkspace();
  try {
    writeFileSync(join(w.projectDir,'.env'),'dummy');
    assert.throws(()=>createTaskWorkspace(w.projectDir,['../other.ts'],w.root));
    const ws=createTaskWorkspace(w.projectDir,[f],w.root);
    assert.equal(existsSync(join(ws.projectDir,'.env')),false);
    const orig=ws.material()[0]!;
    const signal=new AbortController().signal;
    for(const path of ['../other.ts','src/feature/INDEX.ts','src/feature/index.ts:other','tests/mini.test.ts']){
      assert.throws(()=>ws.apply([{path,before:orig.before,content:'x'}],['src/'],[],1,signal));
    }
    assert.throws(()=>ws.apply([{path:f,before:'wrong',content:'x'}],[f],[],1,signal));
    assert.throws(()=>ws.apply([{path:f,before:orig.before,content:'x'}],[f],[f],1,signal));
    const e={path:f,before:orig.before,content:'x'};
    assert.throws(()=>ws.apply([e,e],[f],[],1,signal));
    ws.apply([e],[f],[],1,signal);
    assert.equal(readFileSync(join(w.projectDir,f),'utf8'),orig.content);
    writeFileSync(join(w.projectDir,f),'drift');
    assert.throws(()=>ws.exportChanges(ws.version()),/stale_export/);
  } finally { w.cleanup(); }
});

test('late proposals after abort never apply; worker sees no host directories',async()=>{
  const w=setupMiniWorkspace();
  try{
    const ws=createTaskWorkspace(w.projectDir,[f],w.root);
    const ctrl=new AbortController();
    const {devWorker}=createProposalWorkers(ws,async raw=>{
      assert.equal(raw.includes('dev-candidate-'),false);
      const {dispatchId,version,files}=JSON.parse(raw);
      ctrl.abort();
      return JSON.stringify({dispatchId,version,payload:{summary:'late',edits:[{...files[0],content:'late'}]}});
    },async()=>'{}');
    const before=ws.version();
    await assert.rejects(devWorker.develop({jobId:'job',dispatchId:'d',round:1,goal:'test',projectDir:ws.projectDir,
      allowedPaths:[f],forbiddenPaths:[],previousBlockers:[],previousGate:null,signal:ctrl.signal}),{name:'AbortError'});
    assert.equal(ws.version(),before);
    assert.equal(ws.material()[0]!.content,readFileSync(join(w.projectDir,f),'utf8'));
  }finally{w.cleanup();}
});
import { createDevCommands } from '../src/devloop/commands.ts';
import { createIsolatedCliWorkers } from '../src/devloop/cli-workers.ts';

test('two authenticated entries use a single reservation; only the owner can inspect and stop',()=>{
  const w=setupMiniWorkspace();
  const policy={group:'demo',alias:'allowed',owner:'owner'};
  const event={group:'demo',sender:'owner',bot:false,self:false,quoted:false,targetKind:'group' as const,messageId:'1',plainText:'/研发 allowed test'};
  let starts=0,stops=0,status='DEV_WORKING',task='';
  const backend={start:(id:string)=>{starts++;task=id;},status:()=>({status,round:1,used:1}),stop:()=>{status='STOPPED';stops++;}};
  const path=join(w.root,'requests.sqlite');
  const a=createDevCommands(path,policy,backend),b=createDevCommands(path,policy,backend);
  try {
    for(const bad of [{quoted:true},{self:true},{bot:true},{sender:'guest'},{group:'elsewhere'},{targetKind:'private' as const},
      {plainText:'/研发 unknown test'},{plainText:'/研发 allowed C:/temp/x'},{plainText:'/研发 allowed [[file:secrets]]'}]){
      assert.equal(a.handle({...event,...bad}),null);
    }
    assert.equal(starts,0);
    assert.equal(a.handle(event)?.targetKind,'group');
    assert.equal(b.handle(event),null);
    assert.match(b.handle({...event,messageId:'2'})!.text,/已有任务/);
    assert.match(a.handle({...event,messageId:'3',plainText:'/研发状态 '+task})!.text,/DEV_WORKING/);
    assert.equal(starts,1);
    const stop={...event,messageId:'4',plainText:'/研发停'};
    assert.match(b.handle(stop)!.text,/STOPPED/);
    assert.equal(a.handle(stop),null);
    assert.equal(stops,1);
    assert.equal(b.handle({...event,messageId:'5'})?.targetId,'demo');
    assert.equal(starts,2);
  }finally{a.close();b.close();w.cleanup();}
});

test('unverified CLI broker never runs; simulated broker receives fixed independent roles',async()=>{
  const w=setupMiniWorkspace();
  const ws=createTaskWorkspace(w.projectDir,[f],w.root);
  const roles:string[]=[];
  let verified=false;
  let balance=50;
  assert.throws(()=>createIsolatedCliWorkers(ws),/broker_required/);
  const pair=createIsolatedCliWorkers(ws,{
    quota:async()=>({observedAt:Date.now(),windowsRemaining:[balance,50],maxChargePercent:2}),
    verify:async()=>({freshProfiles:true,hostReadDenied:true,hostWriteDenied:verified,controlDbDenied:true,gateIsolated:true,canTerminate:true}),
    execute:async spec=>{
      roles.push(spec.role);
      assert.equal(spec.args.includes('--resume'),false);
      assert.equal(spec.prompt.includes('dev-candidate-'),false);
      if(spec.role==='agy'){
        assert.ok(spec.args.includes('plan') && spec.args.includes('--no-server'));
        return JSON.stringify({summary:'propose',edits:[{path:f,before:ws.material()[0]!.before,content:'export const value = 2;\n'}]});
      }
      assert.ok(spec.args.includes('read-only') && spec.args.includes('--ephemeral'));
      return JSON.stringify({verdict:'approve',notes:'fixture only',blockers:[]});
    },
  });
  const orch=createDevLoopOrchestrator({projectDir:ws.projectDir,stateDir:w.stateDir,sharedDir:w.sharedDir,
    defaultGateDir:w.gateDir,defaultOutputParentDir:w.outDir});
  let attempts=0;
  const host=createDevLoopHost({orchestrator:orch,...pair,onNotice:k=>{if(k==='completed' && ++attempts===1) throw Error('offline');}});
  try {
    const id=host.createTask({goal:'broker',allowedPaths:[f]}).job.jobId;
    await assert.rejects(pair.devWorker.develop({jobId:id,dispatchId:'check',round:1,goal:'test',projectDir:ws.projectDir,
      allowedPaths:[f],forbiddenPaths:[],previousBlockers:[],previousGate:null,signal:new AbortController().signal}),/isolation_unverified/);
    assert.deepEqual(roles,[]);
    verified=true;
    for (balance of [5,7,NaN]) {
      await assert.rejects(pair.devWorker.develop({jobId:id,dispatchId:'reserve',round:1,goal:'test',projectDir:ws.projectDir,
        allowedPaths:[f],forbiddenPaths:[],previousBlockers:[],previousGate:null,signal:new AbortController().signal}),/quota_reserve/);
    }
    assert.deepEqual(roles,[]);
    balance=50;
    await host.runUntilSettled(id);
    assert.equal(host.status(id)?.job.status,'READY_FOR_OWNER');
    assert.deepEqual(roles,['agy','codex']);
    assert.equal(attempts,2);
  }finally{host.close();orch.close();w.cleanup();}
});

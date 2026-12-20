import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createDevCommands, type CommandBackend } from './commands.ts';
import { DevLoopStore } from './store.ts';
import { DevDispatchStore } from './dispatch-store.ts';
import { createDevLoopHost, type DevLoopHost } from './host.ts';
import { createOfflineRun } from './offline.ts';
import { createDevLoopOrchestrator } from './orchestrator.ts';
import { sha256Hex } from './snapshot.ts';

const finished = new Set(['READY_FOR_OWNER','ESCALATED_TO_OWNER','STOPPED']);
type Send = (text:string)=>Promise<void>;
type Run = ReturnType<typeof createOfflineRun>;
const label = '【离线演练】';
const statusName = {READY_FOR_OWNER:'已验证，待签收',ESCALATED_TO_OWNER:'需人工核对',STOPPED:'已停止'};

// Owner-only control plane. The room shares a ledger across processes, never a model session.
// No user-supplied executable, profile, path, environment, prompt or transport is accepted.
export function openOfflineRoom(baseDir:string, group:string, owner:string) {
  const root = join(baseDir,'state','devloop-offline',sha256Hex(JSON.stringify([group,owner])).slice(0,24));
  mkdirSync(root,{recursive:true});
  const lock = new DatabaseSync(join(root,'entry.sqlite'));
  lock.exec('PRAGMA busy_timeout=5000');
  const running = new Map<string,DevLoopHost>();
  let disposed=false;
  let onFinish: Send | undefined;
  function folder(id:string) {
    if(!/^dev-[a-f0-9]{24}$/.test(id)) throw Error('bad_job');
    return join(root,id);
  }

  // Query and stop never instantiate a worker. Either bridge can stop the other bridge's job.
  function inspect(id:string, stop=false) {
    const dir=folder(id);
    const dbPath=join(dir,'control','devloop.sqlite');
    const abandoned=join(dir,'cancelled');
    if(stop && !existsSync(abandoned)) {
      mkdirSync(dir,{recursive:true});
      writeFileSync(abandoned,'stop\n',{flag:'wx'});
    }
    const missing = () => existsSync(abandoned) ? {status:'STOPPED',round:0,used:0} : null;
    if (!existsSync(dbPath)) return missing();
    const store=new DevLoopStore(dbPath,true);
    const dispatch=new DevDispatchStore(dbPath);
    try {
      let job=store.getJob(id);
      if(!job) return missing();
      if(stop && !finished.has(job.status)) {
        if(running.has(id)) running.get(id)!.stop(id);
        else {
          store.stopJob(id);
          dispatch.cancelJobDispatches(id,'owner_stopped');
          createDevLoopOrchestrator({store,projectDir:job.projectDir,sharedDir:join(dir,'evidence')}).syncStatusMarkdown(id);
        }
        job=store.getJob(id)!;
      }
      const counts=dispatch.countsForJob(id);
      let status=job.status;
      if (status==='READY_FOR_OWNER' && !existsSync(join(dir,'exported.json'))) status='ESCALATED_TO_OWNER';
      return {status,round:job.currentRound,used:counts.total};
    } finally {dispatch.close();store.close();}
  }

  async function drive(id:string,run:Run,host:DevLoopHost,send:Send) {
    const {orch,ws}=run;
    const dir=folder(id);
    const cancel=()=>{if(disposed || existsSync(join(dir,'cancelled'))) host.stop(id);};
    const tick=setInterval(()=>{
      try {
        if (disposed || existsSync(join(dir,'cancelled'))) {
          cancel();
          clearInterval(tick);
        }
      } catch { clearInterval(tick); }
    },200);
    try {
      cancel();
      const trace=await host.runUntilSettled(id);
      const st=host.status(id)!;
      if (!finished.has(st.job.status)) throw Error('unexpected_pause');
      const report={
        mode:'offline',jobId:id,status:st.job.status,counts:st.counts,trace,
        rounds:st.rounds.map(r=>({round:r.round,version:r.version,gate:r.gateResult?.status,verdict:r.verdict?.verdict})),
      };
      writeFileSync(join(dir,'report.json'),JSON.stringify(report,null,2)+'\n',{flag:'wx'});
      if(st.job.status==='READY_FOR_OWNER') {
        const exported=ws.exportChanges(st.job.lastVersion!);
        writeFileSync(join(dir,'exported.json'),JSON.stringify(exported,null,2)+'\n',{flag:'wx'});
      }
    } catch {
      const job=orch.store.getJob(id);
      if(job && !finished.has(job.status)) {
        host.dispatch.escalateIfActive(id,job.currentRound,'worker_failed','offline_controller_failed');
        orch.syncStatusMarkdown(id);
      }
    } finally {
      clearInterval(tick);
      running.delete(id);
      host.close();
      orch.close();
      run.cleanup();
    }
    if(disposed || existsSync(join(dir,'cancelled'))) return;
    const st=inspect(id);
    if(!st || st.status==='STOPPED') return;
    const result=st.status==='READY_FOR_OWNER'?'READY_FOR_OWNER':'ESCALATED_TO_OWNER';
    await send(label+id+' '+result+' '+statusName[result]+'，第'+st.round+'轮，模拟派单 '+st.used+' 次。');
  }

  const backend:CommandBackend={
    start(id,_alias,scenario) {
      if(!onFinish) throw Error('missing_sink');
      const send=onFinish;
      const dir=folder(id);
      mkdirSync(dir);
      const run=createOfflineRun(scenario,dir);
      const host=createDevLoopHost({orchestrator:run.orch,...run.workers});
      try {
        host.createTask({jobId:id,goal:'Offline '+scenario,allowedPaths:['src/feature/index.ts']});
      } catch(err) {host.close();run.orch.close();run.cleanup();throw err;}
      running.set(id,host);
      setImmediate(()=>void drive(id,run,host,send).catch(()=>{
        // Never re-dispatch because a notification failed.
        console.warn('[devloop] offline result pending; query by job ID');
      }));
    },
    status:id=>inspect(id),
    stop:id=>{inspect(id,true);},
  };
  const commands=createDevCommands(join(root,'requests.sqlite'),{group,owner,alias:'演练'},backend);
  function handle(event:Parameters<typeof commands.handle>[0],send:Send) {
    if(disposed || event.group!==group || event.sender!==owner || event.bot || event.quoted || event.self || event.targetKind!=='group') return null;
    const text=event.plainText.trim();
    if(!/^\/研发 +演练 +A0[123]$|^\/研发状态 +dev-[a-f0-9]{24}$|^\/研发停(?: +dev-[a-f0-9]{24})?$/.test(text)) return null;
    // Separate mutex from the durable reservation. A crash loses the mutex, not the reservation.
    lock.exec('BEGIN IMMEDIATE');
    try {
      onFinish=send;
      const reply=commands.handle(event);
      if(!reply || reply.targetKind!=='group' || reply.targetId!==group) return null;
      return label+reply.text;
    } finally {
      onFinish=undefined;
      lock.exec('ROLLBACK');
    }
  }
  return {
    handle,
    close() {
      if(disposed)return;
      disposed=true;
      for(const [id,host] of running) host.stop(id,'offline_room_closed');
      commands.close();
      lock.close();
    },
  };
}

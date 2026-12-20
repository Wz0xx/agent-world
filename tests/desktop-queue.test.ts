import {it,describe} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join,toNamespacedPath} from 'node:path';
import {tmpdir} from 'node:os';
import {appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {queueTurn, writerBusy, activeWriterError, replyMatcher} from '../src/adapters/desktop-queue.ts';
import {tryHandleCommand} from '../src/core/commands.ts';

const event = (type:string,turn_id:string, last_agent_message?:string) =>
  ({type:'event_msg',payload:{type,turn_id,last_agent_message}});
const input = (text:string) => ({type:'response_item',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}});
const completion = (tag:string) => [event('task_started','target'),input(tag),event('task_complete','target','正确的答复')];
const encode = (rows:unknown[]) => rows.map(x=>JSON.stringify(x)+'\n').join('');

function fixture(t:any, action:(o:any)=>void=()=>{}) {
  const base=mkdtempSync(join(tmpdir(),'qq-bridge-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const sessionId=randomUUID(), controller=new AbortController();
  mkdirSync(join(base,'sessions'));
  const file=join(base,'sessions','rollout-'+sessionId+'.jsonl');
  writeFileSync(file,encode(completion('unrelated')));
  const req={signal:controller.signal,images:[{localPath:join(base,'picture.png')}],prompt:'[QQ私聊 | 时间: 12:34]\ntest',
    state:{sessionId,cwd:base,mode:'danger-full-access',model:'',effort:'',updatedAt:''}};
  const calls:string[]=[];
  const meta={id:sessionId,path:file,cwd:base};
  let params:any;
  const options={
    base,interval:2,busy:()=>true,
    async server<T>(_b:string,_c:string,work:(call:any)=>Promise<T>):Promise<T>{
      return work(async (method:string,p:any)=>{
        calls.push(method);
        if(method==='thread/read') return {thread:meta};
        if(method==='thread/queue/delete') return {deleted:p.queuedSubmissionId==='ticket'};
        params=p;
        action({file,controller,tag:p.input.at(-1).text});
        return {queuedSubmission:{clientUserMessageId:p.clientUserMessageId,id:'ticket'}};
      });
    },
  };
  return {calls,req,options,meta,params:()=>params, run:(ms=800)=>queueTurn('test',req,ms,options)};
}
describe('Codex desktop queue',()=>{
  it('uses lock contention, not mere lock-file existence',t=>{
    const {req,options}=fixture(t);
    mkdirSync(join(options.base,'thread-writer-locks'));
    writeFileSync(join(options.base,'thread-writer-locks',req.state.sessionId+'.lock'),'');
    assert.equal(writerBusy(req.state.sessionId,options.base),false);
    assert.equal(writerBusy(null,options.base),false);
    assert.ok(activeWriterError('thread/resume failed: thread '+req.state.sessionId+' already has an active writer'));
    assert.equal(activeWriterError('network failure'),false);
  });
  it('relays text and images, skips unrelated replies and handles split UTF-8',async t=>{
    const fx=fixture(t,({file,tag})=>{
      const raw=Buffer.from(encode([...completion('other'),...completion(tag)]));
      const at=raw.lastIndexOf('正确')+1;
      appendFileSync(file,raw.subarray(0,at));
      setTimeout(()=>appendFileSync(file,raw.subarray(at)),20);
    });
    const result=await fx.run();
    assert.equal(result.reply,'正确的答复');
    assert.equal(result.sessionId,fx.req.state.sessionId);
    assert.equal(fx.params().input[0].type,'localImage');
    assert.ok(fx.params().input[1].text.includes(fx.params().clientUserMessageId));
    assert.deepEqual(fx.calls,['thread/read','thread/queue/add']);
  });
  it('withdraws only its own pending item on /stop',async t=>{
    const fx=fixture(t,({controller})=>controller.abort());
    await assert.rejects(fx.run(),/撤回/);
    assert.deepEqual(fx.calls,['thread/read','thread/queue/add','thread/queue/delete']);
  });
  it('withdraws an unclaimed message on timeout, never resends',async t=>{
    const fx=fixture(t);
    await assert.rejects(fx.run(10),/撤回/);
    assert.deepEqual(fx.calls,['thread/read','thread/queue/add','thread/queue/delete']);
  });
  it('does not forward a contaminated turn or delete after consumption',async t=>{
    const fx=fixture(t,({file,tag})=>appendFileSync(file,encode([event('task_started','A'),input(tag),input('local private text'),event('task_complete','A','wrong')])));
    await assert.rejects(fx.run(),/未自动重发/);
    assert.deepEqual(fx.calls,['thread/read','thread/queue/add']);
  });
  it('does not double submit after ambiguous add failure',async t=>{
    const fx=fixture(t,()=>{throw Error('response lost')});
    await assert.rejects(fx.run(),/未自动重发/);
    assert.deepEqual(fx.calls,['thread/read','thread/queue/add']);
  });
  it('does not bypass restricted QQ modes or submit to released session',async t=>{
    const fx=fixture(t);fx.options.busy=()=>false;
    await assert.rejects(fx.run(),/释放/);
    fx.req.state.mode='read-only';
    await assert.rejects(fx.run(),/限制模式/);
    assert.deepEqual(fx.calls,['thread/read']);
  });
  it('ignores tools and other turns and reports interruption',()=>{
    const m=replyMatcher('my-tag');
    m.accept(event('task_started','A'));m.accept(input('my-tag'));
    assert.equal(m.accept(event('task_complete','B','wrong')),undefined);
    assert.throws(()=>m.accept(event('turn_aborted','A')),/中断/);
  });
  it('status and stop distinguish queued desktop tasks',()=>{
    const ctx:any={usingQueue:()=>true,adapter:{id:'codex',name:'Codex'},stateStore:{get:()=>({})},
      getQueueSize:()=>0,isRunning:()=>true,abortCurrent:()=>true};
    assert.match(tryHandleCommand('/status',ctx).reply!,/原生队列/);
    assert.match(tryHandleCommand('/stop',ctx).reply!,/停止等待/);
    assert.match(tryHandleCommand('/new',ctx).reply!,/尚未结束/);
  });
});

import {createCodexAdapter} from '../src/adapters/codex.ts';
import {createAgentRunner} from '../src/core/agent-runner.ts';
import {OneBotWsClient} from '../src/core/onebot-ws.ts';
import {getRecentMessages} from '../src/core/memory.ts';
import {setTimeout as sleep} from 'node:timers/promises';

it('unlocked thread retains the normal CLI resume flow',async t=>{
  const fx=fixture(t);
  const id=fx.req.state.sessionId;
  writeFileSync(join(fx.options.base,'exec'), `
    process.stdin.resume();
    process.stdin.on('end',()=>{
      if (!process.argv.includes('resume') || !process.argv.includes('${id}')) process.exit(2);
      console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'cli-ok'}}));
    });
  `);
  const adapter=createCodexAdapter({codexBin:process.execPath,timeoutMs:5000} as any);
  const routes:string[]=[];
  const r=await adapter.runTurn({...fx.req,onRoute:r=>routes.push(r)});
  assert.equal(r.reply,'cli-ok');
  assert.deepEqual(routes,['cli']);
  assert.equal(r.sessionId,id);
});

it('routes an owner message, stores the pair and sends only the correlated reply',async t=>{
  const fx=fixture(t,({file,tag})=>appendFileSync(file,encode(completion(tag))));
  const wsUrl='ws://127.0.0.1:39999';
  const sent:any[]=[];
  t.mock.method(OneBotWsClient.prototype,'sendPrivateMsg',async (target:string,segments:any[])=>{
    sent.push([target,segments[0].data.text]);return {};
  });
  const adapter=createCodexAdapter({} as any);
  adapter.usesQueue=()=>true;
  adapter.runTurn=async req=>queueTurn('test',req,1000,fx.options);
  const runner=createAgentRunner({id:'codex',baseDir:fx.options.base,adapter,wsUrl,allowGroups:false,
    defaults:fx.req.state,appConfig:{ownerQQ:'12345',batchQuietMs:5,batchMaxMs:20,slowWarnMs:0,
    maxIncomingChars:4000,maxOutboundChunkChars:1500,splitPauseMs:0} as any});
  try {
    runner.stateStore.update(fx.req.state);
    const send=(message_id:number,message:string)=>runner._handleIncomingEventForTest({
      post_type:'message',message_type:'private',user_id:12345,message_id,message,
    });
    await send(1,'/status');
    await send(2,'你好');
    await send(2,'你好');
    for(let i=0;i<80&&sent.length<2;i++) await sleep(20);
    assert.match(sent[0][1],/原生队列/);
    assert.deepEqual(sent.slice(1),[['12345','正确的答复']]);
    assert.equal(fx.calls.filter(c=>c==='thread/queue/add').length,1);
    assert.deepEqual(getRecentMessages(fx.options.base,'codex',{limit:10}).map(x=>x.channel),['qq-desktop','qq-desktop']);
  }finally{runner.stop()}
});

it('accepts extended Windows paths for the same session and cwd', async t=>{
  const fx=fixture(t,({file,tag})=>appendFileSync(file,encode(completion(tag))));
  fx.meta.path=toNamespacedPath(fx.meta.path);
  fx.meta.cwd=toNamespacedPath(fx.meta.cwd);
  assert.equal((await fx.run()).reply,'正确的答复');
  assert.deepEqual(fx.calls,['thread/read','thread/queue/add']);
});
it('rejects an extended path outside sessions even with a matching UUID',async t=>{
  const fx=fixture(t);
  fx.meta.path=toNamespacedPath(join(fx.options.base,'rollout-'+fx.meta.id+'.jsonl'));
  writeFileSync(fx.meta.path,'');
  await assert.rejects(fx.run(),/不支持此会话存储格式/);
  assert.deepEqual(fx.calls,['thread/read']);
});
it('rejects another session file inside the same directory',async t=>{
  const fx=fixture(t);
  fx.meta.path=toNamespacedPath(join(fx.options.base,'sessions','rollout-'+randomUUID()+'.jsonl'));
  writeFileSync(fx.meta.path,'');
  await assert.rejects(fx.run(),/不支持此会话存储格式/);
  assert.deepEqual(fx.calls,['thread/read']);
});

it('tails a Desktop rollout with a second UUID for the bound thread',async t=>{
  const fx=fixture(t,({tag})=>appendFileSync(fx.meta.path,encode(completion(tag))));
  fx.meta.path=fx.meta.path.replace(/\.jsonl$/, '_'+randomUUID()+'.jsonl');
  writeFileSync(fx.meta.path,'');
  assert.equal((await fx.run()).reply,'正确的答复');
  assert.deepEqual(fx.calls,['thread/read','thread/queue/add']);
});

it('rejects malformed suffixes and a matching UUID in the suffix only',async t=>{
  const fx=fixture(t);
  const stem=fx.meta.path.slice(0,-'.jsonl'.length);
  for (const path of [stem+'_bad.jsonl',stem.replace(fx.meta.id,randomUUID())+'_'+fx.meta.id+'.jsonl']) {
    fx.meta.path=path;
    writeFileSync(path,'');
    await assert.rejects(fx.run(),/不支持此会话存储格式/);
  }
  assert.deepEqual(fx.calls,['thread/read','thread/read']);
});

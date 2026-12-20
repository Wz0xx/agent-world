import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as wait} from 'node:timers/promises';
import {loadConfig} from '../src/core/config.ts';
import {normalizeMessageEvent} from '../src/core/onebot-codec.ts';
import {createMeetingModerator} from '../src/meeting/moderator.ts';
import {validateDeliveryEnvelope} from '../src/meeting/router.ts';
import type {DeliveryEnvelope} from '../src/meeting/types.ts';

test('room ingress: strict owner, two bridges, one repair, no busy replay or private fallback',async()=>{
  const baseDir=mkdtempSync(join(tmpdir(),'aw-room-'));
  const cfg=loadConfig({baseDir,configPath:'fixture.json'}).config;
  cfg.ownerQQ='10001';
  cfg.meeting!.enabled=true;
  cfg.meeting!.groupId='20002';
  const out:DeliveryEnvelope[]=[];
  let ordinary=0;
  const open=(id:'agy'|'codex',enabled=true)=>createMeetingModerator({
    baseDir,appConfig:cfg,...(enabled?{devLoopMode:'offline' as const}:{}),
    adapters:{[id]:{isAvailable:()=>true,dispatch:async()=>{ordinary++;throw Error('wrong lane');}}},
    sendGroupEnvelope:async(_bot,m)=>{out.push(m);},cancelLocalGroupOutbox(){},
  });
  const a=open('agy'), b=open('codex'), off=open('agy',false);
  const msg=(text:string,id:number)=>normalizeMessageEvent({post_type:'message',message_type:'group',
    user_id:cfg.ownerQQ,self_id:'30003',message_id:id,group_id:'20002',message:[{type:'text',data:{text}}]})!;
  const send=(text:string,id:number)=>Promise.all([a.handleGroupMessage('agy',msg(text,id)),b.handleGroupMessage('codex',msg(text,id))]);
  try {
    const first=msg('/研发 演练 A03',1);
    await off.handleGroupMessage('agy',first);
    for(const event of [{...first,userId:'guest'},{...first,groupId:'30003'},{...first,selfId:cfg.ownerQQ},
      {...first,kind:'private' as const},{...first,segments:[{type:'reply',data:{id:'9'}},...first.segments]},
      msg('/研发 演练 A03; echo test',2), msg('/研发 unknown A03',3)]) await a.handleGroupMessage('agy',event);
    assert.equal(out.length,0);
    await send(first.text,1);
    assert.equal(out.length,1);
    const id=out[0]!.text.match(/dev-[0-9a-f]{24}/)?.[0]; assert.ok(id);
    await send('/研发 演练 A02',4);
    assert.equal(out.filter(m=>m.text.includes('已有任务')).length,1);
    await b.handleGroupMessage('codex',msg('/研发状态 '+id,5));
    assert.ok(out.at(-1)!.text.includes(id));
    for(let i=0;i<350 && !out.some(m=>m.text.includes('READY_FOR_OWNER'));i++)await wait(100);
    assert.equal(out.filter(m=>m.text.includes('READY_FOR_OWNER')&&m.text.includes('第2轮')).length,1);
    const n=out.length;
    await send(first.text,1);
    await send('/研发 演练 A02',4);
    assert.equal(out.length,n);
    await send('/研发 演练 A01',6);
    await b.handleGroupMessage('codex',msg('/研发停',7));
    await wait(750);
    assert.equal(out.length,n+2);
    assert.match(out.at(-1)!.text,/STOPPED/);
    assert.equal(ordinary,0);
    for(const m of out){
      assert.equal(m.targetKind,'group');
      assert.equal(m.source,'group-moderator');
      assert.equal(validateDeliveryEnvelope(m,{ownerQQ:cfg.ownerQQ,meetingEnabled:true,meetingGroupId:'20002'}).ok,true);
    }
  }finally{
    a.dispose(); b.dispose(); off.dispose();
    rmSync(baseDir,{recursive:true,force:true,maxRetries:3});
  }
});

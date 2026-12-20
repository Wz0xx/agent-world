import { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from './snapshot.ts';

// Internal typed event, constructed only after the bridge has authenticated the sender.
// This module has no QQ or desktop listener and is disabled unless explicitly mounted.
type Event = {group:string; sender:string; messageId:string; plainText:string;
  quoted:boolean; bot:boolean; self:boolean; targetKind:'group'|'private'};
export type CommandBackend = {
  start(jobId:string, alias:string, goal:string):void;
  status(jobId:string):{status:string; round:number; used:number}|null;
  stop(jobId:string):void;
};
const terminal=new Set(['READY_FOR_OWNER','ESCALATED_TO_OWNER','STOPPED']);
const stages=new Set([...terminal,'DEV_WORKING','GATE_RUNNING','REVIEW_WORKING']);
export function createDevCommands(ledger:string, policy:{group:string;owner:string;alias:string}, backend:CommandBackend) {
  if (!policy.group || !policy.owner || !/^[\p{L}0-9_-]{1,32}$/u.test(policy.alias)) throw Error('invalid_policy');
  const db=new DatabaseSync(ledger);
  db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS dev_seen (key TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS dev_requests (key TEXT PRIMARY KEY, room TEXT NOT NULL, job TEXT NOT NULL, active INTEGER NOT NULL); CREATE UNIQUE INDEX IF NOT EXISTS dev_single ON dev_requests(active) WHERE active=1;");
  function active() {
    const row=db.prepare('SELECT job,room FROM dev_requests WHERE active=1').get() as {job:string;room:string}|undefined;
    if (row && row.room===policy.group) {
      const st=backend.status(row.job);
      if(st && terminal.has(st.status)) {
        db.prepare('UPDATE dev_requests SET active=0 WHERE job=?').run(row.job);
        return undefined;
      }
    }
    return row;
  }
  function handle(e:Event) {
    if (e.targetKind!=='group'||e.group!==policy.group||e.sender!==policy.owner||
      e.bot!==false||e.self!==false||e.quoted!==false||!e.messageId||e.messageId.length>128||
      typeof e.plainText!=='string'||/[\x00-\x1f]|\[CQ:|\[\[(?:img|file):/i.test(e.plainText)) return null;
    const key=sha256Hex(JSON.stringify([e.group,e.messageId]));
    const reply=(text:string)=>({targetKind:'group' as const,targetId:policy.group,requestId:key,text});
    const start=/^\/研发 +(\S+) +(.{1,600})$/u.exec(e.plainText.trim());
    const query=/^\/研发(状态|停)(?: +(dev-[a-f0-9]{24}))?$/u.exec(e.plainText.trim());
    if (!start&&!query) return null;
    if(start && (start[1]!==policy.alias || /[a-z]:[\\/]|\\\\|(?:^|\s)\/|(?:^|[\\/])\.\.[\\/]/i.test(start[2]))) return null;
    if (db.prepare('SELECT 1 FROM dev_requests WHERE key=?').get(key)) return null;
    // A busy request must never become a new job if replayed later.
    if(!db.prepare('INSERT OR IGNORE INTO dev_seen VALUES(?)').run(key).changes) return null;
    const row=active();
    const id=start ? 'dev-'+key.slice(0,24) : query![2] ?? (query![1]==='停' && row?.room===policy.group ? row.job : '');
    if (!start && (!id || !db.prepare('SELECT 1 FROM dev_requests WHERE job=? AND room=?').get(id,policy.group))) return null;
    // Durable single reservation across bridge processes. Unknown outcomes remain held for manual reconciliation.
    const claim=db.prepare('INSERT OR IGNORE INTO dev_requests VALUES(?,?,?,?)').run(key,policy.group,id,start?1:0);
    if (!claim.changes) return db.prepare('SELECT 1 FROM dev_requests WHERE key=?').get(key) ? null : reply('已有任务，未启动新任务。');
    try {
      if(start) backend.start(id,policy.alias,start[2].trim());
      else if(query![1]==='停' && row?.job===id) backend.stop(id);
      const st=backend.status(id);
      if(!st || !stages.has(st.status)||!Number.isSafeInteger(st.round)||!Number.isSafeInteger(st.used)) return reply(id+' 状态待核对。');
      if(terminal.has(st.status)) db.prepare('UPDATE dev_requests SET active=0 WHERE job=?').run(id);
      return reply(id+' '+st.status+' 第'+st.round+'轮，已派单 '+st.used+' 次。');
    } catch {return reply(id+' 结果不明，请人工核对。');}
  }
  return {handle,close:()=>db.close()};
}

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { openSync, closeSync, readSync, fstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, relative, isAbsolute, basename, toNamespacedPath } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { TurnRequest, TurnResult } from '../core/types.ts';

// Codex can return a Windows extended path while CODEX_HOME uses a drive path.
// Resolve junctions before comparing, and put both paths in the same namespace.
const canonicalPath = (p: string) => toNamespacedPath(realpathSync.native(p));

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const home = () => process.env.CODEX_HOME || join(homedir(), '.codex');

// Windows byte-range locks reject even a one-byte read at offset 0.
// An empty but unlocked file is normal after a session has been closed.
export function writerBusy(threadId: string | null, base = home()): boolean {
  if (!threadId || !uuid.test(threadId) || process.platform !== 'win32') return false;
  let fd;
  try {
    fd = openSync(join(base, 'thread-writer-locks', threadId + '.lock'), 'r');
    readSync(fd, Buffer.alloc(1), 0, 1, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EBUSY';
  } finally { if (fd !== undefined) closeSync(fd); }
}

// One short-lived local stdio connection per operation. No network listener,
// no prompt on the command line, and no thread/resume or turn/start here.
export async function withServer<T>(binary: string, cwd: string, work: (call: Rpc) => Promise<T>): Promise<T> {
  const child = spawn(binary, ['app-server', '--stdio'], {
    cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], shell: false,
  });
  const lines = createInterface({ input: child.stdout });
  let seq = 0;
  let ended = false;
  let pending: { id: number; ok: (data: any) => void; fail: (e: Error) => void } | undefined;
  const lost = () => {
    ended = true;
    pending?.fail(new Error('Codex 队列连接中断'));
  };
  child.once('error', lost);
  child.once('close', lost);
  child.stdin.on('error', lost);
  lines.on('line', line => {
    let obj;
    try { obj = JSON.parse(line); } catch { return; }
    if (!pending || obj?.id !== pending.id || obj.method) return;
    if (obj.error) pending.fail(new Error('Codex 队列请求被拒绝（' + Number(obj.error.code) + '）'));
    else pending.ok(obj.result);
  });
  const write = (data: unknown) => child.stdin.write(JSON.stringify(data) + '\n');
  const call: Rpc = async (method, params) => {
    if (ended || pending) throw new Error('Codex 队列连接不可用');
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise((ok, fail) => {
        const id = ++seq;
        pending = { id, ok, fail };
        timer = setTimeout(() => fail(new Error('Codex 队列请求超时')), 15000);
        write({ method, params, id });
      });
    } finally { clearTimeout(timer); pending = undefined; }
  };
  try {
    await call('initialize', { clientInfo: { name: 'agent_world', title: 'Agent World', version: '0.2.0' },
      capabilities: { experimentalApi: true } });
    write({ method: 'initialized', params: {} });
    return await work(call);
  } finally {
    lines.close();
    child.stdin.end();
    if (!ended) {
      const kill = setTimeout(() => { if (!ended) child.kill(); }, 2500);
      kill.unref();
      child.once('close', () => clearTimeout(kill));
    }
  }
}
type Rpc = (method: string, params: Record<string,unknown>) => Promise<any>;

// Match only new user input carrying our random tag, then the completion of
// that same turn. Never return a previous response, a tool call or commentary.
export function replyMatcher(tag: string) {
  let turn = '', matched = false, final = '', foreign = false;
  return {
    get matched() { return matched; },
    accept(row: any): string | undefined {
      const p = row?.payload;
      if (!p) return;
      if (row.type === 'event_msg') {
        if (p.type === 'task_started') {
          if (matched) throw new Error('目标轮次缺少完成事件');
          turn = p.turn_id;
          foreign = false;
          final = '';
        } else if (matched && p.turn_id === turn) {
          if (p.type === 'turn_aborted') throw new Error('桌面轮次已中断');
          if (p.type === 'task_complete') {
            const reply = p.last_agent_message || final;
            if (typeof reply !== 'string' || !reply.trim()) throw new Error('桌面没有返回文本');
            return reply.trim();
          }
        }
      }
      if (row.type !== 'response_item' || p.type !== 'message' || !turn || !Array.isArray(p.content)) return;
      if (p.role === 'user') {
        const texts = p.content.filter((c: any) => c.type === 'input_text').map((c: any) => c.text);
        if (texts.some((s: string) => s?.includes(tag))) {
          if (foreign) throw new Error('多条输入合并，已停止转发');
          matched = true;
        } else if (texts.some((s: string) => s && !/^\s*(?:<environment_context>|# AGENTS\.md instructions)/.test(s))) {
          if (matched) throw new Error('检测到桌面插话，已停止转发');
          foreign = true;
        }
      }
      if (matched && p.role === 'assistant' && p.phase === 'final_answer') {
        final = p.content.filter((c: any) => c.type === 'output_text').map((c: any) => c.text).join('\n');
      }
    },
  };
}

function tailFromNow(file: string, tag: string) {
  const fd = openSync(file, 'r');
  const match = replyMatcher(tag);
  let offset: number;
  try { offset = fstatSync(fd).size; } catch (e) { closeSync(fd); throw e; }
  let rest = '';
  const buffer = Buffer.alloc(256 * 1024);
  const decoder = new TextDecoder();
  return {
    close: () => closeSync(fd),
    get matched() { return match.matched; },
    poll() {
      const size = fstatSync(fd).size;
      if (size < offset) throw new Error('会话文件已轮换');
      for (let i = 0; i < 16 && offset < size; i++) {
        const n = readSync(fd, buffer, 0, Math.min(size - offset, buffer.length), offset);
        if (!n) break;
        offset += n;
        const lines = (rest + decoder.decode(buffer.subarray(0, n), { stream: true })).split('\n');
        rest = lines.pop()!;
        if (rest.length > 32 * 1024 * 1024) throw new Error('会话单条记录过大');
        for (const line of lines) {
          if (!line.trim()) continue;
          const result = match.accept(JSON.parse(line));
          if (result !== undefined) return result;
        }
      }
    },
  };
}

export function activeWriterError(text: string): boolean {
  return /thread\s+[0-9a-f-]{36}\s+already has an active writer/i.test(text);
}

export async function queueTurn(binary: string, req: TurnRequest, timeoutMs: number,
  options: { base?: string; server?: typeof withServer; busy?: typeof writerBusy; interval?: number } = {},
): Promise<TurnResult> {
  const { sessionId: threadId, cwd, mode } = req.state;
  if (!threadId || !uuid.test(threadId)) throw new Error('桌面排队需要会话 UUID。');
  if (mode !== 'danger-full-access') throw new Error('当前 QQ 限制模式无法由桌面队列保证。请在桌面关闭此会话后再试。');
  const base = options.base || home();
  const busy = options.busy || writerBusy;
  const server = options.server || withServer;
  const key = randomUUID();
  const tag = '[QQ编号:' + key + ']';
  const newline = req.prompt.indexOf('\n');
  const prompt = newline < 0 ? tag + '\n' + req.prompt :
    req.prompt.slice(0, newline + 1) + tag + '\n' + req.prompt.slice(newline + 1);
  let tail: ReturnType<typeof tailFromNow> | undefined;
  let ticket = '', submitted = false;
  const ensureActive = () => {
    if (req.signal.aborted) throw new Error('已停止等待');
  };
  try {
    ensureActive();
    await server(binary, cwd, async call => {
      const { thread } = await call('thread/read', {threadId, includeTurns: false});
      if (thread?.id !== threadId || !thread.path || !thread.cwd ||
          relative(canonicalPath(cwd), canonicalPath(thread.cwd)) !== '') throw new Error('会话或工作目录不匹配');
      const file = canonicalPath(thread.path);
      const rel = relative(canonicalPath(join(base, 'sessions')), file);
      const name = basename(file);
      const jsonl = name.endsWith('.jsonl');
      const stem = jsonl ? name.slice(0, -'.jsonl'.length) : '';
      const separator = stem.lastIndexOf('_');
      // Desktop may append a second UUID to the rollout name.
      const matchingName = jsonl && (stem.endsWith('-' + threadId) ||
        (separator >= 0 && uuid.test(stem.slice(separator + 1)) &&
          stem.slice(0, separator).endsWith('-' + threadId)));
      if (rel.startsWith('..') || isAbsolute(rel) || !matchingName) {
        throw new Error('不支持此会话存储格式');
      }
      tail = tailFromNow(file, tag);
      ensureActive();
      if (!busy(threadId, base)) throw new Error('桌面已释放会话，请重试');
      const input = [
        ...req.images.map(img => ({ type: 'localImage', path: img.localPath })),
        { type: 'text', text: prompt, text_elements: [] },
      ];
      submitted = true;
      const { queuedSubmission: item } = await call('thread/queue/add', {threadId, input, clientUserMessageId:key});
      if (!item?.id || item.clientUserMessageId !== key) throw new Error('未确认入队');
      ticket = item.id;
    });
    if (!tail || !ticket) throw new Error('队列未确认');
    const watcher = tail as ReturnType<typeof tailFromNow>;
    const start = Date.now();
    const limit = timeoutMs > 0 ? timeoutMs : 1800000;
    while (true) {
      ensureActive();
      const reply = watcher.poll();
      if (reply) return {reply, sessionId: threadId};
      if (Date.now() - start >= limit || (!watcher.matched && Date.now() - start >= 180000)) break;
      if (!watcher.matched && !busy(threadId,base)) break;
      await sleep(options.interval ?? 500, undefined, {signal:req.signal});
    }
  } catch (error) {
    if (!submitted) {
      if (req.signal.aborted) throw new Error('发送前已停止。');
      const detail = error instanceof Error && /^(Codex 队列|桌面已|会话或|不支持此)/.test(error.message)
        ? error.message : '无法确认会话';
      throw new Error('桌面排队失败：' + detail + '。本条未投递。');
    }
  } finally { tail?.close(); }
  // Only withdraw this submission. A missing ticket may already be running;
  // never resend a possibly accepted prompt or interrupt a desktop user's task.
  if (ticket && !tail?.matched) {
    const deleted = await server(binary, cwd, async call =>
      (await call('thread/queue/delete', {threadId, queuedSubmissionId:ticket})).deleted === true
    ).catch(() => false);
    if (deleted) throw new Error('已撤回本条未处理的桌面排队消息，未重复执行。');
  }
  throw new Error('已停止等待，消息可能已被桌面接收。请在桌面确认结果，未自动重发。');
}

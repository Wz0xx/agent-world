import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentAdapter, AppConfig } from '../src/core/types.ts';
import { AgentStateStore } from '../src/core/state.ts';
import { tryHandleCommand } from '../src/core/commands.ts';
import { createAgentRunner, isAuthorizedMessage } from '../src/core/agent-runner.ts';

function makeDummyAdapter(): AgentAdapter {
  return {
    id: 'codex',
    name: 'Codex',
    async resolveBinary() {
      return 'codex.exe';
    },
    async getBinaryVersion() {
      return '0.177.4';
    },
    normalizeMode(mode: string) {
      if (mode === 'ro') return { ok: true, value: 'read-only' };
      if (mode === 'write') return { ok: true, value: 'workspace-write' };
      return { ok: false, error: 'bad mode' };
    },
    async runTurn() {
      return { reply: 'ok', sessionId: 'sess-1' };
    },
  };
}

describe('commands and security guard', () => {
  it('handles /status, /mode, /model, /new, /resume, /cd', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-cmd-'));
    try {
      const store = new AgentStateStore({
        agentId: 'codex',
        baseDir: dir,
        defaults: {
          sessionId: 's-1',
          cwd: dir,
          mode: 'workspace-write',
          model: 'gpt-6.3-astra',
          effort: 'high',
        },
      });
      let privacy = false;
      const diaryEntries: string[] = [];
      const ctx = {
        adapter: makeDummyAdapter(),
        stateStore: store,
        isRunning: () => false,
        getQueueSize: () => 0,
        abortCurrent: () => false,
        getPrivacyMode: () => privacy,
        setPrivacyMode: (enabled: boolean) => {
          privacy = enabled;
        },
        searchMemory: (q: string) => ({
          messages: [{ date: '2026-12-18', ts: 1000, role: 'user', privacy: 1, text: `hit:${q}` }],
          notes: [{ path: '认识/主人.md', line: 3, snippet: `note:${q}` }],
        }),
        readTodayDiary: () => ({
          path: '日记/2026-12-18.md',
          exists: diaryEntries.length > 0,
          content: diaryEntries.join('\n'),
        }),
        appendTodayDiary: (entry: string) => {
          diaryEntries.push(entry);
          return { path: '日记/2026-12-18.md' };
        },
        getMemoryStats: () => ({ messageCount: 4, privateCount: 1, diaryCount: 1, roomFileCount: 4 }),
      };

      const help = tryHandleCommand('/help', ctx);
      assert.equal(help.handled, true);
      assert.match(help.reply ?? '', /\/help/);
      assert.match(help.reply ?? '', /\/status/);
      assert.match(help.reply ?? '', /\/privacy/);
      assert.match(help.reply ?? '', /\/recall/);
      assert.match(help.reply ?? '', /\/diary/);
      assert.match(help.reply ?? '', /read-only/);

      const helpZh = tryHandleCommand('/帮助', ctx);
      assert.equal(helpZh.handled, true);
      assert.equal(helpZh.reply, help.reply);

      const status = tryHandleCommand('/status', ctx);
      assert.equal(status.handled, true);
      assert.match(status.reply ?? '', /s-1/);
      assert.match(status.reply ?? '', /私密模式: 已关闭/);
      assert.match(status.reply ?? '', /记忆库: 4 条归档/);

      const recall = tryHandleCommand('/recall 猫猫', ctx);
      assert.equal(recall.handled, true);
      assert.match(recall.reply ?? '', /note:猫猫/);
      assert.match(recall.reply ?? '', /hit:猫猫/);

      assert.match(tryHandleCommand('/diary', ctx).reply ?? '', /还没有写日记/);
      assert.match(tryHandleCommand('/diary 写了一条测试', ctx).reply ?? '', /已记入今天日记/);
      assert.match(tryHandleCommand('/diary', ctx).reply ?? '', /写了一条测试/);

      const privQuery = tryHandleCommand('/privacy', ctx);
      assert.equal(privQuery.handled, true);
      assert.match(privQuery.reply ?? '', /已关闭/);

      const privOn = tryHandleCommand('/privacy on', ctx);
      assert.equal(privOn.handled, true);
      assert.equal(privacy, true);
      assert.match(tryHandleCommand('/status', ctx).reply ?? '', /私密模式: 已开启/);

      const privOff = tryHandleCommand('/privacy off', ctx);
      assert.equal(privOff.handled, true);
      assert.equal(privacy, false);

      const privZhOn = tryHandleCommand('/私密 开', ctx);
      assert.equal(privZhOn.handled, true);
      assert.equal(privacy, true);

      const mode = tryHandleCommand('/mode ro', ctx);
      assert.equal(mode.handled, true);
      assert.equal(store.get().mode, 'read-only');

      const model = tryHandleCommand('/model gpt-6.3-astra medium', ctx);
      assert.equal(model.handled, true);
      assert.equal(store.get().effort, 'medium');

      const nw = tryHandleCommand('/new hello world', ctx);
      assert.equal(nw.handled, true);
      assert.equal(nw.followUpPrompt, 'hello world');
      assert.equal(store.get().sessionId, null);

      const res = tryHandleCommand('/resume s-99', ctx);
      assert.equal(res.handled, true);
      assert.equal(store.get().sessionId, 's-99');

      const cd = tryHandleCommand(`/cd ${dir}`, ctx);
      assert.equal(cd.handled, true);
      assert.equal(store.get().cwd, dir);

      const sampleFile = join(dir, 'sample.txt');
      writeFileSync(sampleFile, 'hi', 'utf8');
      const sendCmd = tryHandleCommand('/send sample.txt', ctx);
      assert.equal(sendCmd.handled, true);
      assert.equal(sendCmd.sendFilePath, sampleFile);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects non-owner private messages and group messages', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-guard-'));
    try {
      assert.equal(
        isAuthorizedMessage(
          {
            kind: 'private',
            groupId: null,
            userId: '99999',
            messageId: '1',
            selfId: '2',
            time: 0,
            rawMessage: 'hi',
            text: 'hi',
            segments: [],
            sender: { userId: '99999', nickname: 'stranger', card: null, role: null },
          },
          '12345',
          false,
        ),
        false,
      );

      assert.equal(
        isAuthorizedMessage(
          {
            kind: 'group',
            groupId: '888',
            userId: '12345',
            messageId: '1',
            selfId: '2',
            time: 0,
            rawMessage: 'hi',
            text: 'hi',
            segments: [],
            sender: { userId: '12345', nickname: 'owner', card: null, role: null },
          },
          '12345',
          false,
        ),
        false,
      );

      let called = false;
      const adapter: AgentAdapter = {
        ...makeDummyAdapter(),
        async runTurn() {
          called = true;
          return { reply: 'should not run' };
        },
      };

      const appConfig: AppConfig = {
        ownerQQ: '12345',
        batchQuietMs: 10,
        batchMaxMs: 50,
        splitPauseMs: 0,
        slowWarnMs: 0,
        maxIncomingChars: 4000,
        maxOutboundChunkChars: 1500,
        agents: {
          agy: {
            enabled: false,
            name: 'AGY',
            qq: '',
            wsUrl: '',
            accessToken: '',
            snowlumaConfigPath: '',
            defaultCwd: dir,
            mode: 'auto',
            model: '',
            agyBin: '',
            timeoutMs: 1000,
            allowGroups: false,
          },
          codex: {
            enabled: true,
            name: 'Codex',
            qq: '',
            wsUrl: 'ws://127.0.0.1:39999',
            accessToken: '',
            snowlumaConfigPath: '',
            defaultCwd: dir,
            sandbox: 'read-only',
            model: 'gpt-6.3-astra',
            effort: 'low',
            codexBin: '',
            timeoutMs: 1000,
            idleTimeoutMs: 1000,
            allowGroups: false,
          },
        },
      };

      const runner = createAgentRunner({
        id: 'codex',
        baseDir: dir,
        appConfig,
        adapter,
        wsUrl: 'ws://127.0.0.1:39999',
        allowGroups: false,
        defaults: { cwd: dir, mode: 'read-only', model: 'gpt-6.3-astra', effort: 'low' },
      });

      await runner._handleIncomingEventForTest({
        post_type: 'message',
        message_type: 'private',
        user_id: 99999,
        message_id: 100,
        message: 'rm -rf /',
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(called, false);
      runner.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const BUNDLED_SERVER_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'plugins',
  'agy-world',
  'scripts',
  'mcp-server.mjs',
);
const SERVER_PATH = existsSync(BUNDLED_SERVER_PATH)
  ? BUNDLED_SERVER_PATH
  : join(homedir(), '.gemini', 'config', 'plugins', 'agy-world', 'scripts', 'mcp-server.mjs');

function startMcpClient(extraEnv?: Record<string, string>) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    windowsHide: true,
    env: { ...process.env, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map<number, (msg: Record<string, unknown>) => void>();
  let seq = 0;

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed) as Record<string, unknown>;
    const id = typeof msg.id === 'number' ? msg.id : null;
    if (id !== null && pending.has(id)) {
      const resolve = pending.get(id)!;
      pending.delete(id);
      resolve(msg);
    }
  });

  function call(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout for ${method}`));
      }, 10_000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  return {
    call,
    close() {
      rl.close();
      child.kill();
    },
  };
}

describe('mcp-app sidebar integration', () => {
  it('exposes both AGY World and Codex World global & aux_pane entrypoints and redacted state', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aw-mcp-state-'));
    const client = startMcpClient({ AGENT_WORLD_ROOT: tempRoot });
    try {
      const init = await client.call('initialize', { protocolVersion: '2025-11-25' });
      const initResult = init.result as Record<string, unknown>;
      assert.ok(initResult.capabilities);

      const toolsRes = await client.call('tools/list');
      const tools = (toolsRes.result as { tools: Array<Record<string, unknown>> }).tools;
      const agyTool = tools.find((t) => t.name === 'open_agy_world');
      const codexTool = tools.find((t) => t.name === 'open_codex_world');
      const qqReplyTool = tools.find((t) => t.name === 'qq_reply');
      const pollTool = tools.find((t) => t.name === 'ui_relay_poll');
      const privacyTool = tools.find((t) => t.name === 'ui_set_privacy');
      assert.ok(agyTool);
      assert.ok(codexTool);
      assert.ok(qqReplyTool);
      assert.ok(pollTool);
      assert.ok(privacyTool);
      for (const memTool of ['memory_brief', 'memory_search', 'memory_read', 'memory_write', 'memory_append_diary']) {
        assert.ok(tools.find((t) => t.name === memTool), `missing ${memTool}`);
      }
      assert.equal(qqReplyTool._meta, undefined);
      assert.deepEqual((pollTool._meta as Record<string, unknown>).ui, { visibility: ['app'] });
      assert.deepEqual((privacyTool._meta as Record<string, unknown>).ui, { visibility: ['app'] });

      const agyMeta = agyTool._meta as Record<string, unknown>;
      assert.equal((agyMeta.ui as Record<string, unknown>).resourceUri, 'ui://agent-world/agy.html');
      const agyEntrypoints = (agyMeta['com.google.antigravity/ui'] as { entrypoints: Array<{ type: string }> }).entrypoints;
      assert.deepEqual(agyEntrypoints.map((e) => e.type), ['global', 'aux_pane']);

      const codexMeta = codexTool._meta as Record<string, unknown>;
      assert.equal((codexMeta.ui as Record<string, unknown>).resourceUri, 'ui://agent-world/codex.html');
      const codexEntrypoints = (codexMeta['com.google.antigravity/ui'] as { entrypoints: Array<{ type: string }> }).entrypoints;
      assert.deepEqual(codexEntrypoints.map((e) => e.type), ['global', 'aux_pane']);

      const agyHtmlRes = await client.call('resources/read', { uri: 'ui://agent-world/agy.html' });
      const agyContent = (agyHtmlRes.result as { contents: Array<{ mimeType: string; text: string }> }).contents[0]!;
      assert.equal(agyContent.mimeType, 'text/html;profile=mcp-app');
      assert.ok(agyContent.text.includes("const DEFAULT_AGENT = 'agy';"));

      const codexHtmlRes = await client.call('resources/read', { uri: 'ui://agent-world/codex.html' });
      const codexContent = (codexHtmlRes.result as { contents: Array<{ mimeType: string; text: string }> }).contents[0]!;
      assert.equal(codexContent.mimeType, 'text/html;profile=mcp-app');
      assert.ok(codexContent.text.includes("const DEFAULT_AGENT = 'codex';"));

      const stateRes = await client.call('tools/call', { name: 'ui_get_state', arguments: {} });
      const sc = (stateRes.result as { structuredContent: Record<string, unknown> }).structuredContent;
      const agents = sc.agents as Record<string, Record<string, unknown>>;
      assert.ok(agents.agy);
      assert.ok(agents.codex);
      assert.equal('accessToken' in agents.agy, false);
      assert.equal('accessToken' in agents.codex, false);
      assert.equal(typeof agents.agy.hasAccessToken, 'boolean');
      assert.equal(typeof agents.codex.hasAccessToken, 'boolean');
      assert.equal(typeof agents.agy.privacyMode, 'boolean');
      assert.equal(typeof (agents.agy.memoryStats as Record<string, unknown>).messageCount, 'number');

      const originalPrivacy = Boolean(agents.agy.privacyMode);
      try {
        const toggled = await client.call('tools/call', {
          name: 'ui_set_privacy',
          arguments: { agent: 'agy', enabled: !originalPrivacy },
        });
        const toggledSc = (toggled.result as { structuredContent: Record<string, unknown> }).structuredContent;
        const toggledAgents = toggledSc.agents as Record<string, Record<string, unknown>>;
        assert.equal(toggledAgents.agy?.privacyMode, !originalPrivacy);
      } finally {
        await client.call('tools/call', {
          name: 'ui_set_privacy',
          arguments: { agent: 'agy', enabled: originalPrivacy },
        });
      }
    } finally {
      client.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('enforces single-owner lock on ui_relay_poll so background panes cannot steal inbox items', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aw-mcp-lock-'));
    const client = startMcpClient({ AGENT_WORLD_ROOT: tempRoot });
    try {
      await client.call('initialize', { protocolVersion: '2025-11-25' });

      const poll = async (args: Record<string, unknown>) => {
        const res = await client.call('tools/call', { name: 'ui_relay_poll', arguments: args });
        return (res.result as { structuredContent: Record<string, unknown> }).structuredContent;
      };

      const a1 = await poll({ agent: 'agy', clientId: 'pane-A', enabled: true, takeover: true });
      assert.equal(a1.isOwner, true);
      assert.equal(a1.ownerClientId, 'pane-A');

      const relayDir = join(tempRoot, 'state', 'agy', 'relay');
      mkdirSync(relayDir, { recursive: true });
      writeFileSync(
        join(relayDir, 'inbox.json'),
        JSON.stringify([{ id: 'm1', receivedAt: 1000, prompt: 'msg-1', images: [] }]),
        'utf8',
      );

      const b1 = await poll({ agent: 'agy', clientId: 'pane-B', enabled: true, takeover: false });
      assert.equal(b1.isOwner, false);
      assert.equal(b1.ownerClientId, 'pane-A');
      assert.deepEqual(b1.items, []);

      const a2 = await poll({ agent: 'agy', clientId: 'pane-A', enabled: true, takeover: false });
      assert.equal(a2.isOwner, true);
      assert.equal((a2.items as Array<Record<string, unknown>>).length, 1);
      assert.equal((a2.items as Array<Record<string, unknown>>)[0]?.prompt, 'msg-1');

      const b2 = await poll({ agent: 'agy', clientId: 'pane-B', enabled: true, takeover: true });
      assert.equal(b2.isOwner, true);
      assert.equal(b2.ownerClientId, 'pane-B');

      writeFileSync(
        join(relayDir, 'inbox.json'),
        JSON.stringify([{ id: 'm2', receivedAt: 2000, prompt: 'msg-2', images: [] }]),
        'utf8',
      );

      const a3 = await poll({ agent: 'agy', clientId: 'pane-A', enabled: true, takeover: false });
      assert.equal(a3.isOwner, false);
      assert.deepEqual(a3.items, []);

      const aOff = await poll({ agent: 'agy', clientId: 'pane-A', enabled: false });
      assert.equal(aOff.desktopDirectActive, true);
      assert.equal(aOff.ownerClientId, 'pane-B');

      const b3 = await poll({ agent: 'agy', clientId: 'pane-B', enabled: true, takeover: false });
      assert.equal(b3.isOwner, true);
      assert.equal((b3.items as Array<Record<string, unknown>>).length, 1);

      const bOff = await poll({ agent: 'agy', clientId: 'pane-B', enabled: false });
      assert.equal(bOff.desktopDirectActive, false);
    } finally {
      client.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('requires requestId when qq_reply targets group or draft and defaults to private', async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'aw-mcp-qqreply-'));
    const client = startMcpClient({ AGENT_WORLD_ROOT: tempRoot });
    try {
      await client.call('initialize', { protocolVersion: '2025-11-25' });

      // Missing requestId on target='group' must fail cleanly
      const badGroup = await client.call('tools/call', {
        name: 'qq_reply',
        arguments: { text: 'oops', target: 'group' },
      });
      assert.equal((badGroup.result as { isError?: boolean }).isError, true);

      // Prepare fake running agy PID so queueQqReply succeeds
      const stateDir = join(tempRoot, 'state', 'agy');
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(join(stateDir, 'bridge.pid'), String(process.pid), 'utf8');

      const privRes = await client.call('tools/call', {
        name: 'qq_reply',
        arguments: { text: 'private hello' },
      });
      assert.equal((privRes.result as { isError?: boolean }).isError, undefined);

      const grpRes = await client.call('tools/call', {
        name: 'qq_reply',
        arguments: { text: 'group hello', target: 'group', requestId: 'req-123' },
      });
      assert.equal((grpRes.result as { isError?: boolean }).isError, undefined);
    } finally {
      client.close();
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

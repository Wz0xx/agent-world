import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildCodexArgs, createCodexAdapter, parseCodexJsonl } from '../src/adapters/codex.ts';
import { buildAgyArgs, buildAgyPrompt, createAgyAdapter, parseAgyOutput } from '../src/adapters/agy.ts';
import { spawnProcess } from '../src/adapters/proc.ts';

describe('adapters', () => {
  it('builds codex exec and resume args correctly', () => {
    const first = buildCodexArgs({
      cwd: 'C:\\repo',
      sandbox: 'workspace-write',
      model: 'gpt-6.3-astra',
      effort: 'high',
      images: ['C:\\img\\a.png'],
      lastMessageFile: 'C:\\tmp\\out.txt',
      skipGitRepoCheck: true,
    });
    assert.deepEqual(first, [
      'exec',
      '-C',
      'C:\\repo',
      '-s',
      'workspace-write',
      '-m',
      'gpt-6.3-astra',
      '-c',
      'model_reasoning_effort=high',
      '-c',
      'approval_policy="never"',
      '--skip-git-repo-check',
      '-i',
      'C:\\img\\a.png',
      '--json',
      '-o',
      'C:\\tmp\\out.txt',
      '-',
    ]);

    const resumed = buildCodexArgs({
      cwd: 'C:\\repo',
      sandbox: 'read-only',
      model: 'gpt-6.3-astra',
      effort: 'medium',
      sessionId: '01a28490-d5d9-7983-9b8f-b0d9673c795c',
      skipGitRepoCheck: false,
    });
    assert.deepEqual(resumed, [
      'exec',
      '-C',
      'C:\\repo',
      '-s',
      'read-only',
      'resume',
      '01a28490-d5d9-7983-9b8f-b0d9673c795c',
      '-m',
      'gpt-6.3-astra',
      '-c',
      'model_reasoning_effort=medium',
      '-c',
      'approval_policy="never"',
      '--json',
      '-',
    ]);

    const codexAdapter = createCodexAdapter({
      enabled: true,
      name: 'Codex',
      qq: '',
      wsUrl: '',
      accessToken: '',
      snowlumaConfigPath: '',
      defaultCwd: 'C:\\repo',
      sandbox: 'workspace-write',
      model: 'gpt-6.3-astra',
      effort: 'high',
      codexBin: '',
      timeoutMs: 60000,
      idleTimeoutMs: 60000,
      allowGroups: false,
    });
    assert.deepEqual(codexAdapter.normalizeMode('full'), { ok: true, value: 'danger-full-access' });
  });

  it('aborts silently hung process when idleTimeoutMs expires', async () => {
    const start = Date.now();
    const res = await spawnProcess({
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000)'],
      cwd: process.cwd(),
      idleTimeoutMs: 150,
    });
    const elapsed = Date.now() - start;
    assert.equal(res.idleTimedOut, true);
    assert.ok(elapsed < 2500);
  });

  it('parses real codex 0.177.4 JSONL events', () => {
    const parsed = parseCodexJsonl([
      'WARNING: noise line',
      '{"type":"thread.started","thread_id":"01a28490-d5d9-7983-9b8f-b0d9673c795c"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"OK"}}',
      '{"type":"error","message":"minor warning"}',
      '{"type":"turn.failed","error":{"message":"quota limit"}}',
    ]);
    assert.equal(parsed.sessionId, '01a28490-d5d9-7983-9b8f-b0d9673c795c');
    assert.deepEqual(parsed.messages, ['OK']);
    assert.deepEqual(parsed.errors, ['minor warning', 'quota limit']);
  });

  it('builds agy args and parses JSON/text output', () => {
    const args = buildAgyArgs({
      mode: 'auto',
      model: 'gemini-4-neon',
      sessionId: 'conv-123',
      outputFormat: 'json',
      prompt: '你好呀',
    });
    assert.deepEqual(args, [
      '--mode',
      'auto',
      '--output-format',
      'json',
      '--conversation',
      'conv-123',
      '--model',
      'gemini-4-neon',
      '-p',
      '你好呀',
    ]);

    const fullArgs = buildAgyArgs({
      mode: 'full',
      sessionId: 'conv-123',
      outputFormat: 'json',
      prompt: 'hi',
    });
    assert.deepEqual(fullArgs, [
      '--dangerously-skip-permissions',
      '--output-format',
      'json',
      '--conversation',
      'conv-123',
      '-p',
      'hi',
    ]);

    const agyAdapter = createAgyAdapter({
      enabled: true,
      name: 'AGY',
      qq: '',
      wsUrl: '',
      accessToken: '',
      snowlumaConfigPath: '',
      defaultCwd: 'C:\\repo',
      mode: 'auto',
      model: '',
      agyBin: '',
      timeoutMs: 60000,
      allowGroups: false,
    });
    assert.deepEqual(agyAdapter.normalizeMode('full'), { ok: true, value: 'full' });

    const promptWithImg = buildAgyPrompt('看看这张图', ['C:\\cache\\a.png']);
    assert.match(promptWithImg, /read_file/);
    assert.match(promptWithImg, /C:\\cache\\a\.png/);

    const parsedJson = parseAgyOutput(
      '{"conversation_id":"53d0234e-d584-45d4-a553-3b74c950e469","status":"SUCCESS","response":"OK\\n"}',
    );
    assert.equal(parsedJson.sessionId, '53d0234e-d584-45d4-a553-3b74c950e469');
    assert.equal(parsedJson.reply, 'OK');

    const parsedText = parseAgyOutput('直接文本回复');
    assert.equal(parsedText.sessionId, null);
    assert.equal(parsedText.reply, '直接文本回复');
  });
});

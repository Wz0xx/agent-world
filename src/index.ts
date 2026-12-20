import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentAdapter, AgentId, MeetingMemberId } from './core/types.ts';
import { loadConfig, validateConfigForRun } from './core/config.ts';
import { createAgentRunner } from './core/agent-runner.ts';
import { createAgyAdapter } from './adapters/agy.ts';
import { createCodexAdapter } from './adapters/codex.ts';
import { createDshMemberAdapter, createLocalMemberAdapter } from './meeting/adapters/index.ts';
import { createMeetingModerator, type MeetingModerator } from './meeting/moderator.ts';
import type { LocalMemberId, MeetingMemberAdapter } from './meeting/types.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BASE_DIR = resolve(__dirname, '..');

function parseCliArgs(argv: string[]): { only: AgentId | null; configPath?: string; check: boolean } {
  let only: AgentId | null = null;
  let configPath: string | undefined;
  let check = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--check') {
      check = true;
    } else if (arg === '--only' && argv[i + 1]) {
      const val = argv[i + 1]!.toLowerCase();
      if (val === 'agy' || val === 'codex') only = val;
      i += 1;
    } else if (arg === '--config' && argv[i + 1]) {
      configPath = argv[i + 1]!;
      i += 1;
    }
  }

  return { only, ...(configPath ? { configPath } : {}), check };
}

async function runCheck(selected: AgentId[], configPath?: string): Promise<void> {
  const loaded = loadConfig({ baseDir: BASE_DIR, ...(configPath ? { configPath } : {}) });
  console.log(`配置文件: ${loaded.path} (${loaded.exists ? '已找到' : '未找到，使用默认模板'})`);

  const adapters: Record<AgentId, AgentAdapter> = {
    agy: createAgyAdapter(loaded.config.agents.agy),
    codex: createCodexAdapter(loaded.config.agents.codex),
  };

  for (const id of selected) {
    const adapter = adapters[id];
    const bin = await adapter.resolveBinary();
    const ver = bin ? await adapter.getBinaryVersion(bin) : null;
    const cfg = loaded.config.agents[id];
    console.log(
      `[${id}] enabled=${cfg.enabled} | binary=${bin ?? '(未找到)'}${ver ? ` (${ver})` : ''} | wsUrl=${cfg.wsUrl || '(未填)'} | qq=${cfg.qq || '(未填)'}`,
    );
  }

  const issues = validateConfigForRun(loaded.config, selected);
  if (loaded.config.meeting) {
    const m = loaded.config.meeting;
    console.log(`[meeting] enabled=${m.enabled} | groupId=${m.groupId || '(未填)'} | dsh=${m.members.dsh.enabled ? (m.members.dsh.qq || '(未填QQ)') : 'disabled'}`);
  }
  if (issues.length > 0) {
    console.log('\n待补全配置项（填好 config.local.json 后即可启动）:');
    for (const issue of issues) {
      console.log(`  - ${issue}`);
    }
  } else {
    console.log('\n配置检查通过，可以直接启动！');
  }
}

async function main(): Promise<void> {
  const cli = parseCliArgs(process.argv.slice(2));
  const selected: AgentId[] = cli.only ? [cli.only] : ['agy', 'codex'];

  if (cli.check) {
    await runCheck(selected, cli.configPath);
    return;
  }

  const loaded = loadConfig({ baseDir: BASE_DIR, ...(cli.configPath ? { configPath: cli.configPath } : {}) });
  if (!loaded.exists) {
    console.error(`未找到配置文件 ${loaded.path}，请先复制 config.example.json 为 config.local.json 并填写。`);
    process.exitCode = 1;
    return;
  }

  const issues = validateConfigForRun(loaded.config, selected);
  if (loaded.config.meeting) {
    const m = loaded.config.meeting;
    console.log(`[meeting] enabled=${m.enabled} | groupId=${m.groupId || '(未填)'} | dsh=${m.members.dsh.enabled ? (m.members.dsh.qq || '(未填QQ)') : 'disabled'}`);
  }
  if (issues.length > 0) {
    console.error('配置校验未通过:');
    for (const issue of issues) console.error(`  - ${issue}`);
    process.exitCode = 1;
    return;
  }

  const runners: Array<ReturnType<typeof createAgentRunner>> = [];

  for (const id of selected) {
    if (id === 'agy' && loaded.config.agents.agy.enabled) {
      const cfg = loaded.config.agents.agy;
      runners.push(
        createAgentRunner({
          id: 'agy',
          baseDir: BASE_DIR,
          appConfig: loaded.config,
          adapter: createAgyAdapter(cfg),
          wsUrl: cfg.wsUrl,
          ...(cfg.accessToken ? { accessToken: cfg.accessToken } : {}),
          allowGroups: cfg.allowGroups,
          defaults: { cwd: cfg.defaultCwd, mode: cfg.mode, model: cfg.model, effort: '' },
        }),
      );
    } else if (id === 'codex' && loaded.config.agents.codex.enabled) {
      const cfg = loaded.config.agents.codex;
      runners.push(
        createAgentRunner({
          id: 'codex',
          baseDir: BASE_DIR,
          appConfig: loaded.config,
          adapter: createCodexAdapter(cfg),
          wsUrl: cfg.wsUrl,
          ...(cfg.accessToken ? { accessToken: cfg.accessToken } : {}),
          allowGroups: cfg.allowGroups,
          defaults: { cwd: cfg.defaultCwd, mode: cfg.sandbox, model: cfg.model, effort: cfg.effort },
        }),
      );
    }
  }

  if (runners.length === 0) {
    console.error('没有启用的 Agent，请检查 config.local.json 中的 enabled 配置。');
    process.exitCode = 1;
    return;
  }

  let meetingModerator: MeetingModerator | null = null;
  const meetingCfg = loaded.config.meeting;
  if (meetingCfg?.enabled && meetingCfg.groupId.trim()) {
    const runnerMap = new Map<LocalMemberId, (typeof runners)[number]>();
    for (const r of runners) {
      runnerMap.set(r.id as LocalMemberId, r);
    }

    const adapters: Partial<Record<MeetingMemberId, MeetingMemberAdapter>> = {};
    for (const [id, runner] of runnerMap.entries()) {
      adapters[id] = createLocalMemberAdapter({
        runner: {
          id,
          name: runner.name,
          enqueueMeetingTurn: runner.enqueueMeetingTurn,
        },
        displayName: meetingCfg.members[id].name || runner.name,
      });
    }

    if (meetingCfg.members.dsh.enabled && meetingCfg.members.dsh.qq.trim()) {
      adapters.dsh = createDshMemberAdapter({
        appConfig: loaded.config,
        sendGroupEnvelope: async (envelope) => {
          const sender = runnerMap.get('agy') ?? runnerMap.get('codex');
          if (sender) await sender.sendGroupEnvelope(envelope);
        },
      });
    }

    meetingModerator = createMeetingModerator({
      ...(process.env.AGENT_WORLD_DEVLOOP === 'offline' ? {devLoopMode:'offline' as const} : {}),
      baseDir: BASE_DIR,
      appConfig: loaded.config,
      adapters,
      sendGroupEnvelope: async (botId, envelope) => {
        const runner = runnerMap.get(botId);
        if (runner) await runner.sendGroupEnvelope(envelope);
      },
      cancelLocalGroupOutbox: (botId) => {
        if (botId) {
          runnerMap.get(botId)?.cancelGroupOutbox();
        } else {
          for (const r of runnerMap.values()) r.cancelGroupOutbox();
        }
      },
    });

    for (const r of runners) {
      r.attachMeetingModerator(meetingModerator);
    }
  }

  const pidFiles: string[] = [];
  for (const r of runners) {
    const pidDir = join(BASE_DIR, 'state', r.id);
    const pidFile = join(pidDir, 'bridge.pid');
    mkdirSync(pidDir, { recursive: true });
    writeFileSync(pidFile, String(process.pid), 'utf8');
    pidFiles.push(pidFile);
  }

  const shutdown = () => {
    console.log('\n正在关闭 agent-world...');
    meetingModerator?.dispose();
    for (const r of runners) r.stop();
    for (const f of pidFiles) {
      try {
        rmSync(f, { force: true });
      } catch {
        // ignore cleanup error
      }
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await Promise.all(
    runners.map((r) =>
      r.start().catch((err) => {
        console.error(`[${r.id}] 初始连接失败（将自动重连）:`, err instanceof Error ? err.message : String(err));
      }),
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

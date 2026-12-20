import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/core/config.ts';

describe('snowluma config resolution', () => {
  it('resolves wsUrl and accessToken from SnowLuma v2.4.2 networks.wsServers object and array', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-cfg-'));
    try {
      const snowlumaObjFile = join(dir, 'onebot_obj.json');
      writeFileSync(
        snowlumaObjFile,
        JSON.stringify({
          networks: {
            wsServers: {
              name: 'ws-default',
              host: '127.0.0.1',
              port: 3001,
              path: '/',
              accessToken: 'secret-obj-token',
            },
          },
        }),
        'utf8',
      );

      const snowlumaArrFile = join(dir, 'onebot_arr.json');
      writeFileSync(
        snowlumaArrFile,
        JSON.stringify({
          networks: {
            wsServers: [
              {
                name: 'ws-arr',
                host: '0.0.0.0',
                port: 3002,
                path: '/onebot',
                token: 'secret-arr-token',
              },
            ],
          },
        }),
        'utf8',
      );

      const cfgFile = join(dir, 'config.local.json');
      writeFileSync(
        cfgFile,
        JSON.stringify({
          ownerQQ: '123456',
          agents: {
            agy: {
              wsUrl: '',
              accessToken: '',
              snowlumaConfigPath: snowlumaObjFile,
              defaultCwd: dir,
            },
            codex: {
              wsUrl: '',
              accessToken: '',
              snowlumaConfigPath: snowlumaArrFile,
              defaultCwd: dir,
            },
          },
        }),
        'utf8',
      );

      const loaded = loadConfig({ baseDir: dir, configPath: cfgFile });
      assert.equal(loaded.config.agents.agy.wsUrl, 'ws://127.0.0.1:3001');
      assert.equal(loaded.config.agents.agy.accessToken, 'secret-obj-token');
      assert.equal(loaded.config.agents.codex.wsUrl, 'ws://127.0.0.1:3002/onebot');
      assert.equal(loaded.config.agents.codex.accessToken, 'secret-arr-token');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

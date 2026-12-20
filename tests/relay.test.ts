import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeJsonFile } from '../src/core/state.ts';
import {
  drainOutboxRequests,
  enqueueDesktopInbox,
  getRelayDir,
  hasDesktopInboxItem,
  isDesktopDirectActive,
  isPrivacyModeEnabled,
  removeDesktopInboxItem,
  setPrivacyMode,
  writePrivateMessageFile,
} from '../src/core/relay.ts';

describe('desktop main conversation relay', () => {
  it('checks heartbeat freshness and enabled state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-relay-'));
    try {
      const relayDir = getRelayDir(dir, 'agy');
      assert.equal(isDesktopDirectActive(relayDir), false);

      writeJsonFile(join(relayDir, 'desktop-heartbeat.json'), {
        enabled: true,
        clientId: 'pane-1',
        updatedAt: 1000,
      });
      assert.equal(isDesktopDirectActive(relayDir, 8000, 5000), true);
      assert.equal(isDesktopDirectActive(relayDir, 8000, 12000), false);

      writeJsonFile(join(relayDir, 'desktop-heartbeat.json'), {
        enabled: false,
        clientId: 'pane-1',
        updatedAt: 5000,
      });
      assert.equal(isDesktopDirectActive(relayDir, 8000, 6000), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enqueues, checks, removes inbox items and drains outbox requests', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-relay-q-'));
    try {
      const relayDir = getRelayDir(dir, 'agy');
      enqueueDesktopInbox(relayDir, {
        id: 'm-1',
        receivedAt: 1234,
        prompt: 'hello',
        images: [],
      });
      assert.equal(hasDesktopInboxItem(relayDir, 'm-1'), true);
      assert.equal(removeDesktopInboxItem(relayDir, 'm-1'), true);
      assert.equal(hasDesktopInboxItem(relayDir, 'm-1'), false);

      writeJsonFile(join(relayDir, 'outbox-requests.json'), [
        { id: 'o-1', text: 'reply 1', createdAt: 100 },
        { id: 'o-2', text: '  ', createdAt: 101 },
      ]);
      const drained = drainOutboxRequests(relayDir);
      assert.equal(drained.length, 1);
      assert.equal(drained[0]?.text, 'reply 1');
      assert.deepEqual(drainOutboxRequests(relayDir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('toggles privacy mode and writes pruned private message files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aw-relay-priv-'));
    try {
      const relayDir = getRelayDir(dir, 'agy');
      assert.equal(isPrivacyModeEnabled(relayDir), false);

      setPrivacyMode(relayDir, true);
      assert.equal(isPrivacyModeEnabled(relayDir), true);

      setPrivacyMode(relayDir, false);
      assert.equal(isPrivacyModeEnabled(relayDir), false);

      const f1 = writePrivateMessageFile(relayDir, 'msg-1', 'secret-1', 2);
      assert.equal(existsSync(f1), true);
      assert.equal(readFileSync(f1, 'utf8'), 'secret-1');

      const f2 = writePrivateMessageFile(relayDir, 'msg-2', 'secret-2', 2);
      const f3 = writePrivateMessageFile(relayDir, 'msg-3', 'secret-3', 2);
      assert.equal(existsSync(f2), true);
      assert.equal(existsSync(f3), true);
      assert.equal(existsSync(f1), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

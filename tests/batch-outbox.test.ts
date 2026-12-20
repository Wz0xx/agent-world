import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createBatcher } from '../src/core/batch.ts';
import { createOutbox, extractMediaDirectives, splitReplyChunks } from '../src/core/outbox.ts';

describe('batch and outbox', () => {
  it('merges rapid messages within quietMs and flushes once', async () => {
    const flushed: string[][] = [];
    const batcher = createBatcher<string>({
      quietMs: () => 40,
      maxMs: 200,
      flush: (_key, items) => flushed.push(items),
    });

    batcher.add('u1', '第一句');
    await new Promise((r) => setTimeout(r, 15));
    batcher.add('u1', '第二句');
    await new Promise((r) => setTimeout(r, 70));

    assert.equal(flushed.length, 1);
    assert.deepEqual(flushed[0], ['第一句', '第二句']);
    batcher.clear();
  });

  it('splits long replies by paragraphs and maxChars', () => {
    const text = '第一段\n\n第二段内容很长'.padEnd(35, '啊');
    const chunks = splitReplyChunks(text, 20);
    assert.ok(chunks.length >= 2);
    assert.equal(chunks[0], '第一段');
    assert.ok(chunks.every((c) => c.length <= 20));
  });

  it('queues retryable failures in outbox and flushes later', async () => {
    let attempts = 0;
    const sent: string[] = [];
    const outbox = createOutbox<string>({
      intervalMs: 30,
      send: async (item) => {
        attempts += 1;
        if (attempts === 1) throw new Error('temporary disconnect');
        sent.push(item);
      },
      dropped: () => {},
    });

    outbox.start();
    const immediate = await outbox.send('hello');
    assert.equal(immediate, false);
    assert.equal(outbox.size, 1);

    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(sent, ['hello']);
    assert.equal(outbox.size, 0);
    outbox.stop();
  });

  it('extracts [[file:...]] and [[img:...]] directives and cleans text', () => {
    const res = extractMediaDirectives('发给你啦\n\n[[file:C:\\tmp\\demo.zip]]\n[[img:C:\\tmp\\pic.png]]\n\n请查收');
    assert.equal(res.text, '发给你啦\n\n请查收');
    assert.deepEqual(res.files, ['C:\\tmp\\demo.zip']);
    assert.deepEqual(res.images, ['C:\\tmp\\pic.png']);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPrivateTextSegments,
  escapeOutgoingText,
  extractImageSegments,
  extractReplyId,
  normalizeMessageEvent,
  parseSegments,
  segmentsToText,
} from '../src/core/onebot-codec.ts';

describe('onebot-codec', () => {
  it('parses CQ text, entities, image, and reply segments', () => {
    const raw = '[CQ:reply,id=42]hello [CQ:image,file=abc.png,url=https://example.com/a.png] &amp;&#91;ok&#93;';
    const segs = parseSegments(raw);
    assert.equal(segs.length, 4);
    assert.equal(segs[0]?.type, 'reply');
    assert.equal(segs[1]?.type, 'text');
    assert.equal(segs[2]?.type, 'image');
    assert.equal(segs[3]?.type, 'text');
    assert.equal(segs[3]?.data.text, ' &[ok]');
    assert.equal(extractReplyId(segs), '42');
    assert.deepEqual(extractImageSegments(segs), [{ file: 'abc.png', url: 'https://example.com/a.png' }]);
  });

  it('escapes outgoing [CQ: tags', () => {
    assert.equal(escapeOutgoingText('test [CQ:at,qq=123]'), 'test [CQ：at,qq=123]');
    const built = buildPrivateTextSegments('[CQ:face,id=1]');
    assert.deepEqual(built, [{ type: 'text', data: { text: '[CQ：face,id=1]' } }]);
  });

  it('normalizes private and group message events', () => {
    const ev = normalizeMessageEvent({
      post_type: 'message',
      message_type: 'private',
      user_id: 10001,
      self_id: 20002,
      message_id: 999,
      time: 1700000000,
      message: [{ type: 'text', data: { text: '你好' } }, { type: 'image', data: { file: 'x.jpg' } }],
      sender: { user_id: 10001, nickname: '主人' },
    });
    assert.ok(ev);
    assert.equal(ev.kind, 'private');
    assert.equal(ev.userId, '10001');
    assert.equal(ev.selfId, '20002');
    assert.equal(ev.text, '你好[图片]');
    assert.equal(segmentsToText(ev.segments), '你好[图片]');
  });
});

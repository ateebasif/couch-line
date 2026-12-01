import test from 'node:test';
import assert from 'node:assert/strict';
import { checkRoom } from '../src/renderer/roomcheck.js';

// A fake fetch that answers with these statuses in turn (or throws for 'down').
const answers = (...list) => {
  let i = 0;
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    const a = list[Math.min(i++, list.length - 1)];
    if (a === 'down') throw new Error('offline');
    return { status: a };
  };
  fn.calls = calls;
  return fn;
};

test('room check: only a sure answer ends the room', async () => {
  const opts = { gap: 1 };
  assert.equal(await checkRoom('https://x', 's', answers(200), opts), 'ok');
  assert.equal(await checkRoom('https://x', 's', answers(404), opts), 'ended', "host's app says no such room");
  assert.equal(await checkRoom('https://x', 's', answers('down'), opts), 'unreachable');
  for (const s of [502, 503, 504, 521, 522, 523]) {
    assert.equal(await checkRoom('https://x', 's', answers(s), opts), 'unreachable', `${s} is a passing Cloudflare error`);
  }
  // "No tunnel" has to repeat before we believe it.
  const flaky = answers(530, 200);
  assert.equal(await checkRoom('https://x', 's', flaky, opts), 'ok', 'one 530 then fine');
  assert.equal(flaky.calls.length, 2);
  const gone = answers(530, 530, 530);
  assert.equal(await checkRoom('https://x', 's', gone, opts), 'ended', 'tunnel really gone');
  assert.equal(gone.calls.length, 3);
  assert.equal(await checkRoom('https://x', 's', answers(530, 'down'), opts), 'unreachable');
});

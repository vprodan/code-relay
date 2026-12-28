import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retryRequest } from '../src/retry.js';

/** Returns a `send` that fails `failures` times and then succeeds, and counts its calls. */
function flakySend(failures) {
  const send = async () => {
    send.calls += 1;
    if (send.calls <= failures) throw new Error(`failure ${send.calls}`);
    return 'ok';
  };
  send.calls = 0;
  return send;
}

test('returns the first successful result', async () => {
  const send = flakySend(0);
  assert.equal(await retryRequest(send), 'ok');
  assert.equal(send.calls, 1);
});

test('repeats a failed request up to three times', async () => {
  const send = flakySend(3);
  assert.equal(await retryRequest(send), 'ok');
  assert.equal(send.calls, 4);
});

test('throws the last error when every try fails', async () => {
  const send = flakySend(10);
  await assert.rejects(retryRequest(send), /failure 4/);
});

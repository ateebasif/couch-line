import test from 'node:test';
import assert from 'node:assert/strict';
import { isNewer, checkForUpdate, downloadUrl } from '../src/main/updates.js';

test('compares versions as numbers, and ignores ones it can\'t read', () => {
  assert.equal(isNewer('v0.4.0', '0.3.0'), true);
  assert.equal(isNewer('v0.10.0', '0.9.9'), true);
  assert.equal(isNewer('v0.3.0', '0.3.0'), false);
  assert.equal(isNewer('v0.2.9', '0.3.0'), false);
  assert.equal(isNewer('v1.0.0-beta', '0.3.0'), false);
  assert.equal(isNewer(undefined, '0.3.0'), false);
});

test('reports a newer release, and fails clearly when GitHub does', async () => {
  const answer = (status, body) => async () => ({ ok: status === 200, status, json: async () => body });
  assert.deepEqual(await checkForUpdate('0.3.0', { fetchFn: answer(200, { tag_name: 'v0.4.0' }) }), { current: '0.3.0', version: '0.4.0' });
  assert.deepEqual(await checkForUpdate('0.4.0', { fetchFn: answer(200, { tag_name: 'v0.4.0' }) }), { current: '0.4.0', version: null });
  await assert.rejects(checkForUpdate('0.3.0', { fetchFn: answer(403, {}) }), /403/);
  assert.match(downloadUrl('darwin'), /\/releases\/latest\/download\/Couchline-Mac\.dmg$/);
});

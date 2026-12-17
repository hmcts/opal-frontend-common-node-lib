import assert from 'node:assert/strict';
import { test } from 'node:test';
import readSessionTiming from '../../dist/session/session-expiry/read-session-timing.js';

test('persists timing through the store and leaves the Express request snapshot untouched', async (t) => {
  const session = { securityToken: { access_token: 'legacy-fixture' } };
  const set = t.mock.fn((_id, _data, callback) => callback());
  const req = { session, sessionID: 'fixture', sessionStore: { get: (_id, cb) => cb(null, { ...session }), set } };

  const timing = await readSessionTiming(req, 60_000, true, 30_000);

  assert.ok(timing.absoluteExpiresAt);
  assert.ok(timing.testExpiry);
  assert.equal(session.absoluteExpiresAt, undefined);
  assert.equal(session.testExpiry, undefined);
  assert.equal(set.mock.calls[0].arguments[1].absoluteExpiresAt, timing.absoluteExpiresAt);
});

test('does not write timing when logout has removed the session', async (t) => {
  const session = { securityToken: { access_token: 'legacy-fixture' } };
  const set = t.mock.fn();
  const req = { session, sessionID: 'fixture', sessionStore: { get: (_id, cb) => cb(null, null), set } };

  assert.equal(await readSessionTiming(req, 60_000), undefined);
  assert.equal(set.mock.callCount(), 0);
  assert.equal(session.absoluteExpiresAt, undefined);
});

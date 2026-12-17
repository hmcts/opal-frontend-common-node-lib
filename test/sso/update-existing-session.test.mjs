import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RedisStore } from 'connect-redis';
import updateExistingSession, { withSessionWrite } from '../../dist/session/session-storage/update-existing-session.js';

test('Redis renewal compares the stored session and preserves its TTL', async (t) => {
  const original = JSON.stringify({ absoluteExpiresAt: '2030-01-01T00:00:00Z' });
  const get = t.mock.fn(async () => original);
  const evaluate = t.mock.fn(async () => 1);
  const store = new RedisStore({ client: { get, eval: evaluate }, prefix: 'fixture:' });

  const updated = await updateExistingSession(store, 'session-id', (current) => ({
    ...current,
    msalTokenCache: 'renewed-cache-fixture',
  }));

  assert.equal(updated, true);
  assert.deepEqual(get.mock.calls[0].arguments, ['fixture:session-id']);
  const [script, { keys, arguments: args }] = evaluate.mock.calls[0].arguments;
  assert.deepEqual(keys, ['fixture:session-id']);
  assert.equal(args[0], original);
  assert.deepEqual(JSON.parse(args[1]), {
    absoluteExpiresAt: '2030-01-01T00:00:00Z',
    msalTokenCache: 'renewed-cache-fixture',
  });
  assert.match(script, /if not current then return 0 end/);
  assert.match(script, /if current ~= ARGV\[1\] then return -1 end/);
  assert.match(script, /'KEEPTTL'/);
});

test('Redis renewal handles a logout or concurrent change during the conditional write', async (t) => {
  const get = t.mock.fn(async () => '{}');
  const evaluate = t.mock.fn(async () => 0);
  const store = new RedisStore({ client: { get, eval: evaluate } });

  assert.equal(await updateExistingSession(store, 'session-id', (current) => current), false);

  evaluate.mock.mockImplementation(async () => -1);
  await assert.rejects(
    updateExistingSession(store, 'session-id', (current) => current),
    /Session changed during silent renewal/,
  );
});

test('local logout waits for a conditional write already in progress', async () => {
  const writeStarted = Promise.withResolvers();
  const finishWrite = Promise.withResolvers();
  let stored = { msalTokenCache: 'previous-cache-fixture' };
  const store = {
    get(_id, callback) {
      callback(null, stored);
    },
    set(_id, session, callback) {
      writeStarted.resolve();
      void finishWrite.promise.then(() => {
        stored = session;
        callback();
      });
    },
  };
  const renewal = updateExistingSession(store, 'session-id', () => ({ msalTokenCache: 'renewed-cache-fixture' }));
  await writeStarted.promise;
  const logout = withSessionWrite(store, 'session-id', async () => {
    stored = undefined;
  });
  finishWrite.resolve();

  assert.equal(await renewal, true);
  await logout;
  assert.equal(stored, undefined);
});

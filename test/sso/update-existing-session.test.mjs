import assert from 'node:assert/strict';
import { test } from 'node:test';
import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import { isTracingSuppressed } from '@opentelemetry/core';
import { RedisStore } from 'connect-redis';
import updateExistingSession, {
  serializeSessionTouches,
  withSessionWrite,
} from '../../dist/session/session-storage/update-existing-session.js';

test('Redis renewal compares the stored session and preserves its TTL', async (t) => {
  const original = JSON.stringify({ absoluteExpiresAt: '2030-01-01T00:00:00Z' });
  const get = t.mock.fn(async () => original);
  let active = ROOT_CONTEXT;
  context.setGlobalContextManager({
    active: () => active,
    enable() {
      return this;
    },
    disable() {
      return this;
    },
    with(value, fn) {
      const previous = active;
      active = value;
      try {
        return fn();
      } finally {
        active = previous;
      }
    },
  });
  t.after(() => context.disable());
  const evaluate = t.mock.fn(async () => {
    assert.equal(isTracingSuppressed(context.active()), true);
    return 1;
  });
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
    /Session changed repeatedly during conditional update/,
  );
  assert.equal(evaluate.mock.callCount(), 4);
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

test('file-store touch sees the renewed session when it overlaps a write', async (t) => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let persisted = { msalTokenCache: 'previous' };
  const touch = t.mock.fn((_id, _session, callback) => {
    assert.equal(persisted.msalTokenCache, 'renewed');
    callback();
  });
  const store = {
    get: (_id, callback) => callback(null, persisted),
    set(_id, updated, callback) {
      started.resolve();
      void finish.promise.then(() => {
        persisted = updated;
        callback();
      });
    },
    touch,
  };
  serializeSessionTouches(store);

  const renewal = updateExistingSession(store, 'session-id', () => ({ msalTokenCache: 'renewed' }));
  await started.promise;
  const touched = new Promise((resolve, reject) => {
    store.touch('session-id', persisted, (error) => (error ? reject(error) : resolve()));
  });
  assert.equal(touch.mock.callCount(), 0);

  finish.resolve();
  await Promise.all([renewal, touched]);
  assert.equal(touch.mock.callCount(), 1);
});

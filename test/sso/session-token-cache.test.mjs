import assert from 'node:assert/strict';
import { test } from 'node:test';
import { persistSessionTokenCache, restoreSessionTokenCache } from '../../dist/sso/session-token-cache.js';

test('restores the serialized MSAL cache from the server-side session', () => {
  const req = { session: { msalTokenCache: 'serialized-token-cache' } };
  let restoredCache;
  const msalInstance = {
    getTokenCache: () => ({
      deserialize: (cache) => {
        restoredCache = cache;
      },
    }),
  };

  restoreSessionTokenCache(req, msalInstance);

  assert.equal(restoredCache, 'serialized-token-cache');
});

test('persists the serialized MSAL cache in the server-side session', () => {
  const req = { session: {} };
  const msalInstance = {
    getTokenCache: () => ({ serialize: () => 'serialized-token-cache' }),
  };

  persistSessionTokenCache(req, msalInstance);

  assert.equal(req.session.msalTokenCache, 'serialized-token-cache');
});

test('leaves the MSAL cache alone if the session has no serialized cache', (t) => {
  const getTokenCache = t.mock.fn();

  restoreSessionTokenCache({ session: {} }, { getTokenCache });

  assert.equal(getTokenCache.mock.callCount(), 0);
});

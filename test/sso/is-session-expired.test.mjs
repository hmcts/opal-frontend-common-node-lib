import assert from 'node:assert/strict';
import { test } from 'node:test';
import isSessionExpired from '../../dist/session/session-expiry/is-session-expired.js';
import ensureSessionDeadline from '../../dist/session/session-expiry/ensure-session-deadline.js';

test('returns false when an absolute session deadline has not been reached', () => {
  assert.equal(isSessionExpired(new Date(Date.now() + 60_000).toISOString()), false);
});

test('returns true when an absolute session deadline has passed', () => {
  assert.equal(isSessionExpired(new Date(Date.now() - 60_000).toISOString()), true);
});

test('fails closed for an invalid absolute session deadline', () => {
  assert.equal(isSessionExpired('not-a-date'), true);
});

test('does not apply an absolute deadline to legacy sessions without one', () => {
  assert.equal(isSessionExpired(undefined), false);
});

test('initializes a fixed deadline once for an existing authenticated session', () => {
  const session = { securityToken: { access_token: 'test-token' } };
  const beforeInitialization = Date.now();

  const firstDeadline = ensureSessionDeadline(session, 60_000);
  const secondDeadline = ensureSessionDeadline(session, 30_000);

  assert.equal(secondDeadline, firstDeadline);
  assert.ok(Date.parse(firstDeadline) >= beforeInitialization + 60_000);
  assert.ok(Date.parse(firstDeadline) <= Date.now() + 60_000);
});

test('defaults the absolute session deadline to ten hours', () => {
  const session = { securityToken: { access_token: 'test-token' } };
  const beforeInitialization = Date.now();

  const deadline = ensureSessionDeadline(session);

  assert.ok(Date.parse(deadline) >= beforeInitialization + 10 * 60 * 60 * 1000);
  assert.ok(Date.parse(deadline) <= Date.now() + 10 * 60 * 60 * 1000);
});

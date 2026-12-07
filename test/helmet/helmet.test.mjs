import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Helmet } from '../../dist/helmet/index.js';

function createMiddleware(developmentMode = false, enabled = true, strict) {
  const middleware = [];
  new Helmet(developmentMode).enableFor({ use: (handler) => middleware.push(handler) }, enabled, strict);
  return middleware;
}

function requestHeaders(middleware) {
  const headers = new Map();
  const response = {
    locals: {},
    setHeader: (name, value) => headers.set(name.toLowerCase(), value),
    removeHeader: (name) => headers.delete(name.toLowerCase()),
  };
  for (const handler of middleware) {
    let completed = false;
    handler({}, response, (error) => {
      assert.ifError(error);
      completed = true;
    });

    assert.ok(completed);
  }
  const policy = headers.get('content-security-policy');
  const directives = new Map(
    policy?.split(';').map((directive) => {
      const [name, ...sources] = directive.trim().split(/\s+/);
      return [name, sources];
    }),
  );
  return { headers, directives, nonce: response.locals.cspNonce };
}

for (const developmentMode of [false, true]) {
  for (const strict of [undefined, false, true]) {
    const policy = strict === undefined ? 'default' : strict ? 'strict' : 'legacy';
    test(`uses the ${policy} CSP in ${developmentMode ? 'development' : 'production'}`, () => {
      const { directives, nonce } = requestHeaders(createMiddleware(developmentMode, true, strict));

      assert.deepEqual(directives.get('connect-src'), [
        "'self'",
        '*.dynatrace.com',
        '*.launchdarkly.com',
        ...(strict ? [] : ['*.azure.com']),
        '*.applicationinsights.azure.com',
      ]);
      assert.deepEqual(directives.get('default-src'), ["'none'"]);
      assert.deepEqual(directives.get('font-src'), ["'self'", 'data:']);
      assert.deepEqual(directives.get('img-src'), ["'self'"]);
      assert.deepEqual(directives.get('object-src'), ["'self'"]);
      assert.deepEqual(directives.get('script-src'), [
        "'self'",
        '*.dynatrace.com',
        "'sha256-+6WnXIl4mbFTCARd8N3COQmT3bJJmo32N8q8ZSQAIcU='",
        ...(developmentMode ? ["'unsafe-eval'"] : []),
      ]);

      if (strict) {
        assert.match(nonce, /^[A-Za-z0-9+/]{43}=$/);
        assert.deepEqual(directives.get('style-src'), ["'self'", `'nonce-${nonce}'`]);
        assert.deepEqual(directives.get('style-src-attr'), ["'none'"]);
        assert.deepEqual(directives.get('script-src-attr'), ["'none'"]);
      } else {
        assert.equal(nonce, undefined);
        assert.deepEqual(directives.get('style-src'), ["'self'", "'unsafe-inline'"]);
        assert.equal(directives.has('style-src-attr'), false);
        assert.deepEqual(directives.get('script-src-attr'), ["'unsafe-inline'"]);
      }
    });
  }
}

test('generates an independent nonce for every response through the same middleware', () => {
  const middleware = createMiddleware(false, true, true);
  const first = requestHeaders(middleware);
  const second = requestHeaders(middleware);
  assert.notEqual(first.nonce, second.nonce);
  assert.ok(!second.headers.get('content-security-policy').includes(first.nonce));
});

for (const strict of [false, true]) {
  test(`does not install security middleware when disabled with strict=${strict}`, () => {
    const middleware = createMiddleware(false, false, strict);
    assert.equal(middleware.length, 0);
  });
}

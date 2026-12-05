import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Helmet } from '../../dist/helmet/index.js';

function createMiddleware(developmentMode = false, enabled = true) {
  const middleware = [];
  new Helmet(developmentMode).enableFor({ use: (handler) => middleware.push(handler) }, enabled);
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
  test(`allows only nonced inline styles in ${developmentMode ? 'development' : 'production'}`, () => {
    const { directives, nonce } = requestHeaders(createMiddleware(developmentMode));

    assert.match(nonce, /^[A-Za-z0-9+/]{43}=$/);
    assert.deepEqual(directives.get('style-src'), ["'self'", `'nonce-${nonce}'`]);
    assert.deepEqual(directives.get('style-src-attr'), ["'none'"]);
    assert.deepEqual(directives.get('script-src-attr'), ["'none'"]);
    assert.ok(directives.get('script-src').includes("'self'"));
    assert.ok(!directives.get('script-src').includes("'unsafe-inline'"));
    assert.equal(directives.get('script-src').includes("'unsafe-eval'"), developmentMode);
  });
}

test('generates an independent nonce for every response through the same middleware', () => {
  const middleware = createMiddleware();
  const first = requestHeaders(middleware);
  const second = requestHeaders(middleware);
  assert.notEqual(first.nonce, second.nonce);
  assert.ok(!second.headers.get('content-security-policy').includes(first.nonce));
});

test('does not install security middleware when disabled', () => {
  const middleware = createMiddleware(false, false);
  assert.equal(middleware.length, 0);
});

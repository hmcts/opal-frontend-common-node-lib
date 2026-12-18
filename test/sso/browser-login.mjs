import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, createPublicKey, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { CSRFToken } from '../../dist/csrf-token/index.js';
import { Helmet } from '../../dist/helmet/index.js';
import opalApiProxy from '../../dist/proxy/opal-api-proxy/index.js';
import { Routes } from '../../dist/routes/index.js';
import SessionStorage from '../../dist/session/session-storage/index.js';
import { loginRedirect } from '../../dist/sso/renewable-session.js';
import { identityProvider } from './fixtures.mjs';
import { apiPath, authPath, digest, listen, options } from './server.mjs';

const prefix = '/prefix';

async function browser(t) {
  if (!process.env.CHROME_BIN) throw new Error('Set CHROME_BIN to a local Chrome executable');
  const dir = mkdtempSync(join(tmpdir(), 'opal-sso-'));
  let chrome;
  t.after(async () => {
    if (chrome?.kill()) await once(chrome, 'exit');
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const keyFile = join(dir, 'key.pem');
  const cert = execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', keyFile, '-subj', '/CN=opal.test'],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  const key = readFileSync(keyFile);
  const spki = createPublicKey(key).export({ type: 'spki', format: 'der' });
  const pin = createHash('sha256').update(spki).digest('base64');
  const server = createServer({ cert, key });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const port = server.address().port;
  const opal = 'https://opal.test:' + port + prefix;
  const external = 'https://external.test:' + port;

  const done = Promise.withResolvers();
  // Keep both the public prefix and the real MSAL redirect URL in the browser.
  // Only this certificate is pinned. Everything else fails DNS resolution.
  function visit(handler) {
    server.on('request', (req, res) => {
      try {
        handler(req, res, done.resolve);
      } catch (error) {
        res.end();
        done.reject(error);
      }
    });
    chrome = spawn(
      process.env.CHROME_BIN,
      [
        '--headless',
        '--disable-background-networking',
        // Exercise the default-Lax behaviour without Chrome's two-minute grace period for newly set cookies.
        '--enable-features=SameSiteDefaultChecksMethodRigorously',
        '--disable-sync',
        '--no-first-run',
        '--no-default-browser-check',
        '--no-proxy-server',
        '--user-data-dir=' + dir,
        '--ignore-certificate-errors-spki-list=' + pin,
        `--host-resolver-rules=MAP *.test 127.0.0.1, MAP login.microsoftonline.com 127.0.0.1:${port}, MAP * ~NOTFOUND`,
        opal + '/seed',
      ],
      { stdio: 'ignore' },
    );
    chrome.once('error', done.reject);
    chrome.once('exit', () => done.reject(new Error('Chrome closed before the callback completed')));
    return done.promise;
  }
  return { opal, external, visit };
}

async function instance(t, { config, target, session, csrf, keys }) {
  const app = express();
  new Helmet(false).enableFor(app, true);
  new SessionStorage().enableFor(app, session);
  const redis = app.locals.redisClient;
  t.after(async () => {
    if (keys.size && redis.isOpen) await redis.del([...keys]);
    redis.destroy();
  });
  if (!redis.isReady) await once(redis, 'ready');
  new CSRFToken().enableFor(app, csrf.secret, 'csrf', csrf.sameSite, true);
  app.use((req, res, next) => {
    keys.add('sess:' + req.sessionID);
    if (req.path === '/start') app.locals.loginKey = 'sess:' + req.sessionID;
    res.on('finish', () => {
      if (req.sessionID) keys.add('sess:' + req.sessionID);
    });
    next();
  });
  app.use('/fines', opalApiProxy(target, false, 2000));
  new Routes().enableFor(options(app, config, target));
  return app;
}

const home = `<script type="module">
  const response = await fetch('${prefix}${authPath}');
  const login = response.headers.get('x-opal-login');
  if (!login || await response.json() !== true) {
    location.href='/failed';
  } else {
    const save = await fetch('${prefix}${apiPath}', {
      method: 'PUT', body: '{}',
      headers: { 'X-Opal-Login': login, 'Content-Type': 'application/json', 'Content-Digest': '${digest('{}')}' }
    });
    location.href = save.ok ? '${prefix}/end' : '/failed';
  }
</script>`;

// Observe the headers at the ingress, before Express can parse or replace the signed cookies.
function observeCookies(secret) {
  const name = 'opal-login-sid-';
  const events = [];
  const issued = [];
  const cleared = [];
  const recovery = [];
  const rolled = [];
  const sidPolicies = [];
  let initialSid;
  function observe(req, res, path) {
    const cookies = (req.headers.cookie ?? '').split('; ');
    const correlation = cookies.some((value) => value.startsWith(name));
    if (correlation) assert.equal(path, prefix + '/finish');
    if (path === prefix + '/start' || path === prefix + '/finish') {
      const sid = cookies.find((value) => value.startsWith('sid='));
      if (sid) assert.ok(sid === initialSid, 'The login must reuse the initial SID');
      events.push({
        request: req.method + ' ' + req.headers['sec-fetch-site'],
        sid: !!sid,
        csrf: cookies.some((value) => value.startsWith('csrf=')),
        correlation,
      });
    }
    res.on('finish', () => {
      for (const field of [res.getHeader('set-cookie') ?? []].flat()) {
        const [cookie, ...flags] = field.split('; ');
        if (cookie.startsWith('sid=')) {
          assert.ok(!flags.some((flag) => /^(?:Max-Age|Expires)=/i.test(flag)));
          if (path === prefix + '/seed' || path === prefix + '/start') initialSid ??= cookie;
          const policy = flags.find((flag) => /^SameSite=/i.test(flag));
          sidPolicies.push(policy?.slice('SameSite='.length).toLowerCase() ?? false);
        }
        if (cookie.startsWith(name)) {
          if (path === prefix + '/finish') {
            cleared.push(cookie.split('=')[0]);
            assert.equal(cookie.slice(cookie.indexOf('=') + 1), '');
            assert.ok(flags.includes('Path=' + prefix + '/finish'));
            assert.ok(flags.some((flag) => flag.startsWith('Expires=') && Date.parse(flag.slice(8)) < Date.now()));
            continue;
          }
          const required = ['Secure', 'HttpOnly', 'SameSite=None', 'Max-Age=600', 'Path=' + prefix + '/finish'];
          const valid = required.every((flag) => flags.includes(flag)) && !flags.some((flag) => /^Domain=/i.test(flag));
          const raw = decodeURIComponent(cookie.slice(cookie.indexOf('=') + 1));
          const signed = raw.startsWith('s:') && cookieParser.signedCookie(raw, secret);
          issued.push({ path, valid, signed: !!signed && signed.startsWith('login.'), name: cookie.split('=')[0] });
        }
        if (path === prefix + authPath && cookie.startsWith('csrf-')) {
          recovery.push(['Secure', 'HttpOnly', 'SameSite=Strict', 'Path=/'].every((flag) => flags.includes(flag)));
        } else if ([authPath, apiPath, '/signed-out'].some((route) => path === prefix + route)) rolled.push(path);
      }
    });
  }

  function verify(t, sameSite, csrfSite, anonymous, recover) {
    t.diagnostic(JSON.stringify(events));
    assert.ok(initialSid);
    assert.deepEqual(sidPolicies, [sameSite, sameSite]);
    const expected = [
      {
        request: 'GET cross-site',
        sid: !anonymous && sameSite !== 'strict',
        csrf: !anonymous && csrfSite === 'lax',
        correlation: false,
      },
    ];
    if (sameSite === 'strict') expected.push({ request: 'GET same-origin', sid: true, csrf: true, correlation: false });
    expected.push({
      request: 'POST cross-site',
      sid: sameSite === 'none',
      csrf: false,
      correlation: sameSite !== 'none',
    });
    assert.deepEqual(events, expected);
    assert.equal(issued.length, sameSite === 'none' ? 0 : 1);
    assert.ok(issued.every((item) => item.path === prefix + '/start' && item.valid && item.signed));
    assert.deepEqual(
      cleared,
      issued.map((item) => item.name),
    );
    assert.deepEqual(recovery, recover ? [true] : []);
    assert.deepEqual(rolled, []);
  }
  return { observe, verify };
}

// Cover both chart policies, Lax, Strict and an omitted SameSite attribute.
for (const [sameSite, csrfSite, anonymous = false, recover = false] of [
  ['none', 'strict'],
  ['none', 'strict', false, true],
  ['none', 'lax'],
  ['lax', 'strict'],
  ['strict', 'strict'],
  [false, 'strict'],
  [false, 'strict', true],
]) {
  const entry = anonymous ? 'anonymous' : 'returning';
  test(
    `Secure SID ${sameSite}, CSRF ${csrfSite}${recover ? ' recovery' : ''} with ${entry} external entry, second-instance callback, first Save and logout`,
    { timeout: 15000 },
    async (t) => {
      const { opal, external, visit } = await browser(t);
      const provider = identityProvider(t);
      const port = Number(process.env.OPAL_TEST_REDIS_PORT);
      if (!Number.isInteger(port) || port < 1)
        throw new Error('Set OPAL_TEST_REDIS_PORT to a disposable loopback Redis');
      const calls = [];
      const target = await listen(t, (req, res) => {
        calls.push([req.method, req.url, req.headers['x-new-login'], !!req.headers.authorization]);
        req.resume();
        res.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      });
      const keys = new Set();
      const settings = {
        target,
        keys,
        config: { ...provider.config, frontendHostname: opal, prefix: 'sid', internalServerErrorPath: '/error' },
        session: {
          prefix: 'sid',
          secret: randomUUID(),
          // A legacy maxAge setting must not make real SSO cookies persistent.
          maxAge: 60_000,
          sameSite,
          secure: true,
          redisEnabled: true,
          redisConnectionString: 'redis://127.0.0.1:' + port,
        },
        csrf: { secret: randomUUID(), sameSite: csrfSite },
      };
      const first = await instance(t, settings);
      const second = await instance(t, settings);
      first.get('/seed', async (req, res) => {
        if (anonymous) return res.send(`<meta http-equiv="refresh" content="0;url=${external}/entry">`);
        // A returning visitor has a live SID and a CSRF cookie from an earlier sign-in.
        const fresh = await req.sessionStore.beginLogin(req.sessionID, req.session, randomUUID());
        req.csrfToken({ overwrite: true });
        loginRedirect(res, external + '/entry', fresh);
      });
      let landed = 0;
      let loggedOut = false;
      const cookies = observeCookies(settings.session.secret);
      await visit((req, res, done) => {
        const { pathname, searchParams } = new URL(req.url, opal);
        cookies.observe(req, res, pathname);
        const html = (page) => res.writeHead(200, { 'Content-Type': 'text/html' }).end(page);
        if (pathname === '/favicon.ico') return res.writeHead(204).end();
        if (pathname === '/entry')
          return html(`<a href="${opal}/start">Enter</a><script>document.querySelector("a").click()</script>`);
        if (pathname.endsWith('/authorize')) {
          assert.equal(searchParams.get('response_mode'), 'form_post');
          assert.ok(searchParams.get('redirect_uri') === opal + '/finish');
          const state = searchParams.get('state');
          assert.ok(state && /^[\w-]+$/.test(state), 'Missing or invalid login state');
          return html(`<form method="post" action="${opal}/finish">
            <input name="code" value="${randomUUID()}"><input name="state" value="${state}">
          </form><script>document.forms[0].submit()</script>`);
        }
        if (pathname.endsWith('/logout')) {
          assert.ok(searchParams.get('post_logout_redirect_uri') === opal + '/signed-out');
          loggedOut = true;
          return res.writeHead(302, { location: opal + '/signed-out' }).end();
        }
        if (pathname === prefix || pathname === prefix + '/') {
          if (++landed === 1) {
            // Simulate losing the primary cookie before the first authentication GET.
            if (recover) res.setHeader('Set-Cookie', 'csrf=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict');
            return html(home);
          }
          assert.ok(loggedOut, 'Unexpected reload');
          return html(`<script type="module">
            const response = await fetch('${prefix}${authPath}');
            location.href = response.status === 401 ? '/done' : '/failed';
          </script>`);
        }
        if (pathname === '/done') {
          done();
          return res.end();
        }
        assert.ok(pathname.startsWith(prefix + '/') && pathname !== prefix + '/error', 'Browser journey failed');

        // Strip only the public ingress prefix. Both instances use the same Redis store and signing secrets.
        req.url = req.url.slice(prefix.length);
        const path = pathname.slice(prefix.length);
        // The recovery cookie is issued by the first instance and verified by the second.
        (path === '/finish' || (recover && path === apiPath) ? second : first)(req, res);
      });
      cookies.verify(t, sameSite, csrfSite, anonymous, recover);
      assert.equal(landed, 2);
      const { redisClient, loginKey } = first.locals;
      for (const key of keys) {
        const [value, ttl] = await redisClient.multi().get(key).pTTL(key).exec();
        if (value === null) continue;
        // Only the original SID may retain a short-lived, credential-free marker after logout.
        assert.ok(key === loginKey && value === JSON.stringify({ loginRetired: true }));
        assert.ok(ttl >= 0 && ttl <= 5000);
      }
      assert.deepEqual(calls, [
        ['GET', '/state', 'true', true],
        ['PUT', '/save', undefined, true],
      ]);
    },
  );
}

# Opal API Proxy Timeout and Retry Contract

`OpalApiProxy` forwards requests from an opal-frontend node server to an upstream API service.
It applies a timeout to the upstream connection, but it never retries a request.
Only the consuming opal-frontend can decide whether replaying its original request is
safe.

## Session checks before dispatch

Mount session and CSRF middleware before the proxy and call `Routes.enableFor`
after mounting the proxy. The proxy looks up the SSO configuration at request
time. With SSO enabled, Node detects a missing login before checking CSRF on
writes. For a live login, CSRF and applicable body digest checks precede silent
renewal. For JSON writes Node rechecks the live session after reading and
validating the body. Multipart uploads keep streaming. When the first chunk
is available, Node checks the live session and completes any renewal before
forwarding the stream.
Logging out can block a request that is still waiting for renewal. It cannot
recall an upload already sent to the API. The proxy checks the bearer immediately
before forwarding and sends each request at most once.

For renewable sessions, successful authentication and user-state reads return
the same `X-Opal-Login` for that login. Writes require a matching value. Reads
must match if they supply one. Access-only SSO sessions receive a 401 with
`X-Opal-Session: sign-in` before dispatch.
Stub mode requires neither MSAL nor a login header.

The proxy ignores client `Authorization` and uses only server-held credentials.
It strips `X-Opal-Login` and `X-Opal-Session` from requests to the API and
responses from it. Only Node can set `X-Opal-Session` on a local `no-store`
failure before dispatch.

| Status | X-Opal-Session | Cause                                         |
| ------ | -------------- | --------------------------------------------- |
| 401    | `sign-in`      | Missing login or interactive sign-in required |
| 401    | `changed`      | Login or identity mismatch                    |
| 503    | `unavailable`  | Temporary session store or provider failure   |

CSRF and digest errors carry no session marker. A downstream 401 also carries
no marker and never triggers renewal or replay.

## Distributed tracing

When the consuming Node server enables `AppInsights`, the SDK continues an
incoming W3C `traceparent` and creates a child span for the proxy's outbound HTTP
dependency. The library also accepts legacy `Request-Id` headers with a W3C-compatible
trace root and sends both headers for the outbound child span. Each header carries
the same trace ID and the new child span ID.

Requests that start on the server, including SSR requests, are correlated from
the active server-side Application Insights request context instead. This makes
the frontend, proxy, and downstream service telemetry part of the same operation
when each service has compatible Application Insights/OpenTelemetry
instrumentation.

## Timeout configuration

`DEFAULT_PROXY_CONFIG.timeoutInMilliseconds` is intentionally `null`. The common node library does not own an
environment-specific proxy timeout value.

Pass the timeout, in milliseconds, as the third argument when creating the
proxy. The consuming application owns this value so it can be configured per
environment.

```ts
const proxyConfiguration: ProxyConfiguration = {
  ...DEFAULT_PROXY_CONFIG,
  opalFinesServiceUrl: config.get('opal-api.opal-fines-service'),
  opalUserServiceUrl: config.get('opal-api.opal-user-service'),
  timeoutInMilliseconds: config.get('opal-api.timeoutInMilliseconds'),
};

if (proxyConfiguration.timeoutInMilliseconds === null) {
  throw new Error('Missing opal-api.timeoutInMilliseconds configuration.');
}

if (proxyConfiguration.opalFinesServiceUrl) {
  app.use(
    '/opal-fines-service',
    OpalApiProxy(proxyConfiguration.opalFinesServiceUrl, ipLoggingEnabled, proxyConfiguration.timeoutInMilliseconds),
  );
}
```

## Error responses

When the upstream service times out or the proxy encounters a recognised
transport failure, the proxy returns the following response:

```json
{
  "title": "Gateway Timeout",
  "status": 504,
  "detail": "The backend service did not respond in time.",
  "retriable": true,
  "operation_id": "<operation-id>"
}
```

Other unexpected proxy failures return `502 Bad Gateway` with
`"retriable": false`.

`retriable` is information for the frontend's error and retry handling. It is
not an instruction to replay every request, and the proxy does not replay any
request automatically.

## Frontend retry example

The optional retry support in `opal-frontend-common-ui-lib` must be registered
by the consuming application. A request then opts in individually. This is
appropriate only after the application has decided that replaying the request
is safe, for example a read-only `GET` request.

```ts
import { provideHttpClient, withInterceptors } from '@angular/common/http';
import { httpRetryInterceptor } from '@hmcts/opal-frontend-common/interceptors/http-retry';

provideHttpClient(withInterceptors([httpRetryInterceptor]));
```

```ts
import { withHttpRetry } from '@hmcts/opal-frontend-common/interceptors/http-retry';

this.http.get('/api/accounts/123', {
  context: withHttpRetry({
    retryCount: 2,
    retryableStatusCodes: [504],
  }),
});
```

Keep automatic retries disabled for writes, including `POST`, `PUT`, `PATCH` and
`DELETE`.

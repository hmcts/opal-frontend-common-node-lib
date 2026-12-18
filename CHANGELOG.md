# Changelog

All notable changes to this package should be documented in this file.

The format is based on Keep a Changelog and this project follows semantic versioning.

## [Unreleased]

### Added
- Add the optional `dynatrace` export for validating an environment-specific script URL and inserting a nonblocking
  script into an SSR document. Existing consumers are unaffected unless they call the helper.

### Changed
- **Breaking SSO migration.** Enable Redis session storage and CSRF before the proxies and register a consistent
  public frontend URL. Pin the login context returned by authentication or user state and send `X-Opal-Login`
  on protected writes. Handle null expiry and the local `X-Opal-Session` failure reasons. Deploy compatible
  consumers and servers together. Real SSO uses browser-session cookies even when `maxAge` is set.
  Store application data separately from the SSO session. Users with access-only sessions must sign in
  again after deployment. Stub login is unchanged.
- Store the serialised MSAL cache in the Express session and renew before dispatch. Bind interactive sign-in to
  single-use state, rotate the session and CSRF cookies together, and revoke locally before Entra logout.
  Strict, Lax and omitted SameSite policies use a signed cookie per login attempt on HTTPS. SameSite=None uses the existing session cookie.
  Same-origin authentication can issue a session-specific recovery cookie if the configured CSRF cookie is missing or stale.
  Check the live login and account for Redis reply time before each User Service request, including retries
  and account changes. Stop disconnected callbacks before replacing an active session. Protect fresh sign-ins
  from delayed anonymous responses after logout and allow interactive recovery from an unreadable MSAL cache.
  HEAD checks on the SSO login and logout entry routes return 204 and leave the session alone.
- Upgrade server monitoring to Application Insights 3.x and require Node.js 24.22.1+ (24.x) or 26.12.1+ (26.x).
- Preserve proxy and SSO operation IDs with Application Insights 3.x. Extended performance metrics are unavailable in the new SDK.
- Omit incoming query strings from HTTP spans and preserve array-form headers on outgoing requests.
- Collect HMCTS application logs and replay locally saved fatal exceptions when monitoring starts again.
- Add `opalFileHandlingServiceUrl` to `ProxyConfiguration` and its defaults, with an initial value of `null`.
  Consumers constructing configuration literals must include this field or spread `DEFAULT_PROXY_CONFIG`.
- _Add entries here for each PR that changes public behavior, exports, or consumer configuration._
- Add operation IDs to `OpalApiProxy` timeout and gateway failure responses so frontend users receive a support error
  code.
- Add safe proxy failure logging for timeout, transport, and upstream gateway `502`, `503`, and `504` responses.
- Normalise upstream gateway `502`, `503`, and `504` responses into OPAL problem JSON where possible, while preserving
  existing OPAL problem responses that already include an `operation_id`.
- Add proxy tests covering operation ID resolution, timeout responses, gateway response normalisation, digest handling,
  and safe logging.
- Treat `EPIPE` broken-pipe proxy failures as retryable gateway timeouts.
- Add a configurable `user-state` route module for returning cached user state from the logged-in session.
- BREAKING: `Routes.enableFor` consumers must provide `userStateConfiguration` when enabling common routes.
- Add a reusable `redis` service for reading JSON object cache entries from the shared session Redis client at
  `app.locals.redisClient`.
- Export Redis cache error classes from the services module.
- Export `REDIS_CLIENT_APP_LOCAL_KEY` from the constants module and use it for session storage, health checks, and Redis
  cache reads.
- Treat Redis setup, read, and invalid-payload failures as user-state cache failures rather than cache misses.
- Remove `redisClientKey` from `UserStateConfiguration`; user-state now always uses the shared session Redis
  client.
- Remove the obsolete generic `opalApiUrl` proxy configuration from `ProxyConfiguration` and default proxy
  config.
- Clear the logged-in user's Redis-backed user-state cache entry during SSO logout.

## Changelog Policy

- Add entries to `## [Unreleased]` for user-visible changes.
- Move entries from `## [Unreleased]` into a versioned section during release.
- Call out breaking changes explicitly with migration notes.
- Mention any `package.json` `exports` changes that affect consumers.

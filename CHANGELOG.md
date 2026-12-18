# Changelog

All notable changes to this package should be documented in this file.

The format is based on Keep a Changelog and this project follows semantic versioning.

## [Unreleased]

### Added
- Add the optional `dynatrace` export for validating an environment-specific script URL and inserting a nonblocking
  script into an SSR document. Existing consumers are unaffected unless they call the helper.

### Changed
- **SSO migration.** SSO now requires Redis. Users whose sessions contain only an access token must sign in
  again after deployment. Stub login is unchanged.
- Store the MSAL cache in the existing Express session and silently renew access tokens before protected requests.
  Renewable sessions return null expiry and warning values. The `X-Opal-Session` response header distinguishes
  required sign-in (401) from temporary unavailability (503).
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

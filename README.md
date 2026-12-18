# OPAL Frontend Common Node Library

[![npm version](https://img.shields.io/npm/v/@hmcts/opal-frontend-common-node)](https://www.npmjs.com/package/@hmcts/opal-frontend-common-node)
[![License](https://img.shields.io/npm/l/@hmcts/opal-frontend-common-node)](https://github.com/hmcts/opal-frontend-common-node-lib/blob/main/LICENSE)
[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=hmcts_opal-frontend-common-node-lib&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=hmcts_opal-frontend-common-node-lib)

This is a shared Node.js library containing common middleware, configurations, and utilities used across OPAL backend services.

## Table of Contents

- [Getting Started](#getting-started)
- [Scripts](#scripts)
- [Build Process](#build-process)
- [Release Checklist](#release-checklist)
- [Linting and Formatting](#linting-and-formatting)
- [Exports](#exports)
- [Using This Library in a Node.js Application](#using-this-library-in-a-nodejs-application)
- [Switching Between Local and Published Versions](#switching-between-local-and-published-versions)

## Getting Started

### Prerequisites

Ensure you have the following installed:

- [Node.js](https://nodejs.org/) (see `engines.node` in [package.json](./package.json))
- [Yarn](https://yarnpkg.com/) v4.x (Berry)
- ESM-compatible consumer setup (`import` syntax). CommonJS `require()` is not supported.

The Application Insights integration test uses the `openssl` command to generate a temporary certificate for local telemetry ingestion.

The SSO tests use a disposable Redis instance on loopback. Set `OPAL_TEST_REDIS_PORT` to its port. The tests write and delete temporary sessions, so use a dedicated instance. One way to run the suite locally is shown below.

```sh
redis_id=$(docker run --rm -d -p 127.0.0.1::6379 redis:8-alpine)
export OPAL_TEST_REDIS_PORT=$(docker port "$redis_id" 6379/tcp | cut -d: -f2)
corepack yarn test
# Optional browser checks use a local Chrome binary, OpenSSL and the compiled library.
CHROME_BIN="$(command -v google-chrome)" LOG_LEVEL=OFF node --test test/sso/browser-login.mjs
docker stop "$redis_id"
```

The browser checks use disposable HTTPS origins, two server instances and a simulated identity provider. On macOS set `CHROME_BIN` to the executable inside the Chrome application bundle.

### Install Dependencies

```bash
yarn
```

## Build Process

Run the following to build the project:

```bash
yarn build
```

The compiled output will be available in the `dist/` folder. It includes runtime JavaScript and generated type declarations based on the TypeScript build configuration.

## Switching Between Local and Published Versions

See [opal-frontend](https://github.com/hmcts/opal-frontend) for how this library is consumed in practice.

Use the `yarn import:local:common-node-lib` and `yarn import:published:common-node-lib` scripts in your consuming project (`opal-frontend`) to switch between local development and the published npm version of the library.

To use a published version of this library during development in another project:

1. In the consuming project, run:
   ```bash
   yarn import:published:common-node-lib
   ```

To use a local version of this library during development in another project:

1. Build and pack this library:

   ```bash
   yarn pack:local
   ```

   This will generate a `.tgz` file (e.g. `hmcts-opal-frontend-common-node-X.Y.Z.tgz`) in the repository root.

2. In your consuming project (e.g. `opal-frontend`), ensure you have set an environment variable pointing to this library repository root (not `dist/`):

   ```bash
   # In your shell config file (.zshrc, .bash_profile, or .bashrc)
   export COMMON_NODE_LIB_PATH="[INSERT PATH TO COMMON NODE LIB REPOSITORY ROOT]"
   ```

3. In the consuming project (e.g. `opal-frontend`), run:

   ```bash
   yarn import:local:common-node-lib
   ```

   This will remove the currently installed version and install the locally packed `.tgz` artifact. Installing the tarball (rather than linking the repository folder directly) ensures the consuming project uses the same publish shape as npm, avoiding TypeScript and export-map resolution issues.

4. To switch back to the published version:

   ```bash
   yarn import:published:common-node-lib
   ```

This setup makes it easy to switch between development and production versions of the shared library.

## Publish the library

Once any changes have been approved and merged into the main branch, you'll need to publish a new version of the library so that it can be consumed by other projects. To do this:

1. Increment the version number in both the library's root `package.json`.
2. Commit and push those changes to the main branch.
3. On GitHub, create a new [release](https://github.com/hmcts/opal-frontend-common-node-lib/releases) and use the updated version number as a tag.
4. When the release workflow completes, the library will be published.

After this new version of the library is published, any consuming application should remove the local or outdated version of the library and then install the published version by running:

    ```bash
    yarn import:published:common-node-lib
    ```

## Release Checklist

Before creating a GitHub release tag:

1. Update `package.json` version to the intended release version.
2. Add a `CHANGELOG.md` entry under `## [Unreleased]` describing user-visible changes.
3. Run:

   ```bash
   yarn build
   npm pack --dry-run
   ```

4. Ensure export map changes are intentional and non-breaking (or include release notes/version bump for breaking changes).
5. Create a GitHub release with a tag matching `package.json` version (`vX.Y.Z` or `X.Y.Z`).

## Linting and Formatting

To lint and check formatting:

```bash
yarn lint
```

There is a custom lint rule for member ordering to ensure members in the code are ordered in the following format:

```json
[
  "private-static-field",
  "protected-static-field",
  "public-static-field",
  "private-instance-field",
  "protected-instance-field",
  "public-instance-field",
  "constructor",
  "private-static-method",
  "protected-static-method",
  "public-static-method",
  "private-instance-method",
  "protected-instance-method",
  "public-instance-method"
]
```

To fix formatting issues automatically:

```bash
yarn prettier:fix
```

## Exports

This library exposes multiple entry points under the `exports` field of `package.json`. Example usage:

```ts
import { CSRFToken } from '@hmcts/opal-frontend-common-node/csrf-token';
import { AppInsights } from '@hmcts/opal-frontend-common-node/app-insights';
import { Helmet } from '@hmcts/opal-frontend-common-node/helmet';
import { LaunchDarkly } from '@hmcts/opal-frontend-common-node/launch-darkly';
import { DEFAULT_PROXY_CONFIG } from '@hmcts/opal-frontend-common-node/constants';
import {
  ExpiryConfiguration,
  ProxyConfiguration,
  RoutesConfiguration,
  SessionStorageConfiguration,
  TransferServerState,
} from '@hmcts/opal-frontend-common-node/interfaces';
```

Refer to the `exports` block in `package.json` for the full list of available modules.

### Application Insights in bundled SSR

When injecting Application Insights v3 in a Webpack or esbuild server bundle, keep `applicationinsights` external so Node.js loads it. Use a default import and pass the SDK to `AppInsights` before starting it.

```ts
import sdk from 'applicationinsights';
import { AppInsights } from '@hmcts/opal-frontend-common-node/app-insights';

const appInsights = new AppInsights(sdk);
```

`AppInsights.enable()` verifies the SDK before setup so it can install its safeguards during initialization. It emits a warning and returns `enabled: false` for namespace objects created by bundlers from `import * as sdk`, adapters, SDKs without the v3 safeguards, and already initialized SDKs. Native Node.js ESM namespace imports are supported.

To reuse a previously started SDK, await `sdk.defaultClient.shutdown()` and call `sdk.dispose()` before passing the module to `AppInsights`.

## Single sign-on

Enable session storage and CSRF before mounting API proxies, then register `Routes`. With `ssoEnabled` set, provide Redis and a consistent public `frontendHostname`, including any public path prefix. Keep distinct origins and signing secrets for separate applications. Use HTTPS and the same session and CSRF secrets on every instance of an application. The existing stub flow continues to work when SSO is disabled.

With SSO enabled, the common Node library owns the Express session. Store application data separately. The session ID and CSRF cookies last for the browser session. Only stub sessions use `SessionStorageConfiguration.maxAge`.

New interactive logins store MSAL's serialised cache in the server-side Express session. Redis readers can access credentials. Restrict access to session data, logs and backups. A protected request can renew an expired access token before dispatch without a browser reload. Renewal still depends on a live browser session, Redis and Entra policy. The login callback and successful authentication GETs issue a single CSRF cookie bound to the session. Verify the session store permits the single-key Lua script to read and limit the TTL with `PTTL` and `PEXPIREAT`.

The SSO routes supply the optional `isLoginCurrent` check on `HandleCheckUserOptions`. This lets a pending sign-in stop before a new User Service request if logout, a newer sign-in or a disconnect intervenes. Existing callers can continue to omit it. HEAD requests to the SSO login and logout entry routes return 204.

**Consumer migration.** Pin the first successful `X-Opal-Login` value for the current page and send it on protected requests. Renewable writes require this header. Their session expiry and warning threshold are both null. Users with access-only SSO sessions must sign in again after deployment, even if their access token is still valid. Deploy compatible servers and clients together and drain older instances before enabling the new flow. See the [SSO flow](src/sso/README.md) and [proxy response contract](src/proxy/opal-api-proxy/README.md).

## Strict option for Content Security Policy

`new Helmet(developmentMode).enableFor(app, enabled, strict)` accepts an optional `strict` boolean that defaults to
`false`, preserving the previous CSP. Pass `true` to require nonces for inline styles, block inline style attributes and
event handlers, and remove `*.azure.com` from `connect-src`. In strict mode, the middleware provides a per-response
nonce in `res.locals.cspNonce` for use in style tags.

## Dynatrace SSR helper

`@hmcts/opal-frontend-common-node/dynatrace` exports `addDynatraceScript(document, { enabled, scriptUrl })` and `getDynatraceScriptUrl(configuration)`. Applications opt in explicitly. The helper accepts a complete HTTPS `.js` URL on a `dynatrace.com` subdomain, escapes it for HTML, and inserts an asynchronous script at the start of `<head>` with `crossorigin="anonymous"`. Disabled, missing, or invalid configuration returns the original document. It does not enable or disable monitoring; applications can add that control separately when needed.

## Commonly Used Commands

The following commands are available in the `package.json`:

- `yarn build`  
  Cleans the `dist/` folder and compiles TypeScript into the publishable `dist/` output.

- `yarn pack:local`  
  Builds the project (via the `prepack` hook), removes old local tarballs, and creates a fresh `.tgz` package that mirrors the published npm artifact. Useful for testing changes in a consuming application.

- `yarn clean`  
  Removes the `dist/` directory.

- `yarn lint`  
  Runs ESLint across the `src/` directory and checks formatting using Prettier.

- `yarn test`
  Builds the library and runs the monitoring, Helmet, proxy and SSO suites against the compiled `dist/` output.

- `yarn prettier`  
  Checks if files are formatted correctly.

- `yarn prettier:fix`  
  Automatically formats the codebase.

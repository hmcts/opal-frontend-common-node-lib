# Browser sign-in and silent renewal

## Before login

Register `SessionStorage` and `CSRFToken` before the API proxies, then call `Routes.enableFor`. Real SSO uses Redis, a public HTTP(S) `frontendHostname` and the configured callback paths. Register the exact public redirect URI with Entra. Include any public path prefix in the hostname value. The origin, including the effective port, identifies the application. Incoming host headers do not select the application.

Use HTTPS in deployed environments. Keep the same cookie names, session secret, CSRF secret and origin across replicas of one application. Separate applications must have distinct origins and signing secrets.

## Interactive sign-in

1. The login route records a random, single-use state, origin and ten-minute deadline in the initiating Express session. Anonymous visits get a signed session ID before leaving the site. Entra receives only the nonce as OAuth state.
2. The configured callback accepts a cross-site form POST. This is the only SSO write exempt from CSRF. The server atomically claims the live state before exchanging a code. Cancellation spends the matched attempt. Fresh MSAL clients isolate credential caches between logins. After looking up cached permissions, the server checks the live claim and the browser connection before accepting a cache hit, sending each User Service lookup or retry, and starting any follow-up account creation or update. The expiry check includes the full round trip for the Redis read, so a reply delayed past the deadline cannot authorise a new request. A superseded, expired or revoked attempt fails at that check.
3. The server saves a new Express session with a fresh ID, an independent login context and version 1 credentials. It keeps the replacement private until the live attempt still matches. A later start or logout wins during a delayed check or save. If Node sees the browser disconnect before retirement, it stops and removes any private replacement it created. A failed callback sends no cookies.
4. Redis replaces the old session contents with a credential-free marker for five seconds. A request that reads the old ID during this interval receives 503 without replacement cookies, even after the winning callback has returned. Redis expires the marker on the original key.

If a browser presents a signed SID after logout, the first sign-in reserves the missing Redis key with the same five-second marker using `SET NX`. An unreadable MSAL cache also requires interactive sign-in. In this case the record still exists. The server can replace it with the marker only if the invalid login and any pending attempt belong to this origin and the stored record still matches the checked snapshot. A live or repaired session, a foreign record or another marker stays untouched.

An overlapping start that loses this comparison or outlasts the five-second window returns 503 without cookies. The window covers issuing the replacement SID. The user still has ten minutes to finish the Entra sign-in.

HEAD requests to the login and logout entry routes return 204 without starting sign-in, touching the session or signing out. Normal GET requests keep their redirects.

Two simultaneous first visits without a shared SID are independent. Their states cannot be interchanged. The server cannot order browser responses already in transit, recall a User Service request already sent or reverse a committed retirement after losing the connection.

## Browser cookies

| Secure session policy    | External entry                              | Cross-site callback                         |
| ------------------------ | ------------------------------------------- | ------------------------------------------- |
| None                     | Existing SID                                | Existing SID, no extra cookie               |
| Lax or omitted (`false`) | Existing SID                                | Signed callback cookie if the SID is absent |
| Strict                   | Same-site navigation before login or logout | Signed callback cookie                      |

Browsers can apply Lax when SameSite is omitted. For that case, Lax and Strict, the server rechecks the live attempt before issuing a signed cookie bound to its initiating ID and nonce. The cookie name includes a digest of that nonce. A delayed response from a previous attempt cannot replace a newer attempt’s cookie, even across logout. The server checks the signature, single-use state, origin and deadline against Redis. A presented session cookie always takes precedence. An empty session prefix uses the Express default `connect.sid`.

The pointer uses the existing session signing secret with a separate purpose. If the host installed a cookie parser first, the sign-in, callback and logout routes parse the original cookies again with the session key. Host cookie keys may differ across replicas. It is host-only, Secure, HttpOnly and SameSite=None, expires after ten minutes and is restricted to the public callback pathname. A successful callback clears its own pointer. Abandoned pointers expire naturally.

Real SSO ignores `SessionStorageConfiguration.maxAge`. The session ID and CSRF cookies are browser-session cookies. The callback issues both before redirecting so the first protected Save can proceed without a reload. The signed callback cookie keeps its own ten-minute limit. Stub sessions retain their existing rolling cookie settings.

If CSRF is missing or stale, a GET to the authentication endpoint with `Sec-Fetch-Site: same-origin` can issue a recovery cookie after checking the live login. Its name includes a digest of that session ID so a delayed recovery cannot overwrite the CSRF cookie of a newer login. The same CSRF library, secret, cookie attributes and session binding apply. A write needs a valid primary or recovery cookie for the current session. Preserve the browser’s Fetch Metadata headers at the proxy.

Only a successful sign-in start or callback can issue a session ID. A late response with an expired or superseded ID cannot overwrite a newer login. Unrelated cookies are unaffected. A Strict continuation sends no session cookie so the browser can present its original ID.

## Protected requests and logout

The common Node library owns the SSO session. Store application data separately. Login records an attempt and creates a new authenticated session on success. Renewal updates credentials atomically. Ordinary Express saves and touches can only extend Redis inactivity expiry for the matching login. They cannot persist application fields, extend a pending-only attempt or recreate a deleted session. Logout revokes the session.

The existing `sess:<sessionId>` JSON contains the serialised MSAL cache, bearer, account, expiry metadata and coordination fields. Keep refresh credentials inside the server-side cache. Cookie signing does not encrypt Redis. Restrict access to Redis and backups and keep credentials out of traces, browser state and logs. The separate `USER_STATE_<sub>` cache holds permissions.

When renewal is due, one owner restores the MSAL cache and calls `acquireTokenSilent()`. Other requests read the winning credentials. Success keeps the same login context. An interactive challenge requires sign-in. Entra policy, browser expiry and Redis retention still apply. See the [proxy contract](../proxy/opal-api-proxy/README.md) for headers, status codes and dispatch rules.

If silent renewal requires sign-in while a new interactive attempt is in progress, Redis keeps only the cookie metadata and the live same-origin attempt. Its deadline is the earlier of the existing Redis expiry and the attempt expiry. The single-key script uses `PTTL` and `PEXPIREAT` to enforce that limit.

Logout requires confirmed deletion of the loaded session, including any pending login, before redirecting to Entra. If Express rejects an unreadable MSAL cache, the server uses the original signed session cookie to check Redis. It deletes the record only if the login is still invalid, the login and any pending attempt belong to this application and the stored record has not changed. An absent session is already signed out. If the record changed, belongs to another application or Redis cannot confirm revocation, logout returns 503 without redirecting so the user can retry.

Permission cleanup is best effort with a two-second budget. The logout return redirects to the configured frontend without clearing cookies or destroying a subsequent login.

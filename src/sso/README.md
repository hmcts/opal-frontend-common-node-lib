# SSO Handlers

This folder contains the core server-side handlers and configuration for **Single Sign-On (SSO)** with Azure AD.

## Files

- **sso-configuration.ts** creates and configures an MSAL `ConfidentialClientApplication` for authenticating against Azure AD.

- **sso-login.ts** initiates the login flow. Uses MSAL to generate an authorization code URL and redirects the user to Azure AD.

- **sso-login-callback.ts** exchanges the authorization code and stores the serialised MSAL cache and access token in the existing Redis session.

- **sso-authenticated.ts** checks whether the user is signed in and renews the access token when needed.

- **sso-logout.ts** revokes the local session before redirecting the user to Azure AD to sign out.

- **sso-logout-callback.ts** redirects the user back to the frontend after logout.

## Silent renewal

Authentication checks, user-state lookups and protected API requests reuse the access token until renewal is due. Node calls `acquireTokenSilent()` on the next request, using the cached account. The renewal margin is the shorter of five minutes or half the token’s remaining lifetime when acquired. An earlier MSAL `refreshOn` takes precedence.

Concurrent requests share one renewal through a Redis lock on `sess:<sessionId>`. Node saves the updated credentials only if the same login still owns the lock. A late renewal cannot restore a logged-out session. See the [proxy response contract](../proxy/opal-api-proxy/README.md) for failure handling.

## Notes

- These handlers are designed to work together to support an Azure AD SSO flow in Express-based Node apps.
- The library manages the SSO session. User state is fetched separately from `opal-user-service`.
- Always ensure `frontendHostname` and callback URIs match those registered in your Azure AD app.

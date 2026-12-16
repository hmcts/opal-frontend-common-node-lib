# SSO Handlers

This folder contains the core server-side handlers and configuration for **Single Sign-On (SSO)** with Azure AD.

## Files

- **sso-configuration.ts**  
  Creates and configures an MSAL `ConfidentialClientApplication` for authenticating against Azure AD.

- **sso-login.ts**  
  Initiates the login flow. Uses MSAL to generate an authorization code URL and redirects the user to Azure AD.

- **sso-login-callback.ts**  
  Handles the login callback. Exchanges the authorization code for an access token, stores it in the session, and redirects to the frontend.

- **sso-authenticated.ts**  
  Provides an endpoint to check whether the session contains a valid, non-expired access token.

- **sso-silent-renew.ts**
  The POST-only `/sso/silent-renew` route attempts `acquireTokenSilent` using the MSAL token cache serialized into the server-side Express session. MSAL manages access and refresh token lifetimes; when silent acquisition requires user interaction, the handler returns `interaction-required` so the frontend can start the normal authorization-code login redirect. The serialized cache contains sensitive token material and must remain in the protected server-side session store; it must never be returned to the browser or logged.

Successful SSO and stub logins set an absolute session deadline using `ExpiryConfiguration.maxSessionLifetimeInMilliseconds`, which defaults to 36,000,000 ms (10 hours). Silent token renewals do not extend it. Existing authenticated sessions without a deadline receive one on their first request after this change. The session expiry endpoint exposes the deadline, authenticated status and user-state checks reject expired sessions, and authenticated API proxy requests are rejected once it passes. The frontend sends the browser through the SSO logout route when the deadline is reached.

- **sso-logout.ts**  
  Redirects the user to the Azure AD logout endpoint, with a post-logout redirect back to the application.

- **sso-logout-callback.ts**  
  Handles the logout callback. Destroys the session, clears the authentication cookie, and redirects to `/`.

## Notes

- These handlers are designed to work together to support an Azure AD SSO flow in Express-based Node apps.
- The server-side session stores the current access token, MSAL account home ID, and serialized MSAL token cache; user state is fetched separately from the `opal-user-service`.
- Always ensure `frontendHostname` and callback URIs match those registered in your Azure AD app.

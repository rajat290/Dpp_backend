# First-party authentication

## Decision and architecture

The platform owns its username/password identity and session lifecycle. No hosted identity provider is required.

The browser receives only an HTTP-only session cookie. Next.js forwards the opaque session token to NestJS as a bearer credential. The API stores only a SHA-256 digest of each session token and resolves the user from PostgreSQL on every authenticated request.

## Implemented API flows

- `POST /api/v1/auth/register`: creates an unverified account and sends a one-time email-verification link. Registration does not issue a session.
- `POST /api/v1/auth/verify-email`: consumes a single-use 30-minute verification token and creates a session.
- `POST /api/v1/auth/resend-verification`: sends a fresh verification link without disclosing whether an account exists.
- `POST /api/v1/auth/login`: requires an active account and verified email; checks password and temporary lockout state.
- `POST /api/v1/auth/password-reset/request`: requests a one-time reset link with a generic response.
- `POST /api/v1/auth/password-reset/complete`: consumes a one-time reset token, updates the password and revokes all sessions.
- `PUT /api/v1/auth/password`: verifies the current password, changes the password and revokes all sessions.
- `GET /api/v1/auth/sessions`: lists the current user's active sessions, marking the current session.
- `DELETE /api/v1/auth/sessions/:sessionId`: revokes a session belonging to the authenticated user.
- `POST /api/v1/auth/logout`: revokes the current session.
- `GET /api/v1/me`: resolves the authenticated principal through the global API guard.

## Passwords, tokens and sessions

- Passwords use Node.js scrypt (N=32768, r=8, p=1, 16-byte random salt, 64-byte derived key); plaintext passwords are never persisted.
- Passwords must be 12–128 characters.
- Session tokens contain 32 random bytes encoded as base64url. Only SHA-256 token hashes are stored.
- Sessions expire after seven days and are revocable server-side.
- Verification and reset tokens contain 32 random bytes, are stored only as SHA-256 hashes, expire after 30 minutes and are single-use.
- Ten consecutive failed password attempts trigger a 15-minute credential lock.
- Login, registration, verification, resend and reset endpoints have separate rate limits.
- Password reset and password change revoke all active sessions.
- Next.js stores session tokens only in an HTTP-only, SameSite=Lax cookie, Secure in production. State-changing browser routes require an exact Origin-to-request-origin match (including scheme and host).
- One-time verification/reset tokens are removed from the visible address bar after the action page loads, and those pages send a `no-referrer` policy.
- Account and credential lookups establish `app.user_id` before accessing RLS-protected `app_users`; the auth tables themselves are deliberately outside tenant RLS so the API can locate a session before establishing identity.
- Workspace access remains independently enforced by active memberships/assignments and database tenant policies.

## Email delivery contract

The API uses a provider-independent HTTP delivery adapter. Configure:
- `APP_BASE_URL`: canonical public application origin (HTTPS in production).
- `EMAIL_DELIVERY_URL`: HTTPS endpoint receiving an authenticated JSON POST.
- `EMAIL_DELIVERY_TOKEN`: bearer token sent to that endpoint.

The endpoint receives `{ "to": "...", "subject": "...", "text": "..." }` and is responsible for delivering the message. In local development only, if no endpoint is configured, the one-time action URL is printed to the API terminal. It is never returned in the HTTP response. Production startup fails fast if email delivery is not configured.

## Database migration

Migration `db/migrations/0009_native_auth.sql` adds credentials, sessions and one-time action tokens. Apply it using the existing migration runner and the migration database role. Do not run the API with a database owner account.

## Automated checks

Backend unit tests cover scrypt hash format, correct-password verification, wrong-password rejection and malformed/unsupported hash rejection. Cloud CI runs frontend build, backend build and backend unit tests.

## Still required before production acceptance

- Expand PostgreSQL integration coverage for lockout edge cases, account suspension, RLS tenant boundaries, session expiry and concurrent one-time-token consumption.
- Confirm the configured email webhook is authenticated, reliable, monitored and does not log or retain one-time tokens unnecessarily.
- Configure a shared rate-limit store and trusted proxy/IP strategy before horizontally scaling the API.
- Set `DPP_API_URL` or `API_INTERNAL_URL` explicitly for the Next.js server in production; local loopback fallback is development-only.
- Complete a security review and production deployment configuration.

Do not describe authentication as production-ready until the database-backed tests and the email delivery integration have been exercised in the target environment.

# Minute authentication API

All endpoints are served by the Fastify backend. JSON errors use
`{ "error": { "code": "…", "message": "…" } }`; messages are safe to show
to users. Unexpected server errors return `500 INTERNAL_ERROR`. OTP verification
never creates a session until the code is accepted.

## Endpoints

| Method and path | Request | Success | Errors |
|---|---|---|---|
| `POST /auth/signup` | `{ "email": string, "password": string }` | `201 { "challengeId": string, "expiresAt": number }` | `400 VALIDATION_ERROR`, `PASSWORD_TOO_SHORT`, `PASSWORD_TOO_LONG`, `PASSWORD_WEAK`, `PASSWORD_BREACHED`; `429 AUTH_RATE_LIMITED`, `OTP_RATE_LIMITED`; `502 EMAIL_SEND_FAILED` |
| `POST /auth/signup/verify` | `{ "challengeId": string, "code": "000000" }` | `200 { "user": { "id": string, "username": string, "email": string } }` and session/device cookies | `400 VALIDATION_ERROR`, `OTP_INVALID`, `OTP_EXPIRED`; `409 OTP_CONSUMED`; `429 OTP_ATTEMPTS_EXCEEDED`; `403 DEVICE_LIMIT_REACHED` |
| `POST /auth/otp/resend` | `{ "challengeId": string }` | `200 { "challengeId": string, "expiresAt": number }` | `400 VALIDATION_ERROR`, `OTP_INVALID`, `OTP_EXPIRED`; `409 OTP_CONSUMED`; `429 OTP_ATTEMPTS_EXCEEDED`, `OTP_COOLDOWN`, `OTP_RATE_LIMITED`; `502 EMAIL_SEND_FAILED` |
| `POST /auth/login` | `{ "identifier": string, "password": string }` where identifier is account email or username | `200 { "challengeId": string }` | `400 VALIDATION_ERROR`; `401 INVALID_CREDENTIALS`; `429 AUTH_RATE_LIMITED`, `OTP_RATE_LIMITED`; `502 EMAIL_SEND_FAILED` |
| `POST /auth/login/verify` | `{ "challengeId": string, "code": "000000" }` | `200 { "user": { "id": string, "username": string, "email": string } }` and session/device cookies | `400 VALIDATION_ERROR`, `OTP_INVALID`, `OTP_EXPIRED`; `409 OTP_CONSUMED`; `429 OTP_ATTEMPTS_EXCEEDED`; `403 DEVICE_LIMIT_REACHED` |
| `POST /auth/delete/request` | Session cookie and `{ "currentPassword": string }` | `200 { "challengeId": string, "expiresAt": number }`; sends a fresh deletion-purpose email OTP | `400 VALIDATION_ERROR`; `401 SESSION_REQUIRED`, `INVALID_CREDENTIALS`; `429 AUTH_RATE_LIMITED`, `OTP_RATE_LIMITED`; `501 NOT_CONFIGURED` for provider-only accounts until OAuth re-authentication exists; `502 EMAIL_SEND_FAILED` |
| `POST /auth/delete/verify` | Session cookie and `{ "challengeId": string, "code": "000000" }` | `200 { "ok": true }`; deletes the account and clears session/device cookies | `400 OTP_INVALID`, `OTP_EXPIRED`; `401 SESSION_REQUIRED`; `409 OTP_CONSUMED`; `429 OTP_ATTEMPTS_EXCEEDED` |
| `POST /auth/logout` | No body | `200 { "ok": true }`; revokes current session and clears cookies | `200` even when already signed out |
| `GET /auth/me` | Session cookie | `200 { "user": { "id": string, "username": string, "email": string } }` | `401 SESSION_REQUIRED`, `SESSION_REVOKED`, `SESSION_EXPIRED` |
| `GET /auth/devices` | Session cookie | `200 { "devices": [{ "deviceId": string, "createdAt": number, "lastSeenAt": number, "current": boolean }] }` | `401 SESSION_REQUIRED`, `SESSION_REVOKED`, `SESSION_EXPIRED` |
| `PATCH /auth/me/username` | `{ "username": string }` and session cookie | `200 { "user": { "id": string, "username": string, "email": string } }` | `400 VALIDATION_ERROR`, `USERNAME_INVALID`; `401 SESSION_REQUIRED`, `SESSION_REVOKED`, `SESSION_EXPIRED`; `409 USERNAME_TAKEN` |
| `GET /auth/oauth/:provider/start` | Provider path: `google` or `github` | `501 NOT_CONFIGURED` if credentials are missing; `400 OAUTH_FAILED` if set but adapter is unavailable | `400 VALIDATION_ERROR`, `OAUTH_FAILED`; `501 NOT_CONFIGURED` |
| `GET /auth/oauth/:provider/callback` | Query `{ "code": string, "state": string }` | `501 NOT_CONFIGURED` if credentials are missing; `400 OAUTH_FAILED` if set but adapter is unavailable | `400 VALIDATION_ERROR`, `OAUTH_FAILED`; `501 NOT_CONFIGURED` |

The `minute_session` cookie is opaque, `HttpOnly`, `SameSite=Lax`, and secure
outside local development. The `minute_device` cookie groups browser tabs as one
device. A challenge id is never accepted as a session credential. Unknown users
and incorrect passwords receive the same `401 INVALID_CREDENTIALS` response.

## Account deletion

Password accounts must be signed in and re-enter their current password before
Minute sends a fresh deletion-purpose OTP to the account email. The re-authentication
request uses the login limiter's rolling 15-minute budget: five requests per account
and ten requests per IP. Account and IP keys are namespaced separately from login.
The deletion OTP
uses the shared ten-minute TTL and email sender, is stored as a challenge-bound
HMAC, is single-use, and allows at most three incorrect attempts. Signup and
login challenge attempt policies are unchanged.

The verify endpoint also requires the original authenticated session. The OTP
must belong to that same user and have purpose `delete`; signup, login, and
password-reset challenges cannot authorize deletion. The generic OTP resend
endpoint also requires the owning session when the challenge purpose is
`delete`. Only the newest deletion challenge remains active for an account.

On success, one SQLite transaction consumes the challenge and deletes the
active user. Existing foreign-key cascades remove credentials, sessions, all
OTP challenges (including reset challenges), and linked OAuth identity rows.
Account-owned OTP, login, and deletion re-authentication rate-limit keys are
removed; IP-based rate limits are not.

Google/GitHub provider re-authentication is not implemented yet. Provider-only
accounts therefore receive `501 NOT_CONFIGURED` from the deletion request until
the shared OAuth adapters are available. Do not treat a configured client ID or
secret alone as a completed provider integration.

There is not yet a separate password-reset-token table or reset-token flow in
the current AUTH implementation. When one is introduced, it must be keyed to
the user and removed as part of account deletion (prefer a user foreign key with
`ON DELETE CASCADE`).

## OTP entry and autofill

Use one input, not six separate boxes:

```html
<input type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6">
```

Never block paste. Codes expire after ten minutes, allow five failed attempts,
are single-use, and can be resent after the configured cooldown. Always provide
manual entry and show the expiry/resend state.

| Platform | Expected behavior |
|---|---|
| iPhone/iPad, Safari, iOS 17+ with Apple Mail | Email code suggestion supported where available |
| Mac, Safari, macOS Sonoma+ with Apple Mail | Email code suggestion supported where available |
| iOS 16 or earlier | Manual entry |
| iOS with another mail app | Treat as manual entry |
| Android/Chrome | Best effort, depending on mail notification and keyboard suggestions |
| Windows/Linux desktop | Manual entry; paste or password manager may help |
| WebOTP API | Do not use; it is for SMS codes |

Email must include plain-text and HTML parts with the code on its own line. Do
not promise autofill on every device; verify it on real devices before making
stronger product claims.

## Auth screen UI contract

- White `#ffffff` background, defined through `--background: #ffffff`; light
  theme only.
- Self-host Minecraftia after confirming its license permits bundling. Use
  `"Minecraftia", ui-monospace, monospace`; use whole-number size multiples and
  check code digits on mobile and desktop.
- Dots Engine is only for dot-matrix loaders, progress indicators, and status
  marks. Use ordinary accessible HTML inputs, buttons, and forms.
- Text contrast must be at least 4.5:1. Keep copy short; never put long text in
  the pixel font.
- Show the password requirements and breach rejection during signup. The
  progress meter reflects the three password-rule checks; submission stays
  disabled until all pass.
- Show the notice: “Your Minute account email will later be used to sign you in
  to Slack and Discord and to link your existing channels. Nothing is linked
  yet, and your current Slack and Discord access is unchanged.”

## Username editing and OAuth placeholders

Username changes require a valid current session. Names are trimmed, 3–20
characters, and limited to letters, digits, and underscores. Uniqueness is
case-insensitive and enforced by SQLite. The account linking notice in section
14.5 belongs in profile settings as well as signup.

OAuth route shapes are reserved for Google and GitHub. They return
`NOT_CONFIGURED` when provider credentials are missing, and `OAUTH_FAILED` when
credentials exist but provider adapters are not implemented. Callback
parameters are validated, and no session or login challenge is issued. Do not
offer these buttons until provider adapters,
credentials, verified-email linking, state/PKCE validation, and the emailed
login challenge are implemented.

## Session policy

The default device policy is `AUTH_DEVICE_LIMIT_MODE=block`: completing login on
a third device rejects the new device. Set it to `evict_oldest` to revoke the
least recently active device and send a notice email. Session idle timeout and
maximum age default to 30 and 90 days. The session cookie max-age is 90 days;
the server enforces the 30-day idle timeout and 90-day absolute maximum.

Signup always returns the same challenge response for an existing address.
Minute emails the address if it is already registered. Pending accounts expire
after 24 hours. If HIBP is unavailable, `AUTH_BREACH_FAIL_OPEN=true` allows
signup to continue; set it to `false` to reject signup until the check works.
`AUTH_COOKIE_SECURE` may be explicitly set to `true` or `false`; otherwise it
follows production and `SameSite=None` settings. `FASTIFY_TRUST_PROXY` identifies
the trusted FastAPI proxy hop and defaults to `127.0.0.1`. Configure it to the
proxy address used by your deployment. Login attempts are limited per IP and
per account.

## Auth screen UI/UX handoff

- Use a centered, mobile-first column up to 400px wide, one primary action per
  screen, and `Enter` to submit. Auth screens are light only with
  `--background: #ffffff`.
- Use self-hosted Minecraftia only after its license is verified. Use
  `"Minecraftia", ui-monospace, monospace`, whole-number size multiples, and
  check six-digit codes on phone and desktop. Keep long copy out of the pixel
  font. Text contrast must be at least 4.5:1.
- Dots Engine is limited to dot-matrix loaders, progress indicators, and status
  marks. Follow its installation guide in the dashboard; it requires React 19
  and ES2022 TypeScript libs. Confirm existing shadcn setup with frontend
  contributors before adding it. Use the `radar`, `spinner`, `progress`,
  `progressRing`, and `check` patterns for sending, verifying, password rules,
  resend cooldown, and accepted-code states. Label each component accessibly,
  pair it with visible text, and respect reduced motion.
- Signup: visible email and password labels, password requirements checklist
  and meter, plus the account linking notice. The default username is generated
  by the backend; do not ask for it here.
- Verify email and login code: one field with
  `type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6"`.
  Focus it on screen open, allow paste, show expiry, resend cooldown and
  remaining attempts. Autofill is supported where available in Apple Mail and
  Safari; Android suggestions are best effort; older iOS and desktop require
  manual entry. Do not use WebOTP.
- Login: use `autocomplete="username"` and
  `autocomplete="current-password"`. Unknown usernames and incorrect
  passwords share one message.
- Session notices: idle expiry says “You were signed out after 30 days of
  inactivity.” Max-age expiry says “For your security, please sign in again.”
  A device-limit eviction explains that another device signed in and this
  device was signed out.
- Every field has a visible label and associated error text via
  `aria-describedby`; keep keyboard focus visible, support keyboard-only use,
  and never use color alone to show status.
- Show the notice: “Your Minute account email will later be used to sign you in
  to Slack and Discord and to link your existing channels. Nothing is linked
  yet, and your current Slack and Discord access is unchanged.”

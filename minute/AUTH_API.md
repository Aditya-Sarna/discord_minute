# Minute authentication API

All endpoints are served by the Fastify backend. JSON errors use
`{ "error": { "code": "…", "message": "…" } }`; messages are safe to show
to users. Unexpected server errors return `500 INTERNAL_ERROR`. OTP verification
never creates a session until the code is accepted.

## Endpoints

| Method and path | Request | Success | Errors |
|---|---|---|---|
| `POST /auth/signup` | `{ "email": string, "password": string, "username"?: string }` | `201 { "challengeId": string, "expiresAt": number }` | `400 VALIDATION_ERROR`, `USERNAME_INVALID`, `PASSWORD_TOO_SHORT`, `PASSWORD_TOO_LONG`, `PASSWORD_WEAK`, `PASSWORD_BREACHED`; `409 USERNAME_TAKEN`, `EMAIL_TAKEN`; `429 AUTH_RATE_LIMITED`, `OTP_RATE_LIMITED`; `502 EMAIL_SEND_FAILED` |
| `POST /auth/signup/verify` | `{ "challengeId": string, "code": "000000" }` | `200 { "user": { "id": string, "username": string, "email": string } }` and session/device cookies | `400 VALIDATION_ERROR`, `OTP_INVALID`, `OTP_EXPIRED`; `409 OTP_CONSUMED`; `429 OTP_ATTEMPTS_EXCEEDED`; `403 DEVICE_LIMIT_REACHED` |
| `POST /auth/otp/resend` | `{ "challengeId": string }` | `200 { "challengeId": string, "expiresAt": number }` | `400 VALIDATION_ERROR`, `OTP_INVALID`, `OTP_EXPIRED`; `409 OTP_CONSUMED`; `429 OTP_ATTEMPTS_EXCEEDED`, `OTP_COOLDOWN`, `OTP_RATE_LIMITED`; `502 EMAIL_SEND_FAILED` |
| `POST /auth/login` | `{ "username": string, "password": string }` | `200 { "challengeId": string }` | `400 VALIDATION_ERROR`; `401 INVALID_CREDENTIALS`; `429 AUTH_RATE_LIMITED`, `OTP_RATE_LIMITED`; `502 EMAIL_SEND_FAILED` |
| `POST /auth/login/verify` | `{ "challengeId": string, "code": "000000" }` | `200 { "user": { "id": string, "username": string, "email": string } }` and session/device cookies | `400 VALIDATION_ERROR`, `OTP_INVALID`, `OTP_EXPIRED`; `409 OTP_CONSUMED`; `429 OTP_ATTEMPTS_EXCEEDED`; `403 DEVICE_LIMIT_REACHED` |
| `POST /auth/logout` | No body | `200 { "ok": true }`; revokes current session and clears cookies | `200` even when already signed out |
| `GET /auth/me` | Session cookie | `200 { "user": { "id": string, "username": string, "email": string } }` | `401 SESSION_REQUIRED`, `SESSION_REVOKED`, `SESSION_EXPIRED` |
| `GET /auth/devices` | Session cookie | `200 { "devices": [{ "deviceId": string, "createdAt": number, "lastSeenAt": number, "current": boolean }] }` | `401 SESSION_REQUIRED`, `SESSION_REVOKED`, `SESSION_EXPIRED` |

The `minute_session` cookie is opaque, `HttpOnly`, `SameSite=Lax`, and secure
outside local development. The `minute_device` cookie groups browser tabs as one
device. A challenge id is never accepted as a session credential. Unknown users
and incorrect passwords receive the same `401 INVALID_CREDENTIALS` response.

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

Username editing and OAuth start/callback are not implemented by this
registration/login PR. Do not call those endpoints until a later PR exposes
them.

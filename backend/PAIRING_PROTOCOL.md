# WebPhone secure pairing protocol

The backend provides a one-time, user-confirmed pairing handshake. The five-minute expiry applies only before approval; an approved pairing remains trusted until the browser explicitly revokes it. It does not yet enable remote-control operations.

## Flow

1. The dashboard sends `POST /api/pair/start`. The Worker creates a random pairing ID, an eight-digit one-time code, and a separate 256-bit browser secret. The session expires after five minutes.
2. The dashboard displays the code as a QR code. The QR payload should contain only the Worker URL, pairing ID, and one-time code. The browser secret stays in the dashboard and must never be put in the QR code.
3. The Android companion sends `POST /api/pair/claim` with the pairing ID, code, and a user-visible device name. A successful claim returns a separate claim secret.
4. The dashboard polls `POST /api/pair/status` with its browser secret. It shows the phone name and asks the user to approve the pairing.
5. After the user approves, the dashboard calls `POST /api/pair/approve`. The Android app polls `POST /api/pair/complete` with its claim secret and receives a device credential only after approval.

## Endpoints

All endpoints accept JSON and return JSON.

- `POST /api/pair/start` — returns `pairId`, `code`, `browserSecret`, and `expiresAt`.
- `POST /api/pair/claim` — body: `{ pairId, code, deviceName }`; returns `claimSecret`.
- `POST /api/pair/status` — body: `{ pairId, browserSecret }`; returns the state and claimed device name.
- `POST /api/pair/approve` — body: `{ pairId, browserSecret }`; approves a claimed device.
- `POST /api/pair/revoke` — body: `{ pairId, browserSecret }`; revokes an approved pairing.
- `POST /api/pair/complete` — body: `{ pairId, claimSecret }`; returns the device credential after approval.

## Security properties in this milestone

- Pairing codes are single-use and valid for five minutes.
- Five invalid code attempts exhaust a session.
- Browser and Android claim secrets are separate and are never included in the QR payload.
- The browser must explicitly approve the claimed device before it receives a device credential.
- After approval, the pairing remains valid beyond the initial five-minute code expiry, so the browser can recognise the same paired device on later visits.
- `POST /api/pair/revoke` with `{ pairId, browserSecret }` revokes the pairing and clears the stored device credential. A new pairing is then required.
- The Worker rejects browser origins not listed in `ALLOWED_ORIGINS`.
- No Android permissions, SMS, calls, screen capture, or remote-control actions are requested or enabled by this handshake.

## Deployment configuration

Set `ALLOWED_ORIGINS` to a comma-separated allowlist containing the exact deployed dashboard origin(s), for example the WebPhone Pages origin and `http://localhost:5173` for local development. Do not use a wildcard.

Deploy from this directory with Wrangler after authenticating the Cloudflare account. The Worker is named `webphone-pairing`.

## Not production-complete yet

This is a pairing handshake foundation, not a full device identity or session-management system. Before using it for sensitive device data, add authenticated dashboard accounts, persistent device registration and revocation, token rotation, rate limiting at the edge, audit events, and end-to-end encrypted transport for remote commands and streams. Device credentials must be stored securely on Android and never logged.

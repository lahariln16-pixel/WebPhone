# WebPhone direct pairing protocol

1. The dashboard requests `POST /api/pair/start`. The Worker returns an eight-digit one-time code, pair ID, browser secret and expiry four hours later.
2. The Android companion submits `POST /api/pair/claim` with the code and device name. No laptop-side approval is required. The code is atomically consumed from the global Durable Object index and can only be used once.
3. The Worker returns a high-entropy device credential once. Android encrypts it with an Android Keystore AES-GCM key and stores it in app-private preferences.
4. The dashboard polls `POST /api/pair/status`. A paired device remains trusted beyond the code expiry; the four-hour expiry applies only before the code is claimed.
5. Android reconnects with `POST /api/device/connect` using its pair ID and credential. The Worker stores only the credential's SHA-256 hash.
6. The dashboard can revoke with `POST /api/pair/revoke`. Revocation invalidates the credential. A future explicit reconnect starts a fresh pairing code.

The dashboard's browser secret is currently stored in localStorage as a prototype convenience. Before production, add authenticated workspace accounts, rate limiting/abuse controls, audit logging, and a stronger browser session strategy. A trusted pairing is not itself permission to access Android features: each feature must request the relevant Android permission/consent separately.

## Authenticated WebRTC signaling channel

- After a device is paired, either endpoint can open `GET /api/stream?pairId=...&role=browser|device&credential=...` as a WebSocket upgrade.
- The Worker routes the connection to that pairing's Durable Object. The Durable Object validates the browser secret or device credential against the stored SHA-256 hash before accepting the socket.
- Only `offer`, `answer`, `ice`, and `hangup` JSON messages are relayed to the opposite role. Messages are limited to 64 KiB; unsupported message types and malformed payloads are rejected.
- The signaling relay carries negotiation data only. Screen pixels travel peer-to-peer over the WebRTC media connection, not through the Worker. A working media stream still requires WebRTC peers, ICE candidate exchange, and suitable STUN/TURN configuration.
- This milestone exposes the authenticated signaling transport. It does not yet implement the Android WebRTC peer or the dashboard video receiver.
- Credentials currently travel in the WebSocket URL over TLS. Before production, replace this with short-lived, single-use signaling tickets to reduce exposure in request logs.
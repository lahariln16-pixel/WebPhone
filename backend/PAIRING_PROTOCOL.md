# WebPhone direct pairing protocol

1. The dashboard requests `POST /api/pair/start`. The Worker returns an eight-digit one-time code, pair ID, browser secret and expiry four hours later.
2. The Android companion submits `POST /api/pair/claim` with the code and device name. No laptop-side approval is required. The code is atomically consumed from the global Durable Object index and can only be used once.
3. The Worker returns a high-entropy device credential once. Android encrypts it with an Android Keystore AES-GCM key and stores it in app-private preferences.
4. The dashboard polls `POST /api/pair/status`. A paired device remains trusted beyond the code expiry; the four-hour expiry applies only before the code is claimed.
5. Android reconnects with `POST /api/device/connect` using its pair ID and credential. The Worker stores only the credential's SHA-256 hash.
6. The dashboard can revoke with `POST /api/pair/revoke`. Revocation invalidates the credential. A future explicit reconnect starts a fresh pairing code.

The dashboard's browser secret is currently stored in localStorage as a prototype convenience. Before production, add authenticated workspace accounts, rate limiting/abuse controls, audit logging, and a stronger browser session strategy. A trusted pairing is not itself permission to access Android features: each feature must request the relevant Android permission/consent separately.

# WebPhone

Your phone. Your browser. Your control.

WebPhone is a browser-based companion for securely connecting to and managing an Android device. The first milestone is a responsive dashboard with a simulated device; real-device integration will follow through an Android companion app.

## Planned architecture

- `web/` — React + TypeScript dashboard
- `android/` — Kotlin Android companion app (planned)
- `backend/` — device signalling and API services (planned)

## Development

The initial dashboard scaffold is being added in the first feature pull request.

## Security

WebPhone will use explicit Android permissions, authenticated device pairing, and encrypted transport. It will not attempt hidden or unrestricted device access.

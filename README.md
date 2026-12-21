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


## Android file access

The companion app can request access to one folder through Android's Storage Access Framework. The user chooses the folder in the Android system picker; WebPhone stores only the granted document-tree URI and persisted permission. Access is limited to that selected folder and can be removed from the companion app. No broad storage permission, root access, or background file scanning is used. Browser-based listing and transfer are a subsequent milestone.

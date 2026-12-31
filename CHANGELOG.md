# Changelog

All notable changes to ProDesk are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

> **Protocol compatibility:** the teacher and student apps must speak the same protocol.
> Any change to socket events, IPC channels, or the auth handshake is a **breaking**
> change — mixed versions in one lab will not work. Such changes are flagged explicitly below.

## [Unreleased]

### Added

- Student app: when the saved teacher does not answer, the teacher picker opens with a **Change teacher** button that forgets the saved teacher and starts a new search; the search keeps running and the picker closes by itself when the saved teacher returns
- Teacher app: the firewall warning banner has a **Restart as administrator** button that relaunches ProDesk Teacher with administrator rights so it can add the missing firewall rules
- Student teacher picker shows the name typed in the teacher app **Teacher name** field (sent to the embedded server and added to the discovery reply and `/api/teacher-info`); when the field is empty or still the default `Teacher`, the PC name is used
- Second ProDesk Teacher copy on the same PC uses its own settings folder (`<userData>-2`, `<userData>-3`), so teacher name, saved address, theme and course-file list are not shared between the two copies; the server data folder stays at its old path, so existing student pairings keep working
- LAN auto-discovery (UDP port `3009`): ProDesk Student finds ProDesk Teacher on the same network without an IP address, remembers a stable teacher id, reconnects automatically after the teacher PC gets a new IP address, and shows a one-time teacher picker when more than one teacher is on the network
- Teacher identity endpoint `GET /api/teacher-info` and persisted `instance.json` (`PRODESK_TEACHER_NAME` sets the name shown in the student teacher picker)
- Teacher Windows installer adds firewall rules for TCP `3001` and UDP `3009`
- Teacher app checks the Windows firewall rules for the active ports on every start and tries to add missing ones (for older installs); if that fails, a warning banner shows the command to run
- Second ProDesk Teacher copy on the same PC: if TCP `3001` is busy, the app uses the next port (`3002`, `3003`), its own data folder and identity, its own discovery port (`3010`, `3011`) and the name `<PC> (2)`; ProDesk Student searches UDP `3009`–`3011` and lists both teachers in the picker
- Help Session in ProDesk Teacher: a tunnel-based session (cloudflared + separate help server on `127.0.0.1:3002`) with a share link, 6-digit code, live student screen (about 7 fps), yellow pointer click that fades after ~3 seconds, one-line text message, 30-minute limit and one student per session
- ProDesk Student Help Session window: approval screen, "teacher connected" bar, **Stop** button, `prodesk://help?server=...&token=...` protocol link, and a transparent click-through always-on-top overlay that draws only the yellow pointer and ring (no mouse or keyboard control)
- Student setup-link helper: HTTPS tunnel addresses no longer get port `3001` added
- Release workflow downloads `cloudflared` into `teacher-app/vendor/cloudflared/` for Windows, macOS and Linux builds
- Download website in `docs/` (Turkish and English) with platform downloads for Windows, macOS and Linux, and a Google Play ("coming soon") entry for the Android student app, a teacher-IP student page generator, and QR codes
- GitHub Actions workflow `.github/workflows/release.yml` that builds desktop installers for Windows, macOS and Linux and publishes fixed-name assets to GitHub Releases
- `prodesk://setup?server=...` protocol link in ProDesk Student: setup links save the teacher server address and auto-connect without typing an IP
- Student app installer script (`student-app/build/installer.nsh`), app icons for the desktop builds, and `protocols` registration in electron-builder
- Contribution guidelines, code of conduct, security policy, and GitHub issue/PR templates
- Android student client (`android/`): Socket.IO connection, announcements, chat, shared folder download/upload, assignment submission, opt-in MediaProjection screen sharing, teacher screen view, freeze/input-lock overlay, exam banner and timer
- Google Play publishing files: fastlane listing metadata and graphics (en-US, tr-TR), bilingual privacy policy, release signing configuration, Android CI workflow, and store publishing guide
- Android app icons (adaptive icon, notification icon, legacy mipmaps) and store icon/feature graphic

### Changed

- Rewrote `README.md` to the Standard Readme structure
- Renamed the project to **ProDesk**: all apps, website, installers, release assets, Android package, and setup protocol (`prodesk://`) use the new name

<!--
Add entries here as you merge. Use these categories, in this order:
  Added       — new features
  Changed     — changes to existing functionality
  Deprecated  — soon-to-be-removed features
  Removed     — features removed in this release
  Fixed       — bug fixes
  Security    — vulnerability fixes (reference the advisory, not the exploit)
-->

## [1.0.0] - 

First public release. Windows x64 installers for the Teacher and Student apps.

### Added

**Monitoring & control**

- Real-time screen grid of every connected student (live JPEG thumbnails)
- Enlarged single-student live view over WebRTC at ~30 fps
- Remote keyboard and mouse control via a PowerShell input helper
- Screen freeze for an individual student or the whole room
- Auto-freeze of every screen when the exam timer reaches zero

**Class interaction**

- Two-way chat — broadcast, individual, or multi-select
- Drag-and-drop file distribution to the class
- Assignment portal with deadlines, allowed file types, student submission, bulk ZIP download, and in-app Office→PDF preview
- Built-in PDF / slide viewer with live teacher annotations
- Screen recording of a single student or the full grid

**Exam mode & lockdown**

- Countdown timer with presets and whole-class freeze at zero
- Four internet access modes: allow all, block all, block listed sites, allow only listed sites (subdomain-aware)
- Application lockdown — only teacher-approved apps may run
- USB / pendrive lock, Bluetooth lock, and Wi-Fi transfer lock
- Exportable per-student activity reports

**Platform**

- Tamper-resistant student client: close-to-tray, password-protected quit, watchdog
- Individual teacher profiles with a shared auth token to reject rogue LAN devices
- Embedded Express + Socket.IO server on port `3001`, bundled inside the Teacher app
- SQLite persistence via `better-sqlite3`
- NSIS installer and portable builds via `electron-builder`

### Known Issues

- Release binaries are not code-signed; Windows SmartScreen warns on first launch
- Teacher and students must share a single LAN subnet — no multi-subnet discovery
- `better-sqlite3` must be rebuilt against Electron when running from source (see [Troubleshooting](README.md#troubleshooting))
- No automated test suite

[Unreleased]: https://github.com/proacademycomtr/prodesk/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/proacademycomtr/prodesk/releases/tag/v1.0.0

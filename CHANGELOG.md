# Changelog

User-visible changes are recorded here. Versions follow [Semantic Versioning](https://semver.org/); [versioning guidance](docs/VERSIONING.md) explains candidate and release preparation.

## [Unreleased]

### Security

- Plus decisions open the selected chat for review. Mobile rechecks held requests. Voice verifies the session before acting.
- Cards follow the signed-in account. Local state, diagnostics, helper checks, task links, and optional light requests have tighter safeguards.
- Installation checks the full kit. Rollback validates the backup and keeps new and edited profiles.
- Updated the SDK, parser, and build dependencies, and restricted the demo's browser permissions.

### Fixed

- When a deck disconnects, its controls pause even if the editor still shows them. Reconnecting restores the visible keys without repeating a press.
- A slow chat file can no longer block key presses or freeze animations while Streamdex opens it to refresh a card.
- Large chat histories are checked in the background. Reconnecting to the same account can reuse completed reads, and live status updates leave time for button presses.
- An unanswered question keeps its INPUT label during short progress updates. The key refreshes when a reply or dismissal is confirmed.
- Task lists use the chat date index when available, and history reads share a speed limit across cards. Large histories can take longer to check for unanswered questions after a restart.
- Stream Deck+ and Mobile share background checks. Voice and sidebar checks slow down when idle. Active sessions, pending approvals, and button presses keep their regular checks.
- Task buttons stay responsive while Streamdex checks long chat histories for unanswered questions. Only a complete scan of the current file can supply a historical request.
- Stream Deck+ light and volume dials respond independently of chat refreshes. Rapid turns are grouped in order, and switching pages cancels queued adjustments.

- When the live chat stream is unavailable, an unambiguous Codex sidebar badge can still show INPUT. A completed task returns to SEEN after you read it if only a skipped question remains in its history. Live requests still take priority.

- Completed cards continue to follow READY/SEEN after Codex migrates settings from JSON to SQLite. The reader uses bounded, read-only queries, detects WAL updates, and never reuses stale JSON when the database is unavailable.

- Completed cards keep READY/SEEN synchronized when the app stores multiple accounts or moves settings into account-owned storage. The reader selects the verified active account and exact local host, with safe fallback for missing or mismatched identity data.

- Task cards show INPUT for live tool and app-access approvals, then clear when the request resolves. Large chat snapshots are streamed with bounded metadata and cannot reset other chats through a per-chat size failure.

- Activate the app and deliver the chat link in one OS request, so a slow foreground transition does not discard the first press.

- Completed task cards follow the app's saved read state using bounded, cached reads.
- Task links open without waiting for unavailable focus events. An unverified open never marks a task read or enables chat-specific controls.

- Task navigation waits for Codex to receive focus before opening a task and briefly retries exact-target confirmation while its window settles.

- Long task titles and project labels no longer block button handling during repeated redraws on Mobile and Stream Deck+.

### Changed

- Local tests default to the fast suite, with focused task, Voice and installation commands. Full checks remain required in GitHub Actions.
- JavaScript, native helpers and profiles can be built separately during development.
- The task-store read-only test uses disposable fictional data instead of discovering a local Codex database.

## [0.1.0-beta.2] - 2026-09-24

### Fixed

- Task selection takes priority over background scans and shows Opening… while navigation is pending.
- Faster focus confirmation avoids repeated file metadata lookups and expensive searches through unrelated log output.
- SEEN updates promptly after exact-task confirmation, with stale scan results discarded.
- Slow helper responses no longer make every task appear offline.

### Changed

- Versions now come from package.json, with consistency checks in CI and versioned setup archives.
- The sidebar status observer was reverted after navigation regressions; exact-task controls retain their existing verification checks.

This candidate has not been published as an installable GitHub Release.

## [0.1.0-beta.1]

### Added

- Initial public experimental snapshot for Stream Deck+ and Mobile, with task cards, contextual controls, Voice, dictation, reasoning, and optional lighting presets.
- Local setup, verification and rollback helpers, a static interactive demo, and repository tests and privacy auditing.

Historical baseline; no installable GitHub Release was published for this version.

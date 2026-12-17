# Candidate verification

**Release status: blocked pending live acceptance.** Local automated checks and manual artifact review are reported in AUDIT.md. Passing fixture tests does not establish physical-device compatibility.

| Component | Candidate target / observed environment | Status |
|---|---|---|
| macOS | Apple Silicon; local build on 26.6.2 | Build and fixture verification |
| Stream Deck desktop | Installed 7.5.1 (22901); manifest minimum 7.1 | Package validation; live installation pending |
| Codex | English UI; bundle com.openai.codex; public-release version validation pending | UI/version-specific live acceptance pending |
| Stream Deck+ | Eight keys, four dials, touch strip | Candidate hardware test pending |
| Stream Deck Mobile | 5 × 3 layout | Candidate hardware test pending |
| Node runtime | Stream Deck bundled Node 24.13.1 | Pinned local dependency build |
| Browser demo | Desktop/mobile viewports; keyboard; reduced motion; WebGL fallback | See audit evidence |

## Required before release

- Fresh download and normal macOS/Stream Deck approval flow without security bypasses.
- Plus alone and Mobile alone: both pages, all cards, current task targeting, restart and reconnect.
- Voice starts/ends; mic and speaker toggle independently; app-side changes synchronize; locked screen and ambiguous session fail closed.
- Dictation release, review in Codex on Plus, request-specific hold on Mobile, request changed mid-gesture, and pending questions while work continues.
- Read acknowledgements survive restart and do not hide a newer response.
- Reasoning preview/apply preserves the model and refuses a changed task/model or expired preview.
- Zero, one, two, and offline light presets; system volume and mute.
- Denied permissions, unsupported Codex version, same-version reinstall, upgrade, interrupted install, and rollback, preserving unrelated setup.
- Account change and sign-out clear old cards. Voice ignores rapid repeats and blocked or uncertain sessions.
- Verify the signed kit before opening it, and check all four helper files after plugin startup.
- A nontechnical person completes the installation walkthrough.

Record publicly shareable app versions, pass/fail, date, and a redacted description for each check. The development build identifier is retained only in private local evidence until its release channel is established; no Codex version is claimed as hardware-validated here. Do not publish real task content as proof. Only after these checks, artifact review, and owner approval may publication proceed.

## Navigation without renderer focus events

Some app versions no longer provide the focused chat/window event used by the
native verifier. In that case, a task key dispatches the exact chat link and
reports an unverified open. Dispatch does not prove the chat is displayed and
never writes the read ledger or enables chat-specific actions. Those actions
remain unavailable until exact focus can be verified.

Completed cards can use the app's persisted local unread state when its schema,
active account identity, and local-host binding are recognized. Account-owned
settings are selected using the current renderer owner and matching cached
account metadata. Unread lists from different accounts or hosts are never merged.
Missing ownership metadata, signed-out state, and mismatched bindings fall back
to the existing ledger. Older state without an ownership marker retains the
single-account compatibility path. New completions retain a
short grace period. The reader prefers `.codex-global-state.sqlite` when present,
using one read-only transaction and indexed queries for the required settings.
A locked, corrupt, oversized, or unsupported database falls back to the ledger,
never to the abandoned JSON snapshot. When no database exists, the older JSON
format remains supported. JSON reads are capped at 8 MiB; database and WAL files
at 64 MiB each; selected SQLite values at 8 MiB total, with tighter per-key limits.
There is no lock wait or persistent database connection. Database and WAL file
identities invalidate the cache; an empty WAL cannot advance the read-evidence
timestamp. Unchanged files are cached, with the existing one-second poll limit.
Check correct-chat navigation and read-state synchronization on both devices
with the app both foregrounded and backgrounded before claiming compatibility.

## Live tool approvals

The optional local observer uses the app's internal chat stream (protocol version 11). This is not a supported public API. An unavailable socket, unknown version, disconnected owner, or invalid revision falls back to the existing status sources without enabling action controls. It follows existing chat owners and never takes ownership or answers approvals.

The app sends a full initial snapshot; no status-only option is available on this interface. The observer retains at most 256 KiB of routing/request/status metadata per message, discards history and tool arguments while streaming, bounds scalar lengths and nesting, and backs off after invalid or oversized messages. A per-chat failure leaves other indicators intact. Frames above the transport safety limit disconnect the stream. Initial serialization/transfer still costs work in the app.

When a chat has no live snapshot, Streamdex can also recognize an English `Needs approval` badge in the Codex sidebar. This read-only macOS check requires Accessibility, the default local Codex data locations, and a single unarchived chat whose full title and account match. A hidden sidebar row or duplicate name can prevent detection. The helper runs in the background, pauses for navigation, and never authorizes a decision. A live snapshot takes precedence.

For skipped questions, check a completed task before and after reading it. A question recorded only in history stops showing INPUT once the final completion is marked read. Live requests, plans, and later activity still count. Reading a task never answers a question or approves an action.

Verify a real pending app-access or tool approval: INPUT must remain visible while it is unanswered, clear after answering or dismissing it, and recover after restart. Repeat with a large-history chat among the displayed tasks, and confirm navigation and SEEN behavior remain correct. Automated fixture checks do not establish compatibility with every app build.

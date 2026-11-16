# CentreHub design

Status: implementation authorized on 2026-11-17. See `../../verification.md` for build evidence and remaining runtime blockers.

## Intent and agreed choices

Build a native iPhone app for chatting with Codex CLI and Claude Code running on the user's M5 Air. The user wants both new conversations started from the phone and conversations started on the Mac. The user selected a native chat app with a Mac companion over a terminal-focused app.

The purpose is to leave the desk without losing access to the same projects, conversation context, tools, or approval decisions. The phone is a client; execution stays on the Mac. Existing provider authentication stays on the Mac.

## Design-time evidence (before implementation)

- The CentreHub directory was empty and is not a Git repository.
- Codex CLI, Claude Code, Node, Tailscale, Xcode 27.2, and XcodeGen are installed. Their presence does not establish authentication, connectivity, signing readiness, or running service health.
- Installed Codex CLI exposes an app-server, a shared-daemon proxy, session resume, and message queue commands. The app-server interface is marked experimental.
- Installed Claude Code exposes streaming JSON input/output, permission handling by a host, saved-session resume, background sessions, session enumeration, and terminal attachment. Its help explicitly warns that resuming an already-running session in the background can create a copy.
- Anthropic documents live Remote Control through Claude's own web/mobile clients. That is not evidence of a supported custom-client transport.

References: https://code.claude.com/docs/en/remote-control and https://code.claude.com/docs/en/agent-sdk/sessions. Installed CLI help takes precedence for available local flags; integration behavior still requires live tests.

## Approaches considered

1. Native SwiftUI chat app and Mac companion: comfortable phone interface, shared provider inbox, structured approvals, history, and connection recovery. Requires separate provider integrations and explicit handling of session ownership. Selected by the user; recommended for everyday phone use.
2. Terminal-focused client: preserves the CLI interface and uncommon commands, but makes chat, approvals, and output harder to use on a phone. Not selected. A bounded terminal fallback may complement the selected approach where it solves a verified integration gap.

## Product scope

### Connect and choose work

The Mac companion shows its connection state, provider availability, paired devices, and projects the user has allowed. Pair the iPhone through a QR code or a manual pairing flow. Pairing requires a short-lived code and confirmation on the Mac; an already-paired device authenticates every connection. The phone can revoke its local connection, and the Mac can revoke paired devices.

Use a private Tailscale connection for the first release, with HTTPS and normal certificate validation. This is a proposed default, not a user-specified requirement. Do not expose an unauthenticated port, publish a public relay, enable public Tailscale Funnel, or weaken iOS transport security. If HTTPS/private-network setup needs account actions, present the actual blocker. Wi-Fi and cellular both work when the devices can reach one another through Tailscale.

The app lists allowed projects and conversations by provider, with title, last activity, and status. It supports search, new conversation, reopen, rename, and reversible hiding from the CentreHub list. Hiding does not delete provider history. Project enrollment and filesystem access are controlled on the Mac.

### Chat and act

Support streamed assistant text, Markdown and code blocks, copy, tool activity, model selection where supported, and a clear working/waiting/finished/failed state. The composer supports multiline text and bounded image/file attachments. Attachments are explicitly selected, validated, stored in a private staging area, and sent only to the chosen conversation.

Surface tool permission requests and provider questions as native prompts with the actual requested command, path, or action and its available choices. Preserve provider restrictions. Show file changes as readable diffs when supplied by the provider. Do not add automatic commits, merges, or rollback controls to the product.

Allow canceling an active task and sending subsequent messages. Distinguish a queued message from a delivered message. Do not offer a control a provider cannot honor; explain unsupported capabilities in context. Terminal fallback, if needed, applies only to sessions CentreHub owns or can attach to through a supported interface.

### Existing and shared sessions

Treat these as three distinct cases:

1. CentreHub-managed sessions: the phone and a Mac-side client use one coordinator and the same underlying session. Neither client independently resumes a second agent process. The bridge serializes state-changing operations and routes approvals once.
2. Existing sessions with a supported live attachment interface: attach to the original session, preserve its identity, and stream actual updates. Verify two-way operation before labelling it live control. Start with the installed Codex shared-daemon protocol; do not restart the daemon to probe it.
3. Existing sessions without verified live attachment: show available history and explicitly mark them as needing handoff. After the original session has finished or the user has stopped it, resume the same saved conversation under CentreHub's coordinator. Do not stop it automatically, silently fork it, write into its terminal, or start a concurrent writer. If liveness cannot be determined reliably, require a deliberate handoff and explain that uncertainty.

For Claude, simultaneous interaction with an arbitrary already-running terminal session is a feasibility boundary, not a promised feature. First test documented interfaces. If they cannot support custom live attachment, use the explicit handoff above and provide a Mac-side client/launcher for future shared sessions. That client must connect to the coordinator, not start a competing Claude process. Both new and existing conversations remain in scope; the UI must distinguish attachment from continuation after handoff.

### Disconnects and background behavior

The Mac owns active runs, so locking the phone or losing its network does not cancel a task. Reconnect using stable event IDs and obtain a fresh session snapshot if events have expired. Submitted messages carry unique IDs so retries do not run the same prompt twice. Never automatically retry an ambiguous provider submission after a bridge crash; show an uncertain-delivery state and reconcile history first.

Cache bounded recent conversation history locally using iOS file protection. Store generated device credentials in Keychain. Show cached data as offline and prevent stale approval actions. The Mac needs to remain awake and reachable for new work; do not change system sleep settings silently. Provide in-app attention indicators and optional local notifications while the app can receive events. Reliable push notifications while iOS suspends the app are outside the first release because they require APNs/server provisioning.

## Implementation proposal

- Native SwiftUI iOS app, supporting iPhone and adapting sensibly to iPad, with an iOS 18 minimum unless build evidence requires another choice. Use accessible platform controls, Dynamic Type, VoiceOver labels, light/dark mode, and familiar navigation. Avoid decorative dashboards and excessive cards.
- A small SwiftUI macOS menu-bar companion manages setup, projects, pairing, connection status, and a local bridge process. Build a real app bundle and install it in `/Applications` using a repeatable project build script.
- A TypeScript bridge normalizes only the events the UI needs. Use Codex's app-server protocol and the official Claude Agent SDK where it supports the required behavior. Reuse installed Node and CLI authentication; resolve executable paths explicitly rather than assuming launchd inherits the interactive shell. Validate runtime availability at startup. Do not bundle an entire second agent installation by accident.
- Keep the bridge internal to the Mac and route authenticated phone traffic through the configured private HTTPS endpoint. Bind only to loopback unless a verified setup requires otherwise. Keep provider sockets private.
- Use a small local durable store for pairing metadata, project enrollment, session ownership, message deduplication, and event recovery. Provider transcripts remain the authoritative conversation record. Choose the simplest supported store during implementation.
- A lightweight Mac-side client or launcher permits desk access to CentreHub-managed sessions using that same coordinator. Its exact transport and interface are left to the builder; it must handle messages, output, and approvals without creating duplicate sessions.

## Safety and correctness constraints

Credentials, transcripts, attachments, project paths, and diffs are private. No analytics, transcript uploads, or secret logging. Generated device credentials are stored in platform secure storage or a permission-restricted service store; never in source, build output, logs, or committed configuration. Never read or copy provider credentials to the phone.

Authorize every request against the paired device and enrolled project. Resolve and validate filesystem paths, including symlinks; reject path traversal, unsupported file types where applicable, oversized payloads, invalid session identifiers, and unknown actions. Launch processes with argument arrays, never interpolated shell commands. The client cannot select arbitrary executables or environment variables.

Pending approvals belong to a specific session, request, and generation. Expired, duplicated, or already-resolved decisions cannot trigger an action. Revocation invalidates active connections. Retain provider sandboxing and approval policies. A disconnect never becomes implicit approval.

Preserve active sessions and unrelated repository work during development and deployment. Do not scan excluded private project directories or display personal transcript contents in verification reports.

## Completion checks

1. Unit/integration checks cover authentication and revocation, path boundaries, session ownership, event recovery, duplicate message handling, approval lifecycle, attachment limits, provider errors, and child-process shutdown.
2. Test actual Codex and Claude conversations in a disposable allowed project: create, stream, follow up, approval/denial where supported, cancel, and reopen with retained context. Clearly distinguish fixture coverage from real-provider checks.
3. Verify an existing saved session resumes without changing its identity. Verify active attachment independently for each provider; where unavailable, test the explicit handoff path and report the limitation.
4. Build the iOS app, run a simulator smoke test, and check onboarding, chat, long/code messages, offline/reconnect, approvals, and accessibility sizing. Physical-device installation and cellular operation require a connected device and working signing/network setup; report their actual state.
5. Build and install the Mac companion in `/Applications`, launch the installed bundle, and verify its changed paths. Do not report completion if build, install, or launch is blocked.
6. After implementation and verification, commit only task files and push to remote `main` when a repository/remote is configured. At design time this folder had neither; implementation authorization later included creating a private repository. Do not publish private code to a new public repository. Report any Git delivery blocker explicitly.

## Outside the first release

No hosted execution, public multi-user service, team administration, billing, App Store publication, cloud relay, APNs backend, automatic Git operations, or arbitrary takeover of terminal processes. No simulated provider responses presented as live work. These exclusions do not remove conversation continuity, approvals, or secure remote access from the requested core.

## Choices left to the builder

Exact layout, visual styling, bounded retention sizes, database choice, event names, test libraries, and process-supervision details may be decided during implementation. Prefer platform APIs and established provider interfaces over new dependencies. A material change to live-session support, credential handling, or hosting must be reported explicitly.

# CentreHub Implementation Plan

> **For agentic workers:** Use superpowers:subagent-driven-development to implement and review the tasks in order.

**Goal:** Native phone and Mac clients for secure chat with Mac-hosted Codex and Claude sessions.

**Architecture:** One loopback TypeScript coordinator owns provider sessions, durable state and authentication. Native SwiftUI clients share its JSON HTTP contract; the Mac companion supervises the bridge, enrolls projects and confirms pairing. Phone traffic requires a private HTTPS endpoint.

**Tech Stack:** Node 24, TypeScript, Node test runner, official Claude Agent SDK, installed Codex app-server, SwiftUI, URLSession, Keychain, XcodeGen.

**Spec:** `docs/superpowers/specs/2026-11-17-centrehub-design.md` (implementation authorized in conversation).

## Global Constraints

- iOS 18 minimum; native iPhone interface with sensible iPad adaptation.
- Preserve active sessions and unrelated work. Never silently fork or stop existing sessions.
- Authentication on every privileged endpoint; Mac administration uses a separate private local credential.
- Normal HTTPS validation on iOS. No public relay, Funnel, analytics, provider credential copying or secret logging.
- First launch enrolls no projects automatically. File access and session discovery are limited to explicitly enrolled projects.
- Install and launch the built Mac app in `/Applications`. Build/test evidence must distinguish actual provider, fixture, simulator and physical-device checks.
- Create the user-authorized private Git repository and push task changes to main; no forced updates.

## Review Focus

- Network retries must not create two provider turns; ambiguous crash delivery stays uncertain.
- Revocation and expired approval responses must fail even on an existing connection.
- Symlinks, malformed identifiers and oversized attachments must not escape allowed projects or staging.
- A saved conversation must not become a concurrent writer when another client owns it.
- An offline UI must show cached state and cannot send approvals from stale state.

### Task 1: Coordinator and real provider integrations

**Files:** `bridge/package.json`, `bridge/tsconfig.json`, `bridge/src/{server,store,providers,types}.ts`, `bridge/test/*.test.ts`, `docs/api.md`.

**Interfaces:** Produces versioned JSON API documented in `docs/api.md`; exports a testable server factory and provider interfaces. Native clients consume that exact contract. Runtime: loopback port 19783 by default; private state directory in Application Support; admin token file restricted to user, never printed.

- [x] Write and run failing tests for unauthenticated access, pair confirmation/expiry/revocation, enrollment and symlink boundaries, deduplication/conflicting retries, restart uncertainty, approvals, cancellation, attachment limits and recovery cursor.
- [x] Implement durable atomic state, authenticated API, bounded event replay/snapshots, enrollment, uploads and explicit ownership/handoff. No automatic ambiguous resubmission.
- [x] Implement installed Codex app-server JSON-RPC and official Claude SDK adapters with live text, tool events, approvals/questions, cancellation, history, saved-session continuation and model selection where supported. Probe shared-daemon attachment read-only; fall back to clearly labeled handoff if unverified.
- [x] Run typecheck and full tests; add a bounded opt-in live provider smoke script using only a disposable enrolled project. Document API with concrete field names and endpoint responses.
- [x] Commit task files and review the diff for security and spec coverage.

### Task 2: Native clients and Mac lifecycle

**Files:** `project.yml`, `Apps/Shared/*.swift`, `Apps/iOS/*.swift`, `Apps/macOS/*.swift`, `Tests/*.swift`, `scripts/build.sh`, `scripts/install.sh`.

**Interfaces:** Consumes `docs/api.md`. Mac launches bridge Node entry with explicit executable paths and private state path; native shared client uses URLSession and Keychain. Phone requires HTTPS; Mac's admin connection is loopback only.

- [x] Write small native tests for URL validation, response decoding, reconnect/dedup state and stale approval gating; confirm failures before implementation.
- [x] Implement project/conversation search, creation, reopen/rename/hide, streamed chat, code/Markdown, copy, tools/diffs, model selection, attachments, cancel, questions/approvals, cached offline state and reconnection.
- [x] Implement manual pairing with short-lived code, Mac confirmation, Keychain device credentials, device revocation, and native Mac chat through the same coordinator.
- [x] Implement Mac menu-bar companion and settings: runtime availability, start/stop bridge with active-work warning, project enrollment, pairing and private endpoint instructions/status. No silent system sleep or Tailscale configuration changes.
- [x] Build macOS/iOS via repeatable scripts, run native checks and UI smoke when available, and review task diff.
- [x] Commit task files.

### Task 3: Delivery and integration verification

**Files:** `README.md`, `docs/verification.md`, fixes only in affected paths.

- [ ] Run bridge checks and real-provider create/stream/follow-up/cancel/resume tests; report unsupported or blocked checks exactly.
- [ ] Build, sign as available, install and launch `/Applications/CentreHub.app`; smoke-check setup and shared chat. Verify iOS simulator/build/device paths as available.
- [x] Review the whole implementation for authentication, privacy, session ownership and reconnect behavior. Fix concrete findings and repeat affected checks.
- [ ] Record build commands, setup steps and evidence/limitations; push verified task commits to the private repository main branch.

## Delivery state

Implementation and source-review gates pass. Final bridge suite: 20/20. Native checks and macOS/iOS builds pass. The app files are installed and checked, but native GUI launch, final live providers and phone connectivity are blocked; see `docs/verification.md`. Task 3 remains open for those runtime checks.

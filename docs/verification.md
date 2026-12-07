# Verification — 2026-11-17

The implementation is a development build. Build, fixture and installed-file checks do not establish end-to-end readiness. Native launch and final live-provider verification remain blocked as described below.

## Build and automated checks

- `scripts/check-native.sh`: Foundation model checks and a real loopback HTTP client fixture pass. Coverage includes trusted endpoint validation, decoded sessions, offline/expired/generation-bound approvals, stable retry identity, attachment bounds, request authorization/encoding, redirect refusal, acknowledged-message refresh failure, overlapping refresh isolation, and approval payload shape. Notification transition selection is checked; actual notification delivery is not.
- Bridge tests exercise the real HTTP coordinator, filesystem state and child-process JSON-RPC, plus a Claude SDK-boundary fixture. These are fixture tests, not live model verification. TypeScript checking and standalone bundling pass. Final bridge result: **20 tests passed, 0 failed, 0 skipped**. Typecheck and standalone bundle build also passed.
- `scripts/build.sh all`: macOS Release and iOS Simulator Debug builds pass. Simulator artifacts include arm64 and x86_64.
- `scripts/build.sh device`: generic iOS device Release build passes. It is unsigned; no physical iPhone installation is established.
- Xcode emits unavailable CoreSimulator service diagnostics and an unused AppIntents metadata warning. These are recorded environment/tooling diagnostics; no Swift compile error was accepted as a successful build.
- The Mac bundle is locally ad-hoc signed. No Developer ID notarization, App Store publication or distributable iOS signing is claimed.

## Installation and runtime boundaries

- `/Applications/CentreHub.app` was replaced using the checked build. The executable and bundled bridge were verified against the build by SHA-256, and the installed signature verified. App data was preserved.
- The installed JavaScript bridge ran independently from its app resource path, with disposable state and no `node_modules`. Its unauthenticated request returned 401; authenticated status and graceful idle shutdown passed. This checks the packaged coordinator, not GUI supervision or actual provider execution.
- Native launch is **blocked**. LaunchServices returned `kLSNoExecutableErr` (-10827), although the executable exists and matches the signed build; direct GUI execution also aborted in this environment. The computer-use tool reported a locked Mac and could not unlock it. No native UI smoke check is claimed.
- CoreSimulator service was unavailable; `simctl` could not list devices. CoreDevice initialization timed out. Simulator UI, accessibility sizing, real-device behavior, pairing over Wi-Fi/cellular and background operation remain unverified.
- Tailscale CLI could not load preferences. Existing network settings were not changed. No working private HTTPS endpoint or phone connection is claimed.

## Provider evidence

- Preliminary isolated Codex runs passed creation, real streamed text, context follow-up, saved history and cancellation. Those experiments used explicit policy overrides. Review identified that the overrides could broaden stricter user policy; they were removed.
- The **final policy-preserving Codex adapter** is not live-verified. Its disposable start failed because the OS denied the sandbox helper (`sandbox-exec` / `sandbox_apply: Operation not permitted`). The app reports this safely. No sandbox workaround was used.
- Claude's actual SDK query reported revoked installed OAuth authentication. The user needs to sign in through Claude Code. Authentication was not changed, copied to the phone or logged.
- Final live creation, approval/denial, cancellation, saved-session handoff and retained-context reopening must be rerun after these environment issues are resolved. The opt-in smoke covers create, follow-up, saved history, cancel and handoff; approval/denial still needs a deliberate real-provider exercise. Fixtures alone do not establish these live behaviors.
- Shared-daemon attachment is unverified. Its read-only control-socket probe was denied. Both integrations report `liveAttachment:false`; existing terminal conversations require deliberate handoff after the original agent stops. No active user session was stopped or taken over.

## Review corrections

Independent review led to targeted fixes for acknowledged-message retry handling, event routing after selection changes, ordinary approval payloads, attachment-only validation, cancellation serialization/completion, project search, multiple-choice questions, dependency-notice packaging and opt-in local notifications. Focused regressions accompany the behavior fixes. The SDK notice is packaged alongside the bridge and checked by build/install scripts.

Remaining runtime blockers are external verification gaps, not test passes. See [README](../README.md) for setup and build commands.

## Final source-review and delivery record

All five final review findings and the optional-notification implementation gap were closed by scoped review at backend commit `dc7684b` (native fix commit `1fc1211`). Final native core/network checks passed. Fresh all-target builds and the generic device build passed after the fixes.

The final installed Mac executable, bridge resource and SDK notice were checked; the installed bridge equals the rebuilt source bundle byte-for-byte. A fresh smoke of that installed bridge passed authenticated status, unauthenticated denial and graceful shutdown. The final install script still exits nonzero at native launch because LaunchServices refuses to open the app. File installation succeeded; verified GUI delivery did not. A separate minimal SwiftUI probe also reported unavailable LaunchServices/XPC connections; it was stopped afterward.

The repository was created as private and made public on 7 December 2026 after a history-wide credential-pattern scan. Source changes are committed on `main`; remote delivery is verified separately at push time. No real provider secrets or state directories are included. A scoped credential-pattern scan of source found no matches; this is not a claim that a pattern scan proves absence of every possible secret.

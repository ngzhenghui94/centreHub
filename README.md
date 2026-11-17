# CentreHub

Native iPhone/iPad and Mac clients for Codex and Claude running on your Mac. The Mac bridge owns the conversations; both clients use it for messages, tool activity, questions, approvals and cancellation.

**Development build:** native builds and automated checks run locally. End-to-end release verification is still blocked by this development environment. See [verification](docs/verification.md) for the exact evidence and remaining checks.

## Build and check

Requires macOS, Xcode with the macOS and iOS SDKs, XcodeGen, Node 24+, and separately installed Codex CLI and Claude Code. Provider authentication stays on the Mac.

```sh
rtk bypass npm --prefix bridge ci
rtk bypass npm --prefix bridge test
rtk bypass npm --prefix bridge run typecheck
rtk bypass scripts/check-native.sh
rtk bypass scripts/build.sh all
rtk bypass scripts/install.sh
```

`build.sh mac` builds the Mac app, `ios` builds for Simulator, and `device` builds an unsigned iOS device artifact. `all` builds Mac and Simulator. The Mac build is ad-hoc signed for local use unless `CENTREHUB_SIGNING_IDENTITY` explicitly selects an installed signing identity. This is not a notarized distribution release.

The generated Xcode project is `build/CentreHub.xcodeproj`. For a physical iPhone, open it in Xcode, select the **CentreHubPhone** scheme, choose your development team under Signing & Capabilities, then build and run on your device. Device installation requires signing and device access; an unsigned build is not an installed phone app.

The Mac installation is `/Applications/CentreHub.app`:

```sh
rtk bypass open /Applications/CentreHub.app
```

## Mac setup

1. Launch CentreHub and check its detected Node, Codex and Claude executable paths. Choose the installed executables if detection needs help.
2. Add a project folder. Nothing is enrolled automatically. Paired devices see only enrolled projects; provider sandbox and approval policies still apply.
3. Start a new conversation in the Mac client. Both provider integrations use your installed Mac authentication and permission settings: Claude starts in your Claude Code `permissions.defaultMode`, Codex uses its `approval_policy`. If those skip approvals (for example `bypassPermissions`), messages from a paired phone run tools without asking too.
4. Configure private HTTPS access before pairing a phone. The bridge listens only on `127.0.0.1:19783`.

Closing the window or quitting the UI leaves the bridge and its work running. Relaunching reconnects to it. **Stop bridge** is an explicit action and refuses while work is active, uncertain, or session creation is in progress. CentreHub does not change system sleep settings. Your Mac must remain awake and reachable.

## Private phone access

Connect the Mac and phone to your private Tailscale network. Inspect any existing Serve configuration before changing it. Follow the official [Tailscale Serve instructions](https://tailscale.com/docs/reference/tailscale-cli/serve) to forward private HTTPS to `http://127.0.0.1:19783`. Public Funnel is outside the design.

Set the resulting HTTPS origin in CentreHub's Mac settings, then stop and start an idle bridge to apply it. The proxy must preserve the original Host and set `X-Forwarded-Proto: https`; current Tailscale Serve does this for an HTTP TCP upstream. CentreHub requires the exact configured origin and normal certificate validation. It does not install certificates, alter Tailscale configuration, or bypass iOS transport security.

Generate a pairing code on the Mac. Enter the HTTPS address, code and a device name in the phone app. Confirm that device's request on the Mac. The code expires; the phone receives a separate credential only after confirmation and saves it in Keychain. Revoke devices in Mac settings, or revoke the phone from its own connection screen.

## Conversations and recovery

- Search projects and conversations; create, rename, hide and show conversations without deleting provider history.
- Continue a saved conversation only after the original agent has finished or you have stopped it. CentreHub clearly labels this as handoff. It never silently forks, stops, or writes into a running terminal.
- View streamed text, Markdown/code, tool activity and provider-supplied diffs. Answer questions and approve or decline supported requests. Unsupported request types fail closed with a notice.
- Attach up to four PNG/JPEG/WebP/text/Markdown/PDF files, each at most 5 MiB. Attachments are validated and staged privately for their conversation.
- Foreground updates use authenticated event polling. Optional local notifications signal attention or completion without including conversation contents. Locking the phone or losing connectivity does not cancel a Mac run. Background push notifications are not included.
- The phone caches bounded recent history with iOS file protection. Offline approvals are disabled. A lost response preserves the message ID; an explicit retry uses that same ID. A bridge crash with ambiguous delivery requires checking provider history and deliberate reconciliation, never an automatic new prompt.

Mac state is under `~/Library/Application Support/CentreHub/bridge`, with private file permissions. Its admin credential is separate from phone credentials. Do not share that directory or commit it. Provider credentials are neither copied to the phone nor bundled in the app.

## Developer references

- [Bridge API and limits](docs/api.md)
- [Design](docs/superpowers/specs/2026-11-17-centrehub-design.md)
- [Implementation plan](docs/superpowers/plans/2026-11-17-centrehub.md)
- [Verification and blockers](docs/verification.md)

The live smoke command is opt-in, creates only a disposable project, and uses installed provider authentication. See `bridge/scripts/live-smoke.ts`. Automated provider fixtures do not prove live authentication or device connectivity.

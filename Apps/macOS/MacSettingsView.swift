import SwiftUI
import AppKit

struct MacSettingsView: View {
    @EnvironmentObject var hub: HubStore
    @EnvironmentObject var companion: Companion
    @Environment(\.dismiss) var dismiss
    @ViewState private var code: PairCode?
    @ViewState private var requests: [PairRequest] = []
    @ViewState private var devices: [HubDevice] = []
    @ViewState private var revoke: HubDevice?
    @ViewState private var stop = false
    var body: some View {
        VStack(spacing: 0) {
            HStack { Text("CentreHub setup").font(.title2.weight(.semibold)); Spacer(); if hub.connected { Button("Done") { dismiss() } } }.padding()
            Form {
                Section("Mac bridge") {
                    LabeledContent("State", value: hub.online ? "Connected" : companion.state)
                    Text("The Mac runs your agents. Keep it awake and connected for phone access. Closing this window or quitting CentreHub leaves the bridge and active work running.").foregroundStyle(.secondary)
                    runtime("Node", value: $companion.nodePath)
                    runtime("Codex", value: $companion.codexPath)
                    runtime("Claude", value: $companion.claudePath)
                    HStack {
                        Button("Start / reconnect") { Task { await companion.start() } }.disabled(companion.starting)
                        Button("Stop bridge…") { stop = true }.disabled(!hub.online)
                    }
                    if let error = companion.error { Text(error).foregroundStyle(.orange) }
                }
                Section("Private phone access") {
                    TextField("HTTPS address", text: $companion.publicOrigin, prompt: Text("https://your-mac.your-tailnet.ts.net"))
                    Text("Set up private Tailscale HTTPS forwarding to 127.0.0.1:19783. The proxy must preserve Host and set X-Forwarded-Proto to https. Public Funnel is not needed. Endpoint changes apply on the next bridge start.").font(.callout).foregroundStyle(.secondary)
                    if let actual = hub.status?.publicOrigin { LabeledContent("Active address", value: actual).textSelection(.enabled) }
                    else { Label("Phone access is not configured", systemImage: "iphone.slash").foregroundStyle(.secondary) }
                    Link("Tailscale private HTTPS setup", destination: URL(string: "https://tailscale.com/kb/1242/tailscale-serve")!)
                }
                Section("Allowed projects") {
                    ForEach(hub.projects) { project in
                        LabeledContent(project.name) { Text(project.path ?? "").font(.caption).textSelection(.enabled) }
                    }
                    Button("Add project folder…") { hub.chooseProject() }.disabled(!hub.online)
                    Text("Only projects added here appear on paired devices. Provider sandbox and approval rules still apply.").font(.caption).foregroundStyle(.secondary)
                }
                Section("Pair a phone") {
                    Button("Generate pairing code") { Task { await hub.run { code = try await hub.api!.request("v1/pairing/start", method: "POST", body: [:]) } } }.disabled(!hub.online || hub.status?.publicOrigin == nil)
                    if let code {
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            if context.date.timeIntervalSince1970 * 1000 < code.expiresAt {
                                Text(code.code).font(.system(.title, design: .monospaced)).textSelection(.enabled)
                                Text("Enter this code on your phone, then confirm its request here.").font(.caption)
                            } else { Text("Code expired. Generate another to pair.").foregroundStyle(.secondary) }
                        }
                    }
                    ForEach(requests.filter { $0.status == "pending" && $0.expiresAt > Date().timeIntervalSince1970 * 1000 }) { request in
                        HStack { Text(request.name); Spacer(); Button("Confirm this device") { Task { await hub.run { let _: OK = try await hub.api!.request("v1/pairing/\(request.id)/confirm", method: "POST", body: [:]); await loadDevices() } } } }
                    }
                }
                Section("Paired devices") {
                    ForEach(devices.filter { !$0.revoked }) { device in
                        HStack { Text(device.name); Spacer(); Button("Revoke…", role: .destructive) { revoke = device } }
                    }
                }
                Section("Attention") {
                    Toggle("Local notifications", isOn: Binding(get: { hub.notificationsEnabled }, set: { enabled in Task { await hub.run { try await hub.setNotifications(enabled) } } }))
                    Text("Receive a private alert when a conversation needs attention or finishes. Alerts contain no project names or conversation text.").font(.caption).foregroundStyle(.secondary)
                }
            }.formStyle(.grouped)
        }
        .frame(minWidth: 620, idealHeight: 720)
        .onAppear { companion.discoverRuntimes() }
        .onChange(of: companion.publicOrigin) { _, value in UserDefaults.standard.set(value, forKey: "publicOrigin") }
        .onChange(of: companion.nodePath) { _, value in UserDefaults.standard.set(value, forKey: "nodePath") }
        .onChange(of: companion.codexPath) { _, value in UserDefaults.standard.set(value, forKey: "codexPath") }
        .onChange(of: companion.claudePath) { _, value in UserDefaults.standard.set(value, forKey: "claudePath") }
        .task {
            while !Task.isCancelled {
                await loadDevices()
                do { try await Task.sleep(for: .seconds(2)) } catch { break }
            }
        }
        .confirmationDialog("Stop the Mac bridge?", isPresented: $stop, titleVisibility: .visible) {
            Button("Stop bridge", role: .destructive) { Task { do { try await companion.stop() } catch { companion.error = error.localizedDescription } } }
        } message: { Text("Phone connections will close. CentreHub refuses to stop while a conversation is active or its state is unknown.") }
        .confirmationDialog("Revoke this device?", isPresented: Binding(get: { revoke != nil }, set: { if !$0 { revoke = nil } }), titleVisibility: .visible) {
            if let device = revoke { Button("Revoke \(device.name)", role: .destructive) { Task { await hub.run { let _: OK = try await hub.api!.request("v1/devices/\(device.id)/revoke", method: "POST", body: [:]); revoke = nil; await loadDevices() } } } }
        }
    }
    private func runtime(_ name: String, value: Binding<String>) -> some View {
        HStack { TextField(name, text: value); Button("Choose…") {
            let panel = NSOpenPanel(); panel.canChooseDirectories = false; panel.canChooseFiles = true
            if panel.runModal() == .OK, let url = panel.url { value.wrappedValue = url.path }
        } }
    }
    private func loadDevices() async {
        guard hub.online, let api = hub.api else { return }
        do {
            let pending: PairList = try await api.request("v1/pairing")
            let list: DeviceList = try await api.request("v1/devices")
            requests = pending.requests; devices = list.devices
        } catch { companion.error = error.localizedDescription }
    }
}

extension HubStore {
    // Mac-only: phones can't enroll folders, so shared views call this behind #if os(macOS).
    func chooseProject() {
        let panel = NSOpenPanel(); panel.canChooseDirectories = true; panel.canChooseFiles = false; panel.prompt = "Allow project"
        if panel.runModal() == .OK, let url = panel.url {
            Task { await run {
                let _: HubProject = try await api!.request("v1/projects", method: "POST", body: ["name": url.lastPathComponent, "path": url.path])
                await refresh(includeStatus: true)
            } }
        }
    }
}

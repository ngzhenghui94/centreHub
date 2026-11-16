import SwiftUI

struct PhonePairingView: View {
    @EnvironmentObject var hub: HubStore
    @ViewState private var address = ""
    @ViewState private var code = ""
    @ViewState private var name = "My iPhone"
    @ViewState private var waiting = false
    @ViewState private var error: String?
    @ViewState private var pairing: Task<Void, Never>?
    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Image(systemName: "desktopcomputer.and.iphone").font(.system(size: 42)).padding(.vertical)
                    Text("Your Mac. Within reach.").font(.title2.weight(.semibold))
                    Text("Chat with Codex and Claude while they work on your Mac. Open CentreHub on the Mac to add a project and start pairing.")
                }
                Section("Private connection") {
                    TextField("https://your-mac.your-tailnet.ts.net", text: $address).keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled()
                    TextField("Pairing code from Mac", text: $code).textInputAutocapitalization(.characters).autocorrectionDisabled()
                    TextField("Device name", text: $name)
                    Text("Connect both devices to your private Tailscale network. CentreHub requires a trusted HTTPS address.").font(.caption).foregroundStyle(.secondary)
                }
                if waiting {
                    Section {
                        ProgressView("Confirm this device on your Mac")
                        Text("Keep this screen open. No access is granted until you confirm on the Mac.").font(.caption)
                        Button("Cancel pairing", role: .cancel) { pairing?.cancel(); waiting = false }
                    }
                } else {
                    Button("Request pairing") { pairing = Task { await pair() } }.disabled(address.isEmpty || code.isEmpty || name.isEmpty)
                }
                if let error { Section { Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(.orange) } }
            }.navigationTitle("CentreHub")
        }
        .onDisappear { pairing?.cancel() }
        .alert("CentreHub", isPresented: Binding(get: { hub.error != nil }, set: { if !$0 { hub.error = nil } })) { Button("OK") { hub.error = nil } } message: { Text(hub.error ?? "") }
    }
    private func pair() async {
        waiting = true; error = nil
        defer { waiting = false }
        do {
            let api = HubAPI(endpoint: try HubEndpoint(address, localAdmin: false))
            defer { api.close() }
            let ticket: PairTicket = try await api.request("v1/pairing/request", method: "POST", body: ["code": code.trimmingCharacters(in: .whitespacesAndNewlines), "name": name])
            while !Task.isCancelled && Date().timeIntervalSince1970 * 1000 < ticket.expiresAt {
                do {
                    var credential: PairCredential = try await api.request("v1/pairing/\(ticket.id)/claim", method: "POST", body: ["requestToken": ticket.requestToken])
                    credential.endpoint = api.endpoint.url.absoluteString
                    try CredentialStore.save(credential)
                    try hub.connect(address: api.endpoint.url.absoluteString, token: credential.token, admin: false, deviceID: credential.deviceId)
                    hub.startPolling(); code = ""
                    return
                } catch let failure as BridgeFailure where failure.status == 409 { }
                try await Task.sleep(for: .seconds(2))
            }
            if !Task.isCancelled { throw HubError.message("Pairing expired. Generate a new code on the Mac.") }
        } catch is CancellationError { }
        catch { self.error = error.localizedDescription }
    }
}

struct PhoneSettingsView: View {
    @EnvironmentObject var hub: HubStore
    @Environment(\.dismiss) var dismiss
    @ViewState private var confirm = false
    var body: some View {
        NavigationStack {
            Form {
                Section("Connection") {
                    Text(hub.online ? "Connected" : "Offline · showing cached history")
                    Text(hub.api?.endpoint.url.absoluteString ?? "").font(.caption).textSelection(.enabled)
                    Text("Your Mac must stay awake and connected. Locking the phone does not stop work. iOS may suspend updates while this app is in the background.").font(.callout).foregroundStyle(.secondary)
                }
                Section("Attention") {
                    Toggle("Local notifications", isOn: Binding(get: { hub.notificationsEnabled }, set: { enabled in Task { await hub.run { try await hub.setNotifications(enabled) } } }))
                    Text("Alerts contain no conversation text. They arrive while CentreHub can receive updates; background push is not included.").font(.caption).foregroundStyle(.secondary)
                }
                Section {
                    Button("Revoke and disconnect this device", role: .destructive) { confirm = true }.disabled(!hub.online)
                    Button("Forget local connection", role: .destructive) { Task { await hub.run { try await hub.disconnect(revoke: false); dismiss() } } }
                    Text("Forgetting only removes this phone's credentials and cached history. Revoke it on your Mac if the phone is offline.").font(.caption).foregroundStyle(.secondary)
                }
            }.navigationTitle("Connection")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } } }
            .confirmationDialog("Revoke this phone's access?", isPresented: $confirm, titleVisibility: .visible) {
                Button("Revoke and disconnect", role: .destructive) { Task { await hub.run { try await hub.disconnect(revoke: true); dismiss() } } }
            }
        }
    }
}

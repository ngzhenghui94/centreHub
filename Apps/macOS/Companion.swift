import AppKit
import SwiftUI

@MainActor final class Companion: ObservableObject {
    static let shared = Companion()
    let hub = HubStore()
    @Published var nodePath = UserDefaults.standard.string(forKey: "nodePath") ?? ""
    @Published var codexPath = UserDefaults.standard.string(forKey: "codexPath") ?? ""
    @Published var claudePath = UserDefaults.standard.string(forKey: "claudePath") ?? ""
    @Published var publicOrigin = UserDefaults.standard.string(forKey: "publicOrigin") ?? ""
    @Published var state = "Stopped"
    @Published var error: String?
    @Published var starting = false
    private var process: Process?
    let directory = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("CentreHub/bridge")

    func discoverRuntimes() {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let nvm = home.appendingPathComponent(".nvm/versions/node")
        let versions = ((try? FileManager.default.contentsOfDirectory(at: nvm, includingPropertiesForKeys: nil)) ?? []).sorted { $0.lastPathComponent.compare($1.lastPathComponent, options: .numeric) == .orderedDescending }
        if nodePath.isEmpty { nodePath = executable((["/opt/homebrew/bin/node", "/usr/local/bin/node"] + versions.map { $0.appendingPathComponent("bin/node").path })) }
        if codexPath.isEmpty { codexPath = executable([home.appendingPathComponent(".local/bin/codex").path, "/opt/homebrew/bin/codex", "/usr/local/bin/codex"]) }
        if claudePath.isEmpty { claudePath = executable([home.appendingPathComponent(".local/bin/claude").path, "/opt/homebrew/bin/claude", "/usr/local/bin/claude"]) }
    }
    private func executable(_ values: [String]) -> String { values.first { FileManager.default.isExecutableFile(atPath: $0) } ?? "" }
    func start() async {
        guard !starting else { return }
        starting = true; error = nil
        defer { starting = false }
        do {
            discoverRuntimes()
            if await connectExisting() { return }
            guard process?.isRunning != true else { throw HubError.message("Bridge is starting but has not answered yet. Check again shortly.") }
            for (name, path) in [("Node", nodePath), ("Codex", codexPath), ("Claude", claudePath)] {
                guard path.hasPrefix("/"), FileManager.default.isExecutableFile(atPath: path) else { throw HubError.message("Choose the installed \(name) executable in settings.") }
            }
            if !publicOrigin.isEmpty { _ = try HubEndpoint(publicOrigin, localAdmin: false) }
            guard let bridge = Bundle.main.url(forResource: "centrehub-bridge", withExtension: "mjs") else { throw HubError.message("Bridge is missing from this app. Rebuild and reinstall CentreHub.") }
            for (key, value) in [("nodePath", nodePath), ("codexPath", codexPath), ("claudePath", claudePath), ("publicOrigin", publicOrigin)] { UserDefaults.standard.set(value, forKey: key) }
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let child = Process()
            child.executableURL = URL(fileURLWithPath: nodePath)
            child.arguments = [bridge.path, "--state-dir", directory.path, "--codex", codexPath, "--claude", claudePath] + (publicOrigin.isEmpty ? [] : ["--public-origin", publicOrigin])
            var environment = ProcessInfo.processInfo.environment
            let parents = [nodePath, codexPath, claudePath].map { URL(fileURLWithPath: $0).deletingLastPathComponent().path }
            environment["PATH"] = (parents + ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]).joined(separator: ":")
            child.environment = environment
            child.standardOutput = FileHandle.nullDevice; child.standardError = FileHandle.nullDevice
            child.terminationHandler = { [weak self] process in Task { @MainActor in
                self?.state = "Bridge stopped (\(process.terminationStatus))"
                self?.hub.stopPolling()
            } }
            try child.run(); process = child; state = "Starting…"
            for _ in 0..<20 {
                if await connectExisting() { return }
                if !child.isRunning { throw HubError.message("Bridge exited during startup. Check runtime paths and the private endpoint address.") }
                try await Task.sleep(for: .milliseconds(250))
            }
            throw HubError.message("Bridge started but did not answer. Use Start to check again; no second bridge will be launched.")
        } catch { self.error = error.localizedDescription; state = "Setup needed" }
    }
    private func connectExisting() async -> Bool {
        do {
            let token = try String(contentsOf: directory.appendingPathComponent("admin-token"), encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
            let api = HubAPI(endpoint: try HubEndpoint("http://127.0.0.1:19783", localAdmin: true), token: token)
            defer { api.close() }
            let _: ProjectList = try await api.request("v1/projects")
            try hub.connect(address: "http://127.0.0.1:19783", token: token, admin: true)
            hub.startPolling(); state = "Running"
            return true
        } catch { return false }
    }
    func stop() async throws {
        guard let api = hub.api, hub.online else { throw HubError.message("Cannot stop while the bridge state is unknown.") }
        let _: OK = try await api.request("v1/shutdown", method: "POST", body: [:])
        hub.stopPolling(); state = "Stopped"
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        // The coordinator remains alive after closing the UI, preserving active work.
        .terminateNow
    }
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
}

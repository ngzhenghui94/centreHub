import Foundation

@main struct NetworkChecks {
    @MainActor static func main() async throws {
        let api = HubAPI(endpoint: try HubEndpoint(CommandLine.arguments[1], localAdmin: true), token: "native-test-credential")
        defer { api.close() }
        let projects: ProjectList = try await api.request("v1/projects")
        precondition(projects.projects.first?.id == "project")
        let message: MessageResult = try await api.request("v1/sessions/session/messages", method: "POST", body: ["id": "stable-id", "text": "A quoted \"message\" with\na newline", "attachmentIds": []])
        precondition(message.message.id == "stable-id")
        do {
            let _: OK = try await api.request("redirect")
            preconditionFailure("Redirect unexpectedly followed")
        } catch let failure as BridgeFailure { precondition(failure.status == 302) }
        let summary: JSONValue = try await api.request("summary")
        precondition(summary["redirected"] == .bool(false), "Credential redirect boundary failed")
        api.token = "invalid"
        do {
            let _: ProjectList = try await api.request("v1/projects")
            preconditionFailure("Missing authorization accepted")
        } catch let failure as BridgeFailure { precondition(failure.status == 401) }
        let cache = FileManager.default.temporaryDirectory.appendingPathComponent("centrehub-native-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: cache) }
        let hub = HubStore(cacheDirectory: cache)
        try hub.connect(address: CommandLine.arguments[1], token: "native-test-credential", admin: true)
        defer { hub.api?.close() }
        try await hub.select("retry-session")
        do { try await hub.send(text: "Accepted exactly once", attachments: []) }
        catch { throw HubError.message("REGRESSION: an acknowledged message was reported as failed after snapshot refresh") }
        precondition(hub.pending == nil, "Acknowledged message still pending")
        precondition(!hub.online, "Failed refresh must mark the view offline")
        let received: JSONValue = try await hub.api!.request("summary")
        precondition(received["accepted"] == .number(1), "Message submitted more than once")
        let eventsHub = HubStore(cacheDirectory: cache.appendingPathComponent("events"))
        try eventsHub.connect(address: CommandLine.arguments[1], token: "native-test-credential", admin: true)
        defer { eventsHub.api?.close() }
        try await eventsHub.select("event-A")
        let first = Task { await eventsHub.refresh() }
        var started = false
        for _ in 0..<100 {
            let state: JSONValue = try await eventsHub.api!.request("summary")
            if state["eventStarted"] == .bool(true) { started = true; break }
            try await Task.sleep(for: .milliseconds(5))
        }
        precondition(started, "Fixture event request never began")
        let overlapping = Task { await eventsHub.refresh() }
        try await eventsHub.select("event-B")
        let _: OK = try await eventsHub.api!.request("release-events")
        await first.value; await overlapping.value
        precondition(eventsHub.selected?.id == "event-B")
        precondition(eventsHub.events.isEmpty, "A's tool activity leaked into B")
        let state: JSONValue = try await eventsHub.api!.request("summary")
        precondition(state["eventRequests"] == .number(1), "Overlapping refresh requests were not serialized")
        let approvalsHub = HubStore(cacheDirectory: cache.appendingPathComponent("approvals"))
        try approvalsHub.connect(address: CommandLine.arguments[1], token: "native-test-credential", admin: true)
        defer { approvalsHub.api?.close() }
        try await approvalsHub.select("approval-session")
        let approval = approvalsHub.selected!.approvals[0]
        for choice in ["accept", "decline", "cancel"] { try await approvalsHub.approve(approval, choice: choice) }
        try await approvalsHub.approve(approval, choice: "answer", answers: ["question": ["A", "B"]])
        print("Native network checks passed: authorization, redirects, acknowledged-send recovery, event isolation, approval payloads")
    }
}

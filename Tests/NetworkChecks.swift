import Foundation

@main struct NetworkChecks {
    static func main() async throws {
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
        print("Native network checks passed: authorization, body encoding, decoding, redirect refusal, errors")
    }
}

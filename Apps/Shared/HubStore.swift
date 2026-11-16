import Foundation
import Combine

@MainActor final class HubStore: ObservableObject {
    @Published var projects: [HubProject] = []
    @Published var sessions: [HubSession] = []
    @Published var selected: HubSession?
    @Published var events: [HubEvent] = []
    @Published var status: HubStatus?
    @Published var online = false
    @Published var connected = false
    @Published var error: String?
    @Published var pending: PendingSend?
    @Published var showHidden = false
    @Published var working = false
    @Published var notificationsEnabled = UserDefaults.standard.bool(forKey: "attentionNotifications")
    var api: HubAPI?
    var localAdmin = false
    var deviceID: String?
    private var poll: Task<Void, Never>?
    private var connectionGeneration = 0
    private var refreshing = false
    private let cacheDirectory: URL
    init(cacheDirectory: URL = HubCache.directory) { self.cacheDirectory = cacheDirectory }

    func connect(address: String, token: String, admin: Bool, deviceID: String? = nil) throws {
        poll?.cancel(); poll = nil; connectionGeneration += 1
        api?.close()
        api = HubAPI(endpoint: try HubEndpoint(address, localAdmin: admin), token: token)
        localAdmin = admin; self.deviceID = deviceID; connected = true; online = false
        projects = []; sessions = []; selected = nil; events = []; pending = nil
        if let cache = HubCache.load(endpoint: address, directory: cacheDirectory) {
            projects = cache.projects; sessions = cache.sessions; selected = cache.selected; pending = cache.pending
        }
    }
    func restorePhone() {
        do {
            if let credential = try CredentialStore.load(), let endpoint = credential.endpoint {
                try connect(address: endpoint, token: credential.token, admin: false, deviceID: credential.deviceId)
            }
        } catch { self.error = error.localizedDescription }
    }
    func startPolling() {
        guard connected, poll == nil else { return }
        poll = Task {
            var count = 0
            while !Task.isCancelled {
                await refresh(includeStatus: count % 15 == 0)
                count += 1
                do { try await Task.sleep(for: .seconds(online ? 1.5 : 5)) } catch { break }
            }
        }
    }
    func stopPolling() { poll?.cancel(); poll = nil; online = false }
    func refresh(includeStatus: Bool = false) async {
        guard let api, !refreshing else { return }
        refreshing = true
        defer { refreshing = false }
        let generation = connectionGeneration
        do {
            let list: SessionList = try await api.request("v1/sessions", query: showHidden ? ["hidden": "true"] : [:])
            guard generation == connectionGeneration, !Task.isCancelled else { return }
            let previous = Dictionary(sessions.map { ($0.id, $0.status) }, uniquingKeysWith: { _, latest in latest })
            sessions = list.sessions
            if notificationsEnabled {
                for session in sessions where needsAttention(previous: previous[session.id], current: session.status) {
                    do { try await AttentionNotifications.post(sessionID: session.id, status: session.status) }
                    catch { self.error = "A local notification could not be delivered. Conversation status is still available in CentreHub." }
                }
            }
            if includeStatus || projects.isEmpty {
                let list: ProjectList = try await api.request("v1/projects")
                projects = list.projects
                status = try await api.request("v1/status")
            }
            if let current = selected {
                let page: EventPage = try await api.request("v1/sessions/\(current.id)/events", query: ["after": String(current.cursor)])
                guard generation == connectionGeneration, !Task.isCancelled else { return }
                if page.reset || !page.events.isEmpty || !online {
                    let fresh: HubSession
                    if let snapshot = page.snapshot { fresh = snapshot } else { fresh = try await api.request("v1/sessions/\(current.id)") }
                    guard generation == connectionGeneration, selected?.id == current.id else { return }
                    selected = fresh
                    selected?.cursor = page.cursor
                    let seen = Set(events.map(\.id))
                    events.append(contentsOf: page.events.filter { !seen.contains($0.id) && ["tool", "diff", "notice"].contains($0.type) })
                    events = Array(events.suffix(80))
                }
            }
            online = true
            try saveCache()
        } catch is CancellationError { return }
        catch {
            guard generation == connectionGeneration else { return }
            online = false
            if let failure = error as? BridgeFailure, failure.status == 401 { self.error = "Connection revoked or expired. Pair this device again."; stopPolling() }
        }
    }
    func saveCache() throws {
        guard let api else { return }
        var recent = selected
        recent?.transcript = Array((selected?.transcript ?? []).suffix(20)).map { TranscriptLine(role: $0.role, text: String($0.text.suffix(16384))) }
        recent?.messages = Array((selected?.messages ?? []).suffix(20))
        recent?.approvals = []
        try HubCache.save(CachedHub(endpoint: api.endpoint.url.absoluteString, projects: projects, sessions: Array(sessions.prefix(100)), selected: recent, pending: pending), directory: cacheDirectory)
    }
    func run(_ action: () async throws -> Void) async {
        guard !working else { return }
        working = true
        defer { working = false }
        do { try await action() } catch { self.error = error.localizedDescription }
    }
    func setNotifications(_ enabled: Bool) async throws {
        if enabled { try await AttentionNotifications.enable() }
        notificationsEnabled = enabled
        UserDefaults.standard.set(enabled, forKey: "attentionNotifications")
    }
    func select(_ id: String) async throws {
        guard let api else { return }
        let session: HubSession = try await api.request("v1/sessions/\(id)")
        selected = session; events = []; online = true
        try saveCache()
    }
    func create(project: String, provider: String, model: String, existing: String? = nil) async throws {
        guard let api else { return }
        var body: [String: Any] = ["projectId": project, "provider": provider]
        if !model.isEmpty { body["model"] = model }
        if let existing { body["existingId"] = existing; body["handoffConfirmed"] = true }
        let session: HubSession = try await api.request("v1/sessions", method: "POST", body: body)
        selected = session; events = []
        await refresh()
    }
    func send(text: String, attachments: [String]) async throws {
        guard online, let selected, !selected.busy, pending == nil else { throw HubError.message("Reconnect or resolve the previous message before sending.") }
        pending = PendingSend(id: UUID().uuidString, sessionID: selected.id, text: text, attachmentIDs: attachments)
        try saveCache()
        try await submitPending()
    }
    func submitPending() async throws {
        guard let api, let pending, online else { return }
        try saveCache()
        do {
            let _: MessageResult = try await api.request("v1/sessions/\(pending.sessionID)/messages", method: "POST", body: ["id": pending.id, "text": pending.text, "attachmentIds": pending.attachmentIDs])
        } catch let failure as BridgeFailure where [400, 403, 404, 409, 413].contains(failure.status) {
            self.pending = nil; try saveCache(); throw failure
        } catch {
            try saveCache()
            throw HubError.message("Delivery is uncertain. Your message is saved. Reconnect and check its status using the same message ID.")
        }
        self.pending = nil
        do { try saveCache() } catch { self.error = "Message accepted. The local cache could not be updated." }
        do { try await select(pending.sessionID) }
        catch { online = false; self.error = "Message accepted. Reconnect to see its progress." }
    }
    func update(title: String? = nil, hidden: Bool? = nil) async throws {
        guard let api, let selected else { return }
        var body: [String: Any] = [:]
        if let title { body["title"] = title }; if let hidden { body["hidden"] = hidden }
        self.selected = try await api.request("v1/sessions/\(selected.id)", method: "PATCH", body: body)
        await refresh()
    }
    func cancel() async throws {
        guard let api, let selected else { return }
        let _: OK = try await api.request("v1/sessions/\(selected.id)/cancel", method: "POST", body: [:])
        try await select(selected.id)
    }
    func approve(_ approval: HubApproval, choice: String, answers: [String: [String]] = [:]) async throws {
        guard let api, let selected, approval.canRespond(session: selected, online: online) else { throw HubError.message("This approval is offline or expired. Refresh the conversation.") }
        var body: [String: Any] = ["generation": approval.generation, "choice": choice]
        if choice == "answer" { body["answers"] = answers }
        let _: OK = try await api.request("v1/sessions/\(selected.id)/approvals/\(approval.id)", method: "POST", body: body)
        try await select(selected.id)
    }
    func reconcile() async throws {
        guard let api, let selected else { return }
        self.selected = try await api.request("v1/sessions/\(selected.id)/reconcile", method: "POST", body: ["handoffConfirmed": true])
        pending = nil; try saveCache()
    }
    func disconnect(revoke: Bool) async throws {
        if revoke, let api, let deviceID { let _: OK = try await api.request("v1/devices/\(deviceID)/revoke", method: "POST", body: [:]) }
        try CredentialStore.remove(); try HubCache.clear(directory: cacheDirectory)
        stopPolling(); connectionGeneration += 1; api?.close(); api = nil; connected = false
        projects = []; sessions = []; selected = nil; pending = nil; events = []; status = nil
    }
}

import Foundation

enum HubError: LocalizedError {
    case message(String)
    var errorDescription: String? { if case .message(let value) = self { return value }; return nil }
}

struct HubEndpoint {
    let url: URL
    init(_ value: String, localAdmin: Bool) throws {
        guard let parts = URLComponents(string: value.trimmingCharacters(in: .whitespacesAndNewlines)),
              let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil,
              parts.query == nil, parts.fragment == nil, ["", "/"].contains(parts.path),
              let url = parts.url else { throw HubError.message("Enter a server address without a path, password, or query.") }
        if localAdmin {
            guard parts.scheme == "http", ["127.0.0.1", "[::1]", "::1"].contains(host) else {
                throw HubError.message("Mac administration requires a loopback address.")
            }
        } else if parts.scheme != "https" {
            throw HubError.message("Phone connections require HTTPS with a trusted certificate.")
        }
        self.url = url
    }
}

enum JSONValue: Codable, Equatable {
    case string(String), number(Double), bool(Bool), object([String: JSONValue]), array([JSONValue]), null
    init(from decoder: Decoder) throws {
        let value = try decoder.singleValueContainer()
        if value.decodeNil() { self = .null }
        else if let x = try? value.decode(Bool.self) { self = .bool(x) }
        else if let x = try? value.decode(Double.self) { self = .number(x) }
        else if let x = try? value.decode(String.self) { self = .string(x) }
        else if let x = try? value.decode([String: JSONValue].self) { self = .object(x) }
        else { self = .array(try value.decode([JSONValue].self)) }
    }
    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .string(let x): try value.encode(x)
        case .number(let x): try value.encode(x)
        case .bool(let x): try value.encode(x)
        case .object(let x): try value.encode(x)
        case .array(let x): try value.encode(x)
        case .null: try value.encodeNil()
        }
    }
    var string: String? { if case .string(let x) = self { return x }; return nil }
    var array: [JSONValue] { if case .array(let x) = self { return x }; return [] }
    subscript(_ key: String) -> JSONValue { if case .object(let x) = self { return x[key] ?? .null }; return .null }
    var pretty: String {
        if case .string(let x) = self { return x }
        let encoder = JSONEncoder(); encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return (try? String(data: encoder.encode(self), encoding: .utf8)) ?? ""
    }
}

struct HubProject: Codable, Identifiable, Hashable { let id: String; let name: String; let path: String? }
struct HubModel: Codable, Identifiable, Hashable { let id: String; let name: String }
struct HubProvider: Codable, Identifiable { let id: String; let available: Bool; let liveAttachment: Bool; let models: [HubModel]; let error: String? }
struct HubStatus: Codable { let version: Int; let providers: [HubProvider]; let publicOrigin: String? }
struct ProviderIssue: Codable { let code: String; let message: String }
struct TranscriptLine: Codable { let role: String; let text: String }
struct HubAttachment: Codable, Identifiable { let id: String; let name: String; let mime: String; let size: Int }
struct HubMessage: Codable, Identifiable { let id: String; let text: String; let attachmentIds: [String]; let status: String; let createdAt: Double }
struct HubApproval: Codable, Identifiable {
    let id: String; let generation: Int; let title: String; let details: JSONValue; let choices: [String]
    let questions: JSONValue?; let expiresAt: Double; let status: String
    func canRespond(session: HubSession, online: Bool, now: Double = Date().timeIntervalSince1970 * 1000) -> Bool {
        online && session.generation == generation && status == "pending" && now < expiresAt && session.status == "waiting"
    }
}
struct HubSession: Codable, Identifiable {
    let id: String; let projectId: String; let provider: String; let providerSessionId: String
    var title: String; var hidden: Bool; let model: String?; var status: String; let ownership: String
    var updatedAt: Double; var generation: Int; var cursor: Int
    let lastError: ProviderIssue?
    var messages: [HubMessage] = []; var approvals: [HubApproval] = []
    var transcript: [TranscriptLine] = []; var attachments: [HubAttachment] = []
    enum CodingKeys: String, CodingKey { case id, projectId, provider, providerSessionId, title, hidden, model, status, ownership, updatedAt, generation, cursor, messages, approvals, transcript, attachments, lastError }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id); projectId = try c.decode(String.self, forKey: .projectId)
        provider = try c.decode(String.self, forKey: .provider); providerSessionId = try c.decode(String.self, forKey: .providerSessionId)
        title = try c.decode(String.self, forKey: .title); hidden = try c.decode(Bool.self, forKey: .hidden)
        model = try c.decodeIfPresent(String.self, forKey: .model); status = try c.decode(String.self, forKey: .status)
        ownership = try c.decode(String.self, forKey: .ownership); updatedAt = try c.decode(Double.self, forKey: .updatedAt)
        generation = try c.decode(Int.self, forKey: .generation); cursor = try c.decode(Int.self, forKey: .cursor)
        lastError = try c.decodeIfPresent(ProviderIssue.self, forKey: .lastError)
        messages = try c.decodeIfPresent([HubMessage].self, forKey: .messages) ?? []
        approvals = try c.decodeIfPresent([HubApproval].self, forKey: .approvals) ?? []
        transcript = try c.decodeIfPresent([TranscriptLine].self, forKey: .transcript) ?? []
        attachments = try c.decodeIfPresent([HubAttachment].self, forKey: .attachments) ?? []
    }
    var busy: Bool { ["working", "waiting", "uncertain"].contains(status) }
}
struct HubEvent: Codable, Identifiable { let id: Int; let type: String; let at: Double; let details: JSONValue? }
struct EventPage: Decodable { let events: [HubEvent]; let cursor: Int; let reset: Bool; let snapshot: HubSession? }
struct ProjectList: Decodable { let projects: [HubProject] }
struct SessionList: Decodable { let sessions: [HubSession] }
struct SavedSession: Decodable, Identifiable { let id: String; let title: String; let updatedAt: Double; let ownership: String }
struct SavedList: Decodable { let sessions: [SavedSession]; let liveAttachment: Bool }
struct History: Decodable { let transcript: [TranscriptLine]; let ownership: String }
struct PairCode: Decodable { let code: String; let expiresAt: Double }
struct PairRequest: Decodable, Identifiable { let id: String; let name: String; let expiresAt: Double; let status: String }
struct PairList: Decodable { let requests: [PairRequest] }
struct PairTicket: Decodable { let id: String; let requestToken: String; let expiresAt: Double }
struct PairCredential: Codable { let deviceId: String; let token: String; var endpoint: String? }
struct HubDevice: Decodable, Identifiable { let id: String; let name: String; let createdAt: Double; let revoked: Bool }
struct DeviceList: Decodable { let devices: [HubDevice] }
struct OK: Decodable { let ok: Bool }
struct MessageResult: Decodable { let message: HubMessage }
struct PendingSend: Codable { let id: String; let sessionID: String; let text: String; let attachmentIDs: [String] }

enum ApprovalAnswers {
    static func choose(_ choice: String, current: [String], multiple: Bool) -> [String] {
        if !multiple { return [choice] }
        return current.contains(choice) ? current.filter { $0 != choice } : current + [choice]
    }
}

func needsAttention(previous: String?, current: String) -> Bool {
    previous != nil && previous != current && ["waiting", "finished", "failed", "uncertain"].contains(current)
}

enum AttachmentPolicy {
    static let types = ["image/png", "image/jpeg", "image/webp", "text/plain", "text/markdown", "application/pdf"]
    static func accepts(name: String, mime: String, size: Int) -> Bool {
        !name.isEmpty && name.count <= 100 && name != "." && name != ".." &&
        !name.contains("/") && !name.contains("\\") && !name.contains(where: { $0.isNewline || $0.asciiValue.map { $0 < 32 } == true }) &&
        types.contains(mime) && size > 0 && size <= 5 * 1024 * 1024
    }
}

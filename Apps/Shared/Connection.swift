import Foundation
import Security

struct BridgeFailure: LocalizedError {
    let status: Int
    let message: String
    var errorDescription: String? { message }
}

final class HubAPI: NSObject, URLSessionTaskDelegate {
    let endpoint: HubEndpoint
    var token: String
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 20
        config.timeoutIntervalForResource = 40
        config.urlCache = nil
        config.httpCookieStorage = nil
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()
    init(endpoint: HubEndpoint, token: String = "") { self.endpoint = endpoint; self.token = token }
    func close() { session.invalidateAndCancel(); token = "" }
    func request<T: Decodable>(_ path: String, method: String = "GET", body: [String: Any]? = nil, query: [String: String] = [:]) async throws -> T {
        var parts = URLComponents(url: endpoint.url.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { parts.queryItems = query.map { URLQueryItem(name: $0.key, value: $0.value) } }
        var request = URLRequest(url: parts.url!)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if !token.isEmpty { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body { request.httpBody = try JSONSerialization.data(withJSONObject: body); request.setValue("application/json", forHTTPHeaderField: "Content-Type") }
        let (data, response) = try await session.data(for: request)
        guard let response = response as? HTTPURLResponse else { throw HubError.message("The Mac returned an invalid response.") }
        guard (200..<300).contains(response.statusCode) else {
            let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            throw BridgeFailure(status: response.statusCode, message: object?["error"] as? String ?? "Server request failed (\(response.statusCode)).")
        }
        return try JSONDecoder().decode(T.self, from: data)
    }
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        // Never send device credentials to a redirected destination.
        completionHandler(nil)
    }
}

enum CredentialStore {
    private static let key: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: "CentreHub", kSecAttrAccount as String: "paired-device"]
    static func load() throws -> PairCredential? {
        var query = key; query[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else { throw HubError.message("Keychain is unavailable. Unlock this device and try again.") }
        return try JSONDecoder().decode(PairCredential.self, from: data)
    }
    static func save(_ credential: PairCredential) throws {
        let data = try JSONEncoder().encode(credential)
        let attributes: [String: Any] = [kSecValueData as String: data, kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly]
        let status = SecItemUpdate(key as CFDictionary, attributes as CFDictionary)
        if status == errSecItemNotFound {
            let result = SecItemAdd(key.merging(attributes) { _, new in new } as CFDictionary, nil)
            guard result == errSecSuccess else { throw HubError.message("Could not securely save the device credential in Keychain.") }
        } else if status != errSecSuccess { throw HubError.message("Could not update the device credential in Keychain.") }
    }
    static func remove() throws {
        let status = SecItemDelete(key as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw HubError.message("Could not remove the Keychain credential.") }
    }
}

struct CachedHub: Codable {
    let endpoint: String
    var projects: [HubProject]
    var sessions: [HubSession]
    var selected: HubSession?
    var pending: PendingSend?
}
enum HubCache {
    static var directory: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("CentreHub")
    }
    static func load(endpoint: String, directory: URL) -> CachedHub? {
        let url = directory.appendingPathComponent("client-cache.json")
        guard let data = try? Data(contentsOf: url), data.count <= 8 * 1024 * 1024,
              let cached = try? JSONDecoder().decode(CachedHub.self, from: data), cached.endpoint == endpoint else { return nil }
        return cached
    }
    static func save(_ cached: CachedHub, directory: URL) throws {
        let url = directory.appendingPathComponent("client-cache.json")
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let data = try JSONEncoder().encode(cached)
        guard data.count <= 8 * 1024 * 1024 else { throw HubError.message("Conversation cache is full. Recent history remains available on the Mac.") }
        #if os(iOS)
        try data.write(to: url, options: [.atomic, .completeFileProtection])
        #else
        try data.write(to: url, options: [.atomic])
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        #endif
    }
    static func clear(directory: URL) throws {
        let url = directory.appendingPathComponent("client-cache.json")
        if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
    }
}

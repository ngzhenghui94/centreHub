import Foundation

@main struct NativeChecks {
    static func main() throws {
        precondition((try? HubEndpoint("https://example.ts.net", localAdmin: false)) != nil)
        for value in ["http://example.ts.net", "https://user:secret@example.ts.net", "https://example.ts.net/path", "https://example.ts.net?token=x", "https://example.ts.net#fragment"] {
            precondition((try? HubEndpoint(value, localAdmin: false)) == nil, "Unsafe endpoint accepted")
        }
        precondition((try? HubEndpoint("http://127.0.0.1:19783", localAdmin: true)) != nil)
        precondition((try? HubEndpoint("http://192.168.1.1:19783", localAdmin: true)) == nil)
        let source = Data(#"{"id":"s","projectId":"p","provider":"codex","providerSessionId":"native","title":"Chat","hidden":false,"status":"waiting","ownership":"managed","updatedAt":1000,"generation":3,"cursor":4,"messages":[],"transcript":[],"attachments":[],"approvals":[{"id":"a","generation":3,"title":"Run command?","details":{"command":"pwd"},"choices":["accept","decline"],"expiresAt":5000,"status":"pending"}]}"#.utf8)
        let session = try JSONDecoder().decode(HubSession.self, from: source)
        precondition(session.approvals[0].canRespond(session: session, online: true, now: 4000))
        precondition(!session.approvals[0].canRespond(session: session, online: false, now: 4000))
        precondition(!session.approvals[0].canRespond(session: session, online: true, now: 5000))
        var stale = session
        stale.generation = 4
        precondition(!session.approvals[0].canRespond(session: stale, online: true, now: 4000))
        let uncertain = PendingSend(id: "same-id", sessionID: "s", text: "hello", attachmentIDs: [])
        let restored = try JSONDecoder().decode(PendingSend.self, from: JSONEncoder().encode(uncertain))
        precondition(restored.id == uncertain.id, "Retry identity changed")
        precondition(AttachmentPolicy.accepts(name: "note.md", mime: "text/markdown", size: 128))
        precondition(!AttachmentPolicy.accepts(name: "../secret", mime: "text/plain", size: 128))
        precondition(!AttachmentPolicy.accepts(name: "big.png", mime: "image/png", size: 5 * 1024 * 1024 + 1))
        precondition(ApprovalAnswers.choose("B", current: ["A"], multiple: true) == ["A", "B"])
        precondition(ApprovalAnswers.choose("A", current: ["A", "B"], multiple: true) == ["B"])
        precondition(ApprovalAnswers.choose("B", current: ["A"], multiple: false) == ["B"])
        precondition(needsAttention(previous: "working", current: "waiting"))
        precondition(needsAttention(previous: "working", current: "finished"))
        precondition(!needsAttention(previous: nil, current: "finished"))
        precondition(!needsAttention(previous: "waiting", current: "waiting"))
        print("Native checks passed: endpoint trust, decoding, stale approvals, retry identity, attachment limits")
    }
}

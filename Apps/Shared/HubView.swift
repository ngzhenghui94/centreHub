import SwiftUI
import UniformTypeIdentifiers

struct HubView: View {
    @EnvironmentObject var hub: HubStore
    @ViewState private var selection: String?
    @ViewState private var search = ""
    @ViewState private var newChat = false
    @ViewState private var settings = false
    var body: some View {
        NavigationSplitView {
            List(selection: $selection) {
                Section {
                    Label(hub.online ? "Connected to Mac" : "Offline · cached history", systemImage: hub.online ? "checkmark.circle.fill" : "wifi.slash")
                        .font(.caption).foregroundStyle(hub.online ? .green : .secondary)
                }
                ForEach(hub.sessions.filter { search.isEmpty || $0.title.localizedCaseInsensitiveContains(search) }) { session in
                    NavigationLink(value: session.id) {
                        VStack(alignment: .leading, spacing: 5) {
                            Text(session.title).lineLimit(2)
                            HStack {
                                Text(session.provider.capitalized)
                                if session.hidden { Image(systemName: "eye.slash") }
                                Spacer()
                                Text(session.status.capitalized)
                            }.font(.caption).foregroundStyle(.secondary)
                        }.padding(.vertical, 3)
                    }
                }
            }
            .navigationTitle("CentreHub")
            .searchable(text: $search, prompt: "Find a conversation")
            .toolbar {
                ToolbarItem { Button { settings = true } label: { Label("Connection and settings", systemImage: "gearshape") } }
                ToolbarItem { Button { newChat = true } label: { Label("New conversation", systemImage: "square.and.pencil") }.disabled(!hub.online) }
                ToolbarItem { Menu { Toggle("Show hidden conversations", isOn: $hub.showHidden) } label: { Label("List options", systemImage: "line.3.horizontal.decrease") } }
            }
            .overlay { if hub.sessions.isEmpty { ContentUnavailableView("Your conversations", systemImage: "bubble.left.and.bubble.right", description: Text(hub.projects.isEmpty ? "Add a project on your Mac, then start a conversation." : "Start a new conversation or continue one from your Mac.")) } }
        } detail: {
            if let session = hub.selected { ChatView(session: session).id(session.id) }
            else { ContentUnavailableView("Keep your work within reach", systemImage: "desktopcomputer.and.iphone", description: Text("Choose a conversation. Codex and Claude run on your Mac.")) }
        }
        .onChange(of: selection) { _, id in if let id, id != hub.selected?.id { Task { await hub.run { try await hub.select(id) } } } }
        .onChange(of: hub.selected?.id) { _, id in selection = id }
        .onChange(of: hub.showHidden) { _, _ in Task { await hub.refresh() } }
        .sheet(isPresented: $newChat) { NewConversationView().environmentObject(hub) }
        .sheet(isPresented: $settings) {
            #if os(macOS)
            MacSettingsView().environmentObject(hub)
            #else
            PhoneSettingsView().environmentObject(hub)
            #endif
        }
        .alert("CentreHub", isPresented: Binding(get: { hub.error != nil }, set: { if !$0 { hub.error = nil } })) {
            Button("OK") { hub.error = nil }
        } message: { Text(hub.error ?? "") }
    }
}

struct NewConversationView: View {
    @EnvironmentObject var hub: HubStore
    @Environment(\.dismiss) var dismiss
    @ViewState private var project = ""
    @ViewState private var projectSearch = ""
    @ViewState private var provider = "codex"
    @ViewState private var model = ""
    @ViewState private var saved: [SavedSession] = []
    @ViewState private var handoff: SavedSession?
    @ViewState private var history: [TranscriptLine] = []
    @ViewState private var loading = false
    var body: some View {
        NavigationStack {
            Form {
                Section("Start a conversation") {
                    TextField("Find a project", text: $projectSearch)
                    Picker("Project", selection: $project) {
                        Text("Choose a project").tag("")
                        ForEach(hub.projects.filter { $0.id == project || projectSearch.isEmpty || $0.name.localizedCaseInsensitiveContains(projectSearch) }) { Text($0.name).tag($0.id) }
                    }
                    #if os(macOS)
                    Button("Add project folder…") { hub.chooseProject() }.disabled(!hub.online)
                    #else
                    if hub.projects.isEmpty {
                        Label("No projects yet. On your Mac, choose Add project folder in New conversation. It appears here automatically.", systemImage: "folder.badge.plus").foregroundStyle(.secondary)
                    }
                    #endif
                    Picker("Assistant", selection: $provider) { Text("Codex").tag("codex"); Text("Claude").tag("claude") }
                    Picker("Model", selection: $model) {
                        Text("Provider default").tag("")
                        ForEach(hub.status?.providers.first(where: { $0.id == provider })?.models ?? []) { Text($0.name).tag($0.id) }
                    }
                    if let info = hub.status?.providers.first(where: { $0.id == provider }), !info.available {
                        Label(info.error ?? "Provider unavailable. Check the Mac.", systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                    }
                    Button("Create conversation") { Task { await hub.run { try await hub.create(project: project, provider: provider, model: model); dismiss() } } }
                        .disabled(project.isEmpty || hub.working || !hub.online)
                }
                Section("Continue a saved conversation") {
                    Text("Finish or stop the original agent first. CentreHub continues its saved history; it cannot safely take over an arbitrary running terminal.").font(.callout).foregroundStyle(.secondary)
                    Button("Load saved conversations") { Task { await loadHistory() } }.disabled(project.isEmpty || loading)
                    if loading { ProgressView() }
                    ForEach(saved) { item in
                        Button(item.title) {
                            handoff = item; history = []
                            Task {
                                do {
                                    let result: History = try await hub.api!.request("v1/history/\(item.id)", query: ["projectId": project, "provider": provider])
                                    history = result.transcript
                                } catch { hub.error = error.localizedDescription }
                            }
                        }
                    }
                }
            }
            .formStyle(.grouped)
            .navigationTitle("New conversation")
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } } }
            .onChange(of: project) { _, _ in saved = []; handoff = nil }
            .onChange(of: provider) { _, _ in saved = []; handoff = nil; model = "" }
            .sheet(item: $handoff) { item in
                NavigationStack {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 16) {
                            Label("Handoff required", systemImage: "arrow.triangle.swap").font(.headline)
                            Text("Confirm that the original agent has finished or that you have stopped it. Its live state cannot be verified here. CentreHub will keep the saved conversation ID.")
                            ForEach(Array(history.suffix(20).enumerated()), id: \.offset) { _, line in
                                Text(line.role.capitalized).font(.caption).foregroundStyle(.secondary)
                                MarkdownBody(text: line.text)
                            }
                            Button("Original agent is stopped — continue here") {
                                Task { await hub.run { try await hub.create(project: project, provider: provider, model: model, existing: item.id); handoff = nil; dismiss() } }
                            }.buttonStyle(.borderedProminent).disabled(hub.working || !hub.online)
                        }.padding()
                    }.navigationTitle(item.title)
                    .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { handoff = nil } } }
                }.frame(idealWidth: 560, idealHeight: 550)
            }
        }.frame(idealWidth: 560, idealHeight: 560)
        .onAppear { project = hub.projects.first?.id ?? "" }
    }
    private func loadHistory() async {
        guard let api = hub.api else { return }
        loading = true; defer { loading = false }
        do { let result: SavedList = try await api.request("v1/history", query: ["projectId": project, "provider": provider]); saved = result.sessions }
        catch { hub.error = error.localizedDescription }
    }
}

struct ChatView: View {
    @EnvironmentObject var hub: HubStore
    let session: HubSession
    @ViewState private var draft = ""
    @ViewState private var attachments: [HubAttachment] = []
    @ViewState private var filePicker = false
    @ViewState private var rename = false
    @ViewState private var title = ""
    @ViewState private var reconcile = false
    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Label(session.provider.capitalized, systemImage: "terminal")
                Text(session.status.capitalized).foregroundStyle(.secondary)
                Spacer()
                if !hub.online { Label("Offline", systemImage: "wifi.slash").foregroundStyle(.orange) }
            }.font(.caption).padding()
            Divider()
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 20) {
                        if let issue = session.lastError { Label(issue.message, systemImage: "exclamationmark.triangle").foregroundStyle(.orange) }
                        ForEach(Array(session.transcript.enumerated()), id: \.offset) { index, line in
                            VStack(alignment: .leading, spacing: 7) {
                                HStack {
                                    Text(line.role == "user" ? "You" : session.provider.capitalized).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                                    Spacer()
                                    Button { copyText(line.text) } label: { Image(systemName: "doc.on.doc") }.buttonStyle(.plain).accessibilityLabel("Copy message")
                                }
                                MarkdownBody(text: line.text)
                            }.padding(.vertical, 3).id(index)
                        }
                        ForEach(session.messages.filter { ["sending", "uncertain", "failed", "cancelled"].contains($0.status) }) { message in
                            Label("Message \(message.status): \(message.text.prefix(120))", systemImage: message.status == "sending" ? "clock" : "exclamationmark.circle").font(.callout).foregroundStyle(.secondary)
                        }
                        if !hub.events.isEmpty {
                            DisclosureGroup("Tool activity (\(hub.events.count))") {
                                ForEach(hub.events) { event in
                                    VStack(alignment: .leading) {
                                        Text(event.type.capitalized).font(.caption.weight(.semibold))
                                        Text(event.details?.pretty ?? "").font(.system(.caption, design: .monospaced)).textSelection(.enabled)
                                    }.padding(.vertical, 4)
                                }
                            }
                        }
                        ForEach(session.approvals.filter { $0.status == "pending" }) { approval in
                            ApprovalView(approval: approval, session: session)
                        }
                        if session.status == "uncertain" {
                            Text("The Mac restarted before delivery was confirmed. Check the provider conversation before continuing.").foregroundStyle(.orange)
                            Button("Reconcile saved history…") { reconcile = true }.disabled(!hub.online)
                        }
                        if let pending = hub.pending, pending.sessionID == session.id {
                            Text("Saved message awaiting delivery confirmation. It will not be resent automatically.").font(.callout)
                            Button("Check delivery / retry same message") { Task { await hub.run { try await hub.submitPending(); draft = ""; attachments = [] } } }.disabled(!hub.online || hub.working)
                        }
                        Color.clear.frame(height: 1).id("bottom")
                    }.padding().frame(maxWidth: 900, alignment: .leading).frame(maxWidth: .infinity)
                }
                .onAppear { proxy.scrollTo("bottom", anchor: .bottom) }
            }
            Divider()
            VStack(alignment: .leading, spacing: 8) {
                if !attachments.isEmpty {
                    ForEach(attachments) { attachment in
                        HStack { Label(attachment.name, systemImage: "paperclip"); Button("Remove") { attachments.removeAll { $0.id == attachment.id } } }.font(.caption)
                    }
                }
                HStack(alignment: .bottom) {
                    Button { filePicker = true } label: { Image(systemName: "paperclip") }.accessibilityLabel("Attach image or file")
                        .disabled(!hub.online || hub.working || attachments.count >= 4 || session.busy)
                    TextField("Message \(session.provider.capitalized)", text: $draft, axis: .vertical).lineLimit(1...8).textFieldStyle(.roundedBorder)
                        .disabled(hub.pending?.sessionID == session.id)
                    if ["working", "waiting"].contains(session.status) {
                        Button { Task { await hub.run { try await hub.cancel() } } } label: { Label("Stop", systemImage: "stop.fill") }.disabled(!hub.online || hub.working)
                    } else {
                        Button { Task { await hub.run { try await hub.send(text: draft, attachments: attachments.map(\.id)); draft = ""; attachments = [] } } } label: { Image(systemName: "arrow.up.circle.fill").font(.title2) }
                            .accessibilityLabel("Send message").keyboardShortcut(.return, modifiers: .command)
                            .disabled(!hub.online || hub.working || session.busy || hub.pending != nil || (draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty))
                    }
                }
            }.padding()
        }
        .navigationTitle(session.title)
        .toolbar {
            ToolbarItem { Menu {
                Button("Rename") { title = session.title; rename = true }
                Button(session.hidden ? "Show in list" : "Hide from list") { Task { await hub.run { try await hub.update(hidden: !session.hidden) } } }
            } label: { Label("Conversation options", systemImage: "ellipsis.circle") }.disabled(!hub.online) }
        }
        .alert("Rename conversation", isPresented: $rename) {
            TextField("Title", text: $title)
            Button("Save") { Task { await hub.run { try await hub.update(title: title) } } }
            Button("Cancel", role: .cancel) {}
        }
        .confirmationDialog("Has the original run stopped?", isPresented: $reconcile, titleVisibility: .visible) {
            Button("It has stopped — reload saved history") { Task { await hub.run { try await hub.reconcile() } } }
        } message: { Text("This reloads provider history without resending the uncertain message. Do not continue while another client is still running this conversation.") }
        .fileImporter(isPresented: $filePicker, allowedContentTypes: [.png, .jpeg, .webP, .plainText, .pdf, UTType(filenameExtension: "md") ?? .plainText]) { result in
            Task { await hub.run { try await attach(result.get()) } }
        }
    }
    private func attach(_ url: URL) async throws {
        guard let api = hub.api else { return }
        let access = url.startAccessingSecurityScopedResource(); defer { if access { url.stopAccessingSecurityScopedResource() } }
        let values = try url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey, .isRegularFileKey])
        let mime = url.pathExtension.lowercased() == "md" ? "text/markdown" : values.contentType?.preferredMIMEType ?? "application/octet-stream"
        guard values.isRegularFile == true, AttachmentPolicy.accepts(name: url.lastPathComponent, mime: mime, size: values.fileSize ?? 0) else { throw HubError.message("Choose a PNG, JPEG, WebP, text, Markdown, or PDF file up to 5 MiB.") }
        let data = try Data(contentsOf: url)
        guard data.count <= 5 * 1024 * 1024 else { throw HubError.message("The attachment is too large.") }
        let attachment: HubAttachment = try await api.request("v1/sessions/\(session.id)/attachments", method: "POST", body: ["name": url.lastPathComponent, "mime": mime, "base64": data.base64EncodedString()])
        attachments.append(attachment)
    }
}

struct ApprovalView: View {
    @EnvironmentObject var hub: HubStore
    let approval: HubApproval
    let session: HubSession
    @ViewState private var answers: [String: [String]] = [:]
    var questions: [JSONValue] {
        if let value = approval.questions {
            return value.array.isEmpty ? value["questions"].array : value.array
        }
        return []
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label(approval.title, systemImage: "hand.raised").font(.headline)
            Text(approval.details.pretty).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
            ForEach(Array(questions.enumerated()), id: \.offset) { index, question in
                let key = question["id"].string ?? question["question"].string ?? String(index)
                VStack(alignment: .leading) {
                    Text(question["question"].string ?? question["header"].string ?? "Question")
                    ForEach(Array(question["options"].array.enumerated()), id: \.offset) { _, option in
                        let label = option["label"].string ?? option.string ?? "Option"
                        Button {
                            answers[key] = ApprovalAnswers.choose(label, current: answers[key] ?? [], multiple: question["multiSelect"] == .bool(true))
                        } label: {
                            Label(label, systemImage: (answers[key] ?? []).contains(label) ? "checkmark.circle.fill" : "circle")
                        }.buttonStyle(.bordered)
                    }
                    TextField("Your answer", text: Binding(get: { (answers[key] ?? []).joined(separator: ", ") }, set: { answers[key] = $0.isEmpty ? [] : [$0] })).textFieldStyle(.roundedBorder)
                }
            }
            TimelineView(.periodic(from: .now, by: 1)) { _ in
                ViewThatFits(in: .horizontal) {
                    HStack { buttons }
                    VStack(alignment: .leading) { buttons }
                }.disabled(!approval.canRespond(session: session, online: hub.online) || hub.working)
            }
        }.padding().background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
    }
    @ViewBuilder var buttons: some View {
        ForEach(approval.choices, id: \.self) { choice in
            Button(choice.capitalized) { Task { await hub.run { try await hub.approve(approval, choice: choice, answers: answers) } } }
                .buttonStyle(.bordered)
        }
    }
}

struct MarkdownBody: View {
    let text: String
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(text.components(separatedBy: "```").enumerated()), id: \.offset) { index, part in
                if index % 2 == 1 {
                    ScrollView(.horizontal) { Text(part).font(.system(.callout, design: .monospaced)).textSelection(.enabled).padding(10) }.background(.quaternary, in: RoundedRectangle(cornerRadius: 6))
                } else {
                    Text((try? AttributedString(markdown: part, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(part)).textSelection(.enabled)
                }
            }
        }
    }
}

func copyText(_ text: String) {
    #if os(macOS)
    NSPasteboard.general.clearContents(); NSPasteboard.general.setString(text, forType: .string)
    #else
    UIPasteboard.general.string = text
    #endif
}

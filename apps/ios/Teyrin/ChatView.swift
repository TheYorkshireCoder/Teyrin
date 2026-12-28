import PhotosUI
import QuickLook
import SwiftUI
import TeyrinCore

struct ChatView: View {
    @Environment(AppStore.self) private var store
    @State private var reporting: ChatMessage?
    @State private var preview: URL?

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                ForEach(store.chat.messages) { message in
                    MessageView(
                        message: message, isLive: message.id == store.chat.messages.last?.id && store.chat.isWorking,
                        open: open, report: { reporting = message }
                    )
                }
                if store.chat.isWorking {
                    LiveLine(text: ActivityText.current(
                        store.chat.messages.last.flatMap { $0.role == "assistant" ? $0 : nil },
                        isStopping: store.chat.isStopping, isWaiting: !approvals.isEmpty
                    ))
                }
                ForEach(approvals) { ApprovalCard(approval: $0) }
            }
            .padding(20)
            .frame(maxWidth: 720)
            .frame(maxWidth: .infinity)
        }
        .modifier(StartsAtTheEnd())
        .scrollDismissesKeyboard(.interactively)
        .overlay { if store.chat.messages.isEmpty { empty } }
        .background(Color.canvas)
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 0) {
                if store.connection == .offline { ConnectionBar() }
                Composer()
            }
            .background(Color.canvas)
        }
        .navigationTitle(store.chat.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if store.chat.isIncognito {
                ToolbarItem(placement: .topBarTrailing) { Image(systemName: "eye.slash").accessibilityLabel("Incognito") }
            }
        }
        .foregroundStyle(Color.ink)
        .sheet(item: $reporting) { ReportView(reply: $0.content) }
        .quickLookPreview($preview)
        .alert(
            "\(store.pendingOfflineCodePrompt?.computerName ?? "Your computer") is offline",
            isPresented: Binding(
                get: { store.pendingOfflineCodePrompt != nil },
                set: { if !$0 { store.dismissOfflineCodePrompt() } }
            )
        ) {
            Button("Ask in Cloud Chat now") {
                Task { await store.resolveOfflineCodePrompt(useCloudChat: true) }
            }
            Button("Keep for computer", role: .cancel) {
                Task { await store.resolveOfflineCodePrompt(useCloudChat: false) }
            }
        } message: {
            Text(
                "This chat is linked to \(store.pendingOfflineCodePrompt?.workspaceName ?? "a coding folder"). Ask in Cloud Chat now (without local files), or keep your message until your computer wakes up."
            )
        }
        .alert(
            "Switch AI provider?",
            isPresented: Binding(
                get: { store.pendingRouteSwitchPrompt != nil },
                set: { if !$0 { store.dismissRouteSwitchPrompt() } }
            )
        ) {
            Button("Switch & send") {
                Task { await store.resolveRouteSwitchPrompt(confirmSwitch: true) }
            }
            Button("Keep draft", role: .cancel) {
                Task { await store.resolveRouteSwitchPrompt(confirmSwitch: false) }
            }
        } message: {
            if let prompt = store.pendingRouteSwitchPrompt {
                Text(
                    "\(prompt.requestedModelLabel) isn't available for this Cloud Chat. Switch to \(prompt.fallbackModelLabel) and send?"
                        + (prompt.hasPriorHistory ? "\n\nEarlier messages in this conversation will be sent to the new provider." : "")
                )
            }
        }
    }

    private var approvals: [Approval] {
        store.approvals.filter { $0.conversationId != nil && $0.conversationId == store.chat.id }
    }

    private func open(_ artifact: ArtifactRef) {
        Task { preview = await store.download(artifact) }
    }

    @ViewBuilder private var empty: some View {
        if store.chat.isLoading {
            ProgressView()
        } else if store.chat.isIncognito {
            ContentUnavailableView(
                "Incognito chat", systemImage: "eye.slash",
                description: Text("Not saved to your history or Teyrin's memory. It is cleared when you leave.")
            )
        } else if let reconnect = store.chat.reconnectPrompt {
            ContentUnavailableView(
                store.chat.title, systemImage: "desktopcomputer",
                description: Text(reconnect)
            )
        } else {
            VStack(spacing: 18) {
                Image(.mark).resizable().frame(width: 64, height: 64).accessibilityHidden(true)
                Text("What can I help with?").font(.title2.bold())
                VStack(spacing: 10) {
                    ForEach(["Summarise my day", "What needs my attention?", "Help me draft a message"], id: \.self) { text in
                        Button(text) { store.chat.draft = text }.buttonStyle(QuietButton())
                    }
                }
                .frame(maxWidth: 320)
            }
            .padding(24)
        }
    }
}

/// Opens at the newest message and stays there while a reply is written,
/// unless the owner has scrolled up to read.
private struct StartsAtTheEnd: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 18, *) {
            content.defaultScrollAnchor(.bottom).defaultScrollAnchor(.top, for: .alignment)
        } else {
            content.defaultScrollAnchor(.bottom)
        }
    }
}

private struct LiveLine: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let text: String

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "sparkle").foregroundStyle(Color.accentColor)
                .symbolEffect(.pulse, isActive: !reduceMotion).accessibilityHidden(true)
            Text(text).font(.subheadline).foregroundStyle(Color.muted).contentTransition(.opacity)
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.updatesFrequently)
    }
}

private struct Composer: View {
    @Environment(AppStore.self) private var store
    @FocusState private var isWriting: Bool
    @State private var isPickingPhotos = false
    @State private var isPickingFiles = false
    @State private var isShowingOptions = false
    @State private var photos: [PhotosPickerItem] = []

    var body: some View {
        @Bindable var store = store
        VStack(alignment: .leading, spacing: 8) {
            if !store.activeSendDestinationLabel.isEmpty {
                HStack(spacing: 8) {
                    Text(store.activeSendDestinationLabel)
                        .font(.caption)
                        .foregroundStyle(Color.muted)
                        .lineLimit(1)
                    if store.isCloudChatActive, store.phase == .paired, store.connection == .connected, !store.hostName.isEmpty {
                        Spacer(minLength: 4)
                        Button("Use \(store.hostName)") {
                            store.setPreferCloudChat(false)
                        }
                        .font(.caption.weight(.medium))
                        .buttonStyle(.plain)
                        .foregroundStyle(Color.accentColor)
                    }
                }
                .padding(.horizontal, 6)
                .padding(.top, 2)
            }
            if !store.chat.attachments.isEmpty { attachments }
            TextField("Message Teyrin", text: $store.chat.draft, axis: .vertical)
                .lineLimit(1...8)
                .focused($isWriting)
                .padding(.horizontal, 6)
                .padding(.top, 6)
            HStack(spacing: 4) {
                if !store.chat.isIncognito || store.capabilities.incognitoAttachmentsV1 {
                    Menu {
                        Button("Photos", systemImage: "photo") { isPickingPhotos = true }
                        Button("Files", systemImage: "folder") { isPickingFiles = true }
                    } label: {
                        Image(systemName: "plus").frame(width: 44, height: 44).contentShape(.rect)
                    }
                    .accessibilityLabel("Add a photo or file")
                }
                Button { isShowingOptions = true } label: {
                    Label(summary, systemImage: "slider.horizontal.3").font(.footnote).lineLimit(1)
                        .frame(minHeight: 44).contentShape(.rect)
                }
                .foregroundStyle(Color.muted)
                .accessibilityHint("Change model, project or folder")
                Spacer()
                sendButton
            }
        }
        .padding(8)
        .background(Color.surface, in: .rect(cornerRadius: 24))
        .overlay { RoundedRectangle(cornerRadius: 24).strokeBorder(Color.line) }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .frame(maxWidth: 744)
        .frame(maxWidth: .infinity)
        .photosPicker(isPresented: $isPickingPhotos, selection: $photos, maxSelectionCount: 5, matching: .images)
        .onChange(of: photos) { _, picked in
            guard !picked.isEmpty else { return }
            photos = []
            Task { for item in picked { await add(item) } }
        }
        .fileImporter(isPresented: $isPickingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) {
            if case .success(let urls) = $0 { urls.forEach(add) }
        }
        .sheet(isPresented: $isShowingOptions) { ChatOptions() }
    }

    private var summary: String {
        let model = store.models.first { $0.value == store.selectedModel }?.label ?? "Auto"
        let mode = ChatMode(rawValue: store.selectedMode) ?? .auto
        return mode == .auto ? model : "\(model) · \(mode.label)"
    }

    @ViewBuilder private var sendButton: some View {
        if store.chat.activeRunId != nil {
            Button { Task { await store.stop() } } label: { circle("stop.fill") }
                .disabled(store.chat.isStopping).accessibilityLabel("Stop")
        } else {
            let isEmpty = store.chat.draft.allSatisfy(\.isWhitespace) && store.chat.attachments.isEmpty
            Button {
                isWriting = false
                Task { await store.send() }
            } label: { circle("arrow.up") }
                .disabled(isEmpty || store.chat.isSending)
                .opacity(isEmpty || store.chat.isSending ? 0.35 : 1)
                .accessibilityLabel("Send")
        }
    }

    private func circle(_ symbol: String) -> some View {
        Image(systemName: symbol).font(.body.weight(.bold)).foregroundStyle(Color.onAccent)
            .frame(width: 36, height: 36).background(Color.accentColor, in: .circle)
            .frame(width: 44, height: 44).contentShape(.rect)
    }

    private var attachments: some View {
        ScrollView(.horizontal) {
            HStack {
                ForEach(store.chat.attachments) { attachment in
                    HStack(spacing: 2) {
                        Text(attachment.fileName).font(.footnote).lineLimit(1).frame(maxWidth: 180)
                        Button { store.chat.attachments.removeAll { $0.id == attachment.id } } label: {
                            Image(systemName: "xmark").font(.caption.bold()).frame(width: 36, height: 36)
                        }
                        .accessibilityLabel("Remove \(attachment.fileName)")
                    }
                    .padding(.leading, 12)
                    .background(Color.sunken, in: .capsule)
                }
            }
        }
        .scrollIndicators(.hidden)
    }

    private func add(_ item: PhotosPickerItem) async {
        guard let data = try? await item.loadTransferable(type: Data.self) else {
            return store.notice = "That photo couldn't be opened."
        }
        // Drawn again as a JPEG: every model can read it, and where and when it
        // was taken isn't sent along.
        guard let image = UIImage(data: data), let jpeg = image.scaled(to: 2_048).jpegData(compressionQuality: 0.85) else {
            return store.notice = "That photo couldn't be opened."
        }
        add(Attachment(fileName: "Photo \(store.chat.attachments.count + 1).jpg", mimeType: "image/jpeg", data: jpeg))
    }

    private func add(_ url: URL) {
        let isScoped = url.startAccessingSecurityScopedResource()
        defer { if isScoped { url.stopAccessingSecurityScopedResource() } }
        let values = try? url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey])
        guard (values?.fileSize ?? 0) <= limit else { return tooBig(url.lastPathComponent) }
        guard let data = try? Data(contentsOf: url) else { return store.notice = "That file couldn't be opened." }
        let type = values?.contentType?.preferredMIMEType ?? "application/octet-stream"
        add(Attachment(fileName: url.lastPathComponent, mimeType: type, data: data))
    }

    private func add(_ attachment: Attachment) {
        guard attachment.data.count <= limit else { return tooBig(attachment.fileName) }
        guard store.chat.attachments.count < 5 else { return store.notice = "You can send five files at a time." }
        store.chat.attachments.append(attachment)
    }

    private var limit: Int { store.chat.isIncognito ? Attachment.maxIncognitoBytes : Attachment.maxBytes }

    private func tooBig(_ name: String) {
        store.notice = "\(name) is too big. Files can be up to \(limit / 1024 / 1024) MB."
    }
}

extension UIImage {
    fileprivate func scaled(to longest: CGFloat) -> UIImage {
        let scale = min(1, longest / max(size.width * self.scale, size.height * self.scale))
        let target = CGSize(width: size.width * self.scale * scale, height: size.height * self.scale * scale)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: target, format: format).image { _ in draw(in: CGRect(origin: .zero, size: target)) }
    }
}

enum ChatMode: String, CaseIterable, Identifiable {
    case auto, ask, plan, build

    var id: String { rawValue }
    var label: String { rawValue.capitalized }
}

private struct ChatOptions: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        @Bindable var store = store
        NavigationStack {
            Form {
                Section {
                    Picker("Model", selection: $store.selectedModel) {
                        Text("Auto").tag("auto")
                        ForEach(store.models.filter { $0.value != "auto" }) { model in
                            Text(model.local ? "\(model.label) (on your computer)" : model.label).tag(model.value)
                        }
                    }
                    .pickerStyle(.navigationLink)
                    if store.chat.isIncognito {
                        Toggle("Only use models on my computer", isOn: $store.chat.isLocalOnly)
                    }
                } footer: {
                    Text("Auto lets Teyrin choose a model for each message.")
                }
                if store.capabilities.chatModesV1 {
                    Section {
                        Picker("Mode", selection: $store.selectedMode) {
                            ForEach(ChatMode.allCases) { Text($0.label).tag($0.rawValue) }
                        }
                        .pickerStyle(.segmented)
                    } header: { Text("Mode") } footer: {
                        Text("Ask answers without changing anything. Plan agrees the steps first. Build does the work.")
                    }
                }
                if !store.chat.isIncognito, store.chat.id == nil, !store.projects.isEmpty {
                    Section {
                        Picker("Project", selection: Binding(
                            get: { store.activeProjectId }, set: { id in Task { await store.select(project: id) } }
                        )) {
                            ForEach(store.projects) { Text($0.name).tag($0.id) }
                        }
                        .pickerStyle(.navigationLink)
                    } footer: {
                        Text("This also changes the project open on your computer.")
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.canvas)
            .navigationTitle("Chat options")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
}

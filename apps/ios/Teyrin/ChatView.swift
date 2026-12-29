import PhotosUI
import QuickLook
import SwiftUI
import TeyrinCore

struct ChatView: View {
    @Environment(AppStore.self) private var store
    @State private var reporting: ChatMessage?
    @State private var preview: URL?
    @State private var viewingArtifact: DetectedArtifact?
    @State private var viewingImage: PresentedGeneratedImage?
    @State private var isShowingVoice = false
    @State private var isEditingLastUser = false
    @State private var editedPromptText = ""

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 24) {
                if store.isGoogleWorkspaceIsolated(store.chat.id) {
                    HStack(spacing: 8) {
                        Image(systemName: "lock.shield")
                            .foregroundStyle(Color.accentColor)
                        Text("Google Workspace chat · Locked to zero-retention Teyrin models · Excluded from Cloud Sync & Personal Memories")
                            .font(.caption)
                            .foregroundStyle(Color.muted)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
                if !store.chat.isIncognito,
                   !store.isGoogleWorkspaceIsolated(store.chat.id),
                   let activeProject = store.project(for: store.chat.id)
                {
                    HStack(spacing: 6) {
                        Image(systemName: "folder")
                            .foregroundStyle(Color.accentColor)
                        Text("Project: \(activeProject.name)")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Color.muted)
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(Color.surface, in: Capsule())
                }
                ForEach(store.chat.messages) { message in
                    MessageView(
                        message: message,
                        isLive: message.id == store.chat.messages.last?.id && store.chat.isWorking,
                        canEditUser: store.canEditLastUserMessage && message.id == store.latestUserMessageId,
                        canRegenerateAssistant: store.canRegenerateLastAssistantMessage && message.id == store.latestAssistantMessageId,
                        open: open,
                        openDocument: { artifact in viewingArtifact = artifact },
                        openGeneratedImage: { attachment, url in
                            viewingImage = PresentedGeneratedImage(attachment: attachment, fileURL: url)
                        },
                        editUser: {
                            editedPromptText = message.content
                            isEditingLastUser = true
                        },
                        regenerateAssistant: {
                            Task { await store.regenerateLastAssistantMessage() }
                        },
                        report: { reporting = message }
                    )
                }
                if store.chat.isWorking {
                    LiveLine(text: ActivityText.current(
                        store.chat.messages.last.flatMap { $0.role == "assistant" ? $0 : nil },
                        isStopping: store.chat.isStopping,
                        isWaiting: !approvals.isEmpty || !cloudApprovals.isEmpty || !externalApprovals.isEmpty
                    ))
                }
                ForEach(approvals) { ApprovalCard(approval: $0) }
                ForEach(cloudApprovals) { cloudApproval in
                    CloudConnectorApprovalCard(approval: cloudApproval)
                }
                ForEach(externalApprovals) { extApproval in
                    ExternalToolApprovalCard(approval: extApproval)
                }
                ForEach(memorySuggestions) { suggestion in
                    PendingMemorySuggestionCard(suggestion: suggestion)
                }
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
                Composer(onStartVoice: { isShowingVoice = true })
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
        .sheet(item: $viewingArtifact) { ArtifactViewerSheet(artifact: $0) }
        .fullScreenCover(item: $viewingImage) { item in
            GeneratedImageLightboxSheet(attachment: item.attachment, fileURL: item.fileURL)
        }
        .fullScreenCover(isPresented: $isShowingVoice) {
            VoiceConversationView(autoStartListening: true)
        }
        .sheet(isPresented: $isEditingLastUser) {
            NavigationStack {
                Form {
                    Section("Edit your message") {
                        TextField("Message", text: $editedPromptText, axis: .vertical)
                            .lineLimit(3...10)
                    }
                }
                .navigationTitle("Edit & resend")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { isEditingLastUser = false }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Resend") {
                            let nextText = editedPromptText
                            isEditingLastUser = false
                            Task { await store.editAndResendLastUserMessage(nextText) }
                        }
                        .disabled(editedPromptText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }
            .presentationDetents([.medium])
        }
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
        .alert(
            "Switch to a vision model?",
            isPresented: Binding(
                get: { store.pendingVisionModelSwitchPrompt != nil },
                set: { if !$0 { store.dismissVisionModelSwitchPrompt() } }
            )
        ) {
            if let visionPrompt = store.pendingVisionModelSwitchPrompt {
                Button("Switch to \(visionPrompt.visionModelLabel) & send") {
                    Task { await store.resolveVisionModelSwitchPrompt(confirmSwitch: true) }
                }
            }
            Button("Keep draft", role: .cancel) {
                Task { await store.resolveVisionModelSwitchPrompt(confirmSwitch: false) }
            }
        } message: {
            if let visionPrompt = store.pendingVisionModelSwitchPrompt {
                Text("\(visionPrompt.currentModelLabel) is text-only and cannot read photos. Switch to \(visionPrompt.visionModelLabel) to send your attached photo?")
            }
        }
    }

    private var approvals: [Approval] {
        store.approvals.filter { $0.conversationId != nil && $0.conversationId == store.chat.id }
    }

    private var cloudApprovals: [CloudConnectorApproval] {
        store.pendingCloudApprovals(for: store.chat.id)
    }

    private var externalApprovals: [PendingExternalToolApproval] {
        store.pendingExternalToolApprovals(for: store.chat.id)
    }

    private var memorySuggestions: [PersonalMemoryRecord] {
        store.pendingMemorySuggestions(for: store.chat.id)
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

/// Full, expandable Rule 3 approval card for opt-in Cloud Connectors.
/// Renders ALL structured `displayFields` (recipient, amount, account/repo,
/// subject, complete body, destination endpoint) — NEVER hides text after 80
/// chars, offers inline expansion AND a complete-payload sheet, and honours
/// Face ID / passcode approval checks.
private struct CloudConnectorApprovalCard: View {
    @Environment(AppStore.self) private var store
    @State private var isExpanded = true
    @State private var isShowingFullSheet = false
    @State private var isDeciding = false
    let approval: CloudConnectorApproval

    var body: some View {
        let fields = approval.effectiveDisplayFields
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Label("\(approval.executionBadge) · Needs approval", systemImage: "hand.raised.fill")
                    .labelStyle(CloseLabel())
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color.warning)
                Spacer()
                if let rev = approval.connectorRevision {
                    Text("Rev \(rev)")
                        .font(.caption2)
                        .foregroundStyle(Color.muted)
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("\(approval.connectorName) · \(approval.toolName)")
                    .font(.headline)
                    .fixedSize(horizontal: false, vertical: true)
                if !approval.summary.isEmpty {
                    Text(approval.summary)
                        .font(.subheadline)
                        .foregroundStyle(Color.muted)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if approval.zdrRequired {
                Label("Google Workspace zero-retention isolation active", systemImage: "lock.shield")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(Color.accentColor)
            }

            if !fields.isEmpty {
                DisclosureGroup(isExpanded: $isExpanded) {
                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(fields.indices, id: \.self) { idx in
                            let field = fields[idx]
                            VStack(alignment: .leading, spacing: 2) {
                                Text(field.label)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Color.muted)
                                Text(field.value)
                                    .font(.subheadline)
                                    .foregroundStyle(Color.ink)
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                            .padding(10)
                            .background(Color.sunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                    }
                    .padding(.top, 6)
                } label: {
                    Text(isExpanded ? "Full action details" : "Show full action details (\(fields.count) fields)")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(Color.ink)
                }
            }

            if !approval.fullPayloadPrettyJson.isEmpty {
                Button("Inspect exact payload & digest") {
                    isShowingFullSheet = true
                }
                .font(.footnote.weight(.medium))
                .buttonStyle(LinkButton())
            }

            HStack(spacing: 10) {
                Button("Deny", role: .destructive) {
                    decide(approve: false)
                }
                .buttonStyle(.bordered)
                .disabled(store.cloudConnectorBusy || isDeciding)

                Button("Approve & run") {
                    decide(approve: true)
                }
                .buttonStyle(.borderedProminent)
                .disabled(store.cloudConnectorBusy || isDeciding)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(Color.warning.opacity(0.5)) }
        .sheet(isPresented: $isShowingFullSheet) {
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        ForEach(fields.indices, id: \.self) { idx in
                            let field = fields[idx]
                            VStack(alignment: .leading, spacing: 3) {
                                Text(field.label).font(.caption.weight(.semibold)).foregroundStyle(Color.muted)
                                Text(field.value)
                                    .font(.body)
                                    .textSelection(.enabled)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        if !approval.fullPayloadPrettyJson.isEmpty {
                            Text("Exact pinned JSON")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Color.muted)
                            Text(approval.fullPayloadPrettyJson)
                                .font(.footnote.monospaced())
                                .textSelection(.enabled)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(12)
                                .background(Color.codeBackground, in: RoundedRectangle(cornerRadius: 12))
                        }
                        Text("Digest: \(approval.argsDigest)")
                            .font(.caption2.monospaced())
                            .foregroundStyle(Color.muted)
                            .textSelection(.enabled)
                    }
                    .padding(20)
                }
                .background(Color.canvas)
                .navigationTitle("\(approval.connectorName) · \(approval.toolName)")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Done") { isShowingFullSheet = false }
                    }
                }
            }
        }
    }

    private func decide(approve: Bool) {
        isDeciding = true
        Task {
            defer { isDeciding = false }
            if approve, store.asksForFace {
                guard await Owner.isHere(reason: "Approve \(approval.toolName) on \(approval.connectorName)") else {
                    return
                }
            }
            await store.resolveCloudConnectorApproval(approval, approve: approve)
        }
    }
}

/// Finding 1 (Rule 2): Explicit one-tap confirmation card shown whenever the model
/// asks to open an unapproved URL or send a search/weather/image request after
/// private connector data entered the conversation.
private struct ExternalToolApprovalCard: View {
    @Environment(AppStore.self) private var store
    @State private var isDeciding = false
    let approval: PendingExternalToolApproval

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Label("External request · Needs confirmation", systemImage: "shield.lefthalf.filled")
                .labelStyle(CloseLabel())
                .font(.caption.weight(.semibold))
                .foregroundStyle(Color.warning)

            VStack(alignment: .leading, spacing: 4) {
                Text(approval.title)
                    .font(.headline)
                    .fixedSize(horizontal: false, vertical: true)
                Text(approval.reason)
                    .font(.footnote)
                    .foregroundStyle(Color.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            ForEach(approval.displayFields.indices, id: \.self) { idx in
                let field = approval.displayFields[idx]
                VStack(alignment: .leading, spacing: 2) {
                    Text(field.label)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Color.muted)
                    Text(field.value)
                        .font(.subheadline)
                        .foregroundStyle(Color.ink)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(10)
                .background(Color.sunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            }

            HStack(spacing: 10) {
                Button("Deny", role: .destructive) {
                    decide(approve: false)
                }
                .buttonStyle(.bordered)
                .disabled(isDeciding)

                Button("Approve") {
                    decide(approve: true)
                }
                .buttonStyle(.borderedProminent)
                .disabled(isDeciding)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.surface, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 20, style: .continuous).strokeBorder(Color.warning.opacity(0.5)) }
    }

    private func decide(approve: Bool) {
        isDeciding = true
        Task {
            defer { isDeciding = false }
            await store.resolveExternalToolApproval(approval, approve: approve)
        }
    }
}

/// Finding 1 (Rule 2): Inline confirmation prompt for model-suggested Personal Memories.
/// Suggestions stay inactive, unsynced, and uninjected until the user explicitly taps Save.
private struct PendingMemorySuggestionCard: View {
    @Environment(AppStore.self) private var store
    @State private var isSaving = false
    let suggestion: PersonalMemoryRecord

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("Memory suggestion · Not saved yet", systemImage: "brain")
                .labelStyle(CloseLabel())
                .font(.caption.weight(.semibold))
                .foregroundStyle(Color.accentColor)

            Text(suggestion.text)
                .font(.subheadline)
                .foregroundStyle(Color.ink)
                .fixedSize(horizontal: false, vertical: true)

            Text("Category: \(suggestion.category.capitalized) · Tap Save to remember this across chats.")
                .font(.caption)
                .foregroundStyle(Color.muted)

            HStack(spacing: 10) {
                Button("Dismiss", role: .destructive) {
                    store.dismissPendingMemorySuggestion(id: suggestion.id)
                }
                .buttonStyle(.bordered)
                .disabled(isSaving)

                Button("Save") {
                    isSaving = true
                    Task {
                        defer { isSaving = false }
                        _ = await store.confirmPendingMemorySuggestion(id: suggestion.id)
                    }
                }
                .buttonStyle(.borderedProminent)
                .disabled(isSaving)
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(Color.line) }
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

private struct PresentedGeneratedImage: Identifiable {
    let attachment: GeneratedImageAttachment
    let fileURL: URL
    var id: String { attachment.id }
}

private struct Composer: View {
    @Environment(AppStore.self) private var store
    let onStartVoice: () -> Void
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
            if hasPhotoOnTextOnlyCloudModel, let visionOpt = store.firstAvailableVisionModel {
                HStack(spacing: 8) {
                    Image(systemName: "photo.badge.exclamationmark")
                        .foregroundStyle(Color.warning)
                    Text("Current model is text-only for photos.")
                        .font(.caption)
                        .foregroundStyle(Color.muted)
                    Spacer(minLength: 4)
                    Button("Switch to \(visionOpt.label)") {
                        store.selectedModel = visionOpt.value
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.bordered)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .background(Color.sunken, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            if !store.chat.attachments.isEmpty { attachments }
            TextField("Message Teyrin", text: $store.chat.draft, axis: .vertical)
                .lineLimit(1...8)
                .focused($isWriting)
                .padding(.horizontal, 6)
                .padding(.top, 6)
            HStack(spacing: 4) {
                if !store.chat.isIncognito || store.capabilities.incognitoAttachmentsV1 || store.phase == .standalone {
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
                if store.chat.activeRunId == nil {
                    Button {
                        isWriting = false
                        onStartVoice()
                    } label: {
                        Image(systemName: "waveform")
                            .font(.body.weight(.semibold))
                            .foregroundStyle(Color.ink)
                            .frame(width: 36, height: 36)
                            .background(Color.sunken, in: .circle)
                            .frame(width: 44, height: 44)
                            .contentShape(.rect)
                    }
                    .accessibilityLabel("Start Voice Conversation")
                }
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

    private var hasPhotoOnTextOnlyCloudModel: Bool {
        guard store.isCloudChatActive,
              store.chat.attachments.contains(where: { ImageNormalizer.isImageAttachment($0) }),
              let caps = store.currentDirectRouteCapabilities
        else { return false }
        return !caps.supportsImages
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
        // Auto-resized on-device to <= 1568px JPEG, stripping EXIF/GPS metadata.
        guard let image = UIImage(data: data),
              let jpeg = image.scaled(to: CGFloat(ImageNormalizer.maxLongestEdgePx)).jpegData(compressionQuality: ImageNormalizer.jpegQuality)
        else {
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
                if !store.chat.isIncognito, !store.isGoogleWorkspaceIsolated(store.chat.id), !store.userProjects.isEmpty {
                    Section {
                        Picker("Standalone Project", selection: Binding(
                            get: {
                                store.project(for: store.chat.id)?.projectId ?? store.selectedProjectFilterId ?? ""
                            },
                            set: { nextId in
                                let target: String? = nextId.isEmpty ? nil : nextId
                                if let convId = store.chat.id {
                                    Task { await store.assignConversation(convId, toProject: target) }
                                } else {
                                    store.selectedProjectFilterId = target
                                }
                            }
                        )) {
                            Text("None").tag("")
                            ForEach(store.userProjects) { proj in
                                Text(proj.name).tag(proj.projectId)
                            }
                        }
                        .pickerStyle(.navigationLink)
                    } footer: {
                        Text("Custom project instructions apply automatically in standalone Cloud Chat (excluded from Incognito and Google Workspace chats).")
                    }
                }
                if !store.chat.isIncognito, store.chat.id == nil, !store.projects.isEmpty, store.phase == .paired {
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

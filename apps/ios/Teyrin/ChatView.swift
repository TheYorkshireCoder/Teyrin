import PhotosUI
import QuickLook
import SwiftUI
import TeyrinCore

struct ChatView: View {
    @Environment(AppStore.self) private var store
    @State private var reporting: ChatMessage?
    @State private var preview: URL?
    @State private var viewingArtifact: DetectedArtifact?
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
                        Text("This chat has used Google data. It only uses Teyrin models that keep nothing, and stays out of Cloud Sync and memories.")
                            .font(.caption)
                            .foregroundStyle(Color.muted)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color.sunken, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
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
                    .background(Color.sunken, in: Capsule())
                }
                ForEach(store.chat.messages) { message in
                    MessageView(
                        message: message,
                        isLive: message.id == store.chat.messages.last?.id && store.chat.isWorking,
                        canEditUser: store.canEditLastUserMessage && message.id == store.latestUserMessageId,
                        canRegenerateAssistant: store.canRegenerateLastAssistantMessage && message.id == store.latestAssistantMessageId,
                        open: open,
                        openDocument: { artifact in viewingArtifact = artifact },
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
                ForEach(store.waitingHere) { message in
                    WaitingView(
                        text: message.text, fileNames: message.fileNames,
                        note: message.problem ?? "Sends when your computer reconnects", isProblem: message.problem != nil
                    ) { store.editWaiting(message.id) }
                }
                ForEach(store.chat.followUps) { followUp in
                    WaitingView(text: followUp.text, fileNames: followUp.files.map(\.fileName), note: "Sends after this answer") {
                        store.editFollowUp(followUp.id)
                    }
                }
                ForEach(store.memoryQuestions(for: store.chat.id)) { MemoryQuestionCard(question: $0) }
                ForEach(store.memoryNotices(for: store.chat.id)) { MemoryNoticeCard(told: $0) }
            }
            .padding(20)
            .frame(maxWidth: 720)
            .frame(maxWidth: .infinity)
        }
        .modifier(StartsAtTheEnd())
        .scrollDismissesKeyboard(.interactively)
        .overlay { if store.chat.messages.isEmpty, store.waitingHere.isEmpty { empty } }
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
                .scrollContentBackground(.hidden)
                .background(Color.sidebar)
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
            let asked = store.pendingOfflineCodePrompt
            Button("Ask in Cloud Chat now") {
                Task { await store.resolveOfflineCodePrompt(asked, useCloudChat: true) }
            }
            Button("Keep for computer", role: .cancel) {
                Task { await store.resolveOfflineCodePrompt(asked, useCloudChat: false) }
            }
        } message: {
            Text(
                "This chat is linked to \(store.pendingOfflineCodePrompt?.workspaceName ?? "a coding folder"). Ask in Cloud Chat now (without local files), or keep your message and it sends itself when your computer is back."
            )
        }
        .alert(
            "Switch AI provider?",
            isPresented: Binding(
                get: { store.pendingRouteSwitchPrompt != nil },
                set: { if !$0 { store.dismissRouteSwitchPrompt() } }
            )
        ) {
            let asked = store.pendingRouteSwitchPrompt
            Button("Switch & send") {
                Task { await store.resolveRouteSwitchPrompt(asked, confirmSwitch: true) }
            }
            Button("Keep draft", role: .cancel) { store.dismissRouteSwitchPrompt() }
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
                    Task { await store.resolveVisionModelSwitchPrompt(visionPrompt, confirmSwitch: true) }
                }
            }
            Button("Keep draft", role: .cancel) { store.dismissVisionModelSwitchPrompt() }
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
                Label("Only used with Teyrin models that keep nothing", systemImage: "lock.shield")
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
                .buttonStyle(QuietButton())
                .disabled(store.cloudConnectorBusy || isDeciding)

                Button("Approve & run") {
                    decide(approve: true)
                }
                .buttonStyle(PrimaryButton())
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
                .buttonStyle(QuietButton())
                .disabled(isDeciding)

                Button("Approve") {
                    decide(approve: true)
                }
                .buttonStyle(PrimaryButton())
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

/// Asks before a sensitive fact is remembered. Nothing is stored until Remember is tapped.
private struct MemoryQuestionCard: View {
    @Environment(AppStore.self) private var store
    let question: MemoryQuestion

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("Remember this?", systemImage: "brain")
                .labelStyle(CloseLabel())
                .font(.caption.weight(.semibold))
                .foregroundStyle(Color.accentColor)
            Text(question.text)
                .font(.subheadline)
                .foregroundStyle(Color.ink)
            Text(question.reason)
                .font(.caption)
                .foregroundStyle(Color.muted)
            HStack(spacing: 10) {
                Button("No") { answer(false) }
                    .buttonStyle(QuietButton())
                Button("Remember") { answer(true) }
                    .buttonStyle(PrimaryButton())
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.surface, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 18, style: .continuous).strokeBorder(Color.line) }
    }

    private func answer(_ remember: Bool) { Task { await store.answerMemoryQuestion(question.id, remember: remember) } }
}

/// What Teyrin has just remembered or removed, with a way back.
private struct MemoryNoticeCard: View {
    @Environment(AppStore.self) private var store
    let told: MemoryNotice

    private var title: String {
        switch told.action {
        case .saved: "Saved to memory"
        case .updated: "Memory updated"
        case .removed: "Removed from memory"
        }
    }

    var body: some View {
        HStack(spacing: 6) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color.accentColor)
                Text(told.text)
                    .font(.footnote)
                    .foregroundStyle(Color.ink)
                    .lineLimit(2)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Button("Undo") { Task { await store.undoMemory(told.id) } }
                .font(.subheadline.weight(.semibold))
                .frame(minWidth: 44)
                .buttonStyle(LinkButton())
            Button { store.dismissMemoryNotice(told.id) } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color.muted)
                    .frame(width: 44, height: 44)
            }
            .accessibilityLabel("Close")
        }
        .buttonStyle(.borderless)
        .padding(.leading, 14)
        .padding(.vertical, 4)
        .background(Color.surface, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay { RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Color.line) }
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

/// A message that has not gone yet, and what it is waiting for.
private struct WaitingView: View {
    let text: String
    let fileNames: [String]
    let note: String
    var isProblem = false
    let onEdit: () -> Void

    var body: some View {
        VStack(alignment: .trailing, spacing: 2) {
            if !text.isEmpty {
                Text(text)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 11)
                    .background(Color.sunken, in: .rect(cornerRadius: 20))
                    .opacity(0.62)
            }
            ForEach(fileNames.indices, id: \.self) {
                Label(fileNames[$0], systemImage: "paperclip").font(.footnote).foregroundStyle(Color.muted)
            }
            HStack(spacing: 10) {
                Text(note).foregroundStyle(isProblem ? Color.danger : Color.muted)
                Button("Edit", action: onEdit).buttonStyle(LinkButton())
            }
            .font(.caption)
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 40)
    }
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
        let isEmpty = store.chat.draft.allSatisfy(\.isWhitespace) && store.chat.attachments.isEmpty
        if store.chat.activeRunId != nil {
            Button { Task { await store.stop() } } label: { circle("stop.fill", isQuiet: !isEmpty) }
                .disabled(store.chat.isStopping).accessibilityLabel("Stop")
        }
        if store.chat.activeRunId == nil || (!isEmpty && store.phase != .demo && !store.chat.isStopping) {
            Button {
                isWriting = false
                Task { await store.send() }
            } label: { circle("arrow.up") }
                .disabled(isEmpty)
                .opacity(isEmpty ? 0.35 : 1)
                .accessibilityLabel(store.chat.isWorking ? "Send after this answer" : "Send")
        }
    }

    private func circle(_ symbol: String, isQuiet: Bool = false) -> some View {
        Image(systemName: symbol).font(.body.weight(.bold)).foregroundStyle(isQuiet ? Color.ink : Color.onAccent)
            .frame(width: 36, height: 36).background(isQuiet ? Color.sunken : Color.accentColor, in: .circle)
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

    /// A new chat on the computer starts in whichever project is open there.
    private var changesComputer: Bool {
        store.phase == .paired && store.chat.id == nil && !store.isCloudChatActive
    }

    var body: some View {
        @Bindable var store = store
        NavigationStack {
            Form {
                Section {
                    NavigationLink {
                        ModelPicker()
                    } label: {
                        LabeledContent("Model", value: store.models.first { $0.value == store.selectedModel }?.label ?? "Auto")
                    }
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
                let groups = ProjectGroup.organise(store.projects)
                if store.phase != .demo, !store.chat.isIncognito, !groups.isEmpty, !store.isGoogleWorkspaceIsolated(store.chat.id) {
                    Section {
                        Picker("Project", selection: Binding(
                            get: { changesComputer ? store.activeProjectId : store.openChatProjectId },
                            set: { id in
                                Task {
                                    if changesComputer {
                                        await store.select(project: id)
                                    } else {
                                        await store.moveOpenChat(toProject: id == "workspace_root" ? nil : id)
                                    }
                                }
                            }
                        )) {
                            Text("No project").tag("workspace_root")
                            ProjectChoices(groups: groups)
                        }
                        .pickerStyle(.navigationLink)
                    } footer: {
                        Text(
                            changesComputer
                                ? "This also changes the project open on your computer."
                                : "The project's instructions are used in this chat."
                        )
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.sidebar)
            .navigationTitle("Chat options")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .presentationDetents([.medium, .large])
    }
}

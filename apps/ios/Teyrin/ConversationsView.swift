import SwiftUI
import TeyrinCore

/// Searchable conversations list with on-device full-text message search,
/// Project filter pills, Project management (create/edit/delete synced via
/// E2EE `kind: "project"`), and assign-to-project context actions.
struct ConversationsView: View {
    @Environment(AppStore.self) private var store
    @Binding var search: String
    let onOpenChat: (ConversationSummary) -> Void
    let onOpenWaiting: (WaitingMessage) -> Void
    let onStartVoice: () -> Void
    @State private var renaming: ConversationSummary?
    @State private var newTitle = ""
    @State private var deleting: ConversationSummary?
    @State private var isShowingProjectsManager = false

    var body: some View {
        List {
            if let approval = store.approvals.first {
                Section { ApprovalCard(approval: approval, more: store.approvals.count - 1) }
                    .listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
            }
            if store.canLinkToComputerPlan && !store.cloudSyncBusy && !store.hidesPlanCard {
                Section { linkPlanCard }
            }
            if !store.waitingMessages.isEmpty {
                Section("Waiting for your computer") {
                    ForEach(store.waitingMessages) { message in
                        Button { onOpenWaiting(message) } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(message.text).foregroundStyle(Color.ink).lineLimit(2)
                                Text(message.problem ?? "Sends when it reconnects")
                                    .font(.subheadline)
                                    .foregroundStyle(message.problem == nil ? Color.muted : Color.danger)
                            }
                        }
                    }
                }
            }
            if store.phase != .demo {
                Section {
                    projectFilterStrip
                }
                .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
                .listRowBackground(Color.clear)
            }
            let pinned = matches.filter(\.conversation.pinned)
            if !pinned.isEmpty { Section("Pinned") { rows(pinned) } }
            ForEach(days, id: \.title) { day in Section(day.title) { rows(day.chats) } }
        }
        .listStyle(.insetGrouped)
        .scrollContentBackground(.hidden)
        .background(Color.sidebar)
        .overlay { emptyState }
        .searchable(text: $search, prompt: "Search chats & messages")
        .refreshable { await store.refresh() }
        .sheet(isPresented: $isShowingProjectsManager) {
            ProjectsManagerSheet()
        }
        .alert("Rename chat", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Name", text: $newTitle)
            Button("Cancel", role: .cancel) {}
            Button("Save") { [renaming] in Task { await store.rename(renaming?.id ?? "", to: newTitle) } }
        }
        .confirmationDialog(
            "Delete “\(deleting?.title ?? "")”?",
            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
            titleVisibility: .visible
        ) {
            if store.phase == .standalone && store.cloudSyncEnabled {
                Button("Delete everywhere", role: .destructive) { [deleting] in
                    Task { await store.delete(deleting?.id ?? "", scope: .everywhere) }
                }
                Button("Remove on this iPhone only") { [deleting] in
                    Task { await store.delete(deleting?.id ?? "", scope: .localOnly) }
                }
            } else {
                Button("Delete chat", role: .destructive) { [deleting] in
                    Task { await store.delete(deleting?.id ?? "", scope: .everywhere) }
                }
            }
        } message: {
            Text(
                store.phase == .standalone && store.cloudSyncEnabled
                    ? "Choose whether to remove this chat from this iPhone only or delete it across all synced devices."
                    : "It is deleted from your computer too. This can't be undone."
            )
        }
    }

    /// Only for an owner who has not yet said yes on the computer, or if linking failed.
    private var linkPlanCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(
                store.computerCloudStatus?.planName.map { "\(store.hostName) has Teyrin \($0)" }
                    ?? "Cloud Sync is on for \(store.hostName)"
            )
            .font(.subheadline.weight(.semibold))
            Text("Turn on your plan and encrypted sync on this phone too.")
                .font(.footnote).foregroundStyle(Color.muted)
            HStack {
                Button("Not now") { store.hidesPlanCard = true }.buttonStyle(QuietButton())
                Button("Turn on") { Task { await store.importCloudFromPairedComputer() } }.buttonStyle(PrimaryButton())
            }
        }
        .padding(.vertical, 4)
    }

    private var projectFilterStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                filterChip(title: "All", isSelected: store.selectedProjectFilterId == nil) {
                    store.selectedProjectFilterId = nil
                }
                ForEach(ProjectGroup.organise(store.projects)) { group in
                    projectChip(group.project, systemImage: "folder")
                    // What is inside a project shows once it is chosen.
                    if group.contains(store.selectedProjectFilterId) {
                        ForEach(group.children) { projectChip($0, systemImage: "arrow.turn.down.right") }
                    }
                }
                Button {
                    isShowingProjectsManager = true
                } label: {
                    Label("Projects", systemImage: "folder.badge.plus")
                        .font(.caption.weight(.medium))
                        .padding(.horizontal, 12)
                        .padding(.vertical, 7)
                        .background(Color.surface, in: Capsule())
                        .overlay { Capsule().strokeBorder(Color.line) }
                }
                .buttonStyle(.plain)
            }
        }
    }

    private func projectChip(_ project: Project, systemImage: String) -> some View {
        let isSelected = store.selectedProjectFilterId == project.id
        return filterChip(title: project.name, systemImage: systemImage, isSelected: isSelected) {
            store.selectedProjectFilterId = isSelected ? nil : project.id
        }
    }

    private func filterChip(title: String, systemImage: String? = nil, isSelected: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if let systemImage {
                    Image(systemName: systemImage).font(.caption2)
                }
                Text(title).font(.caption.weight(.semibold)).lineLimit(1)
            }
            .foregroundStyle(isSelected ? Color.onAccent : Color.ink)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(isSelected ? Color.accentColor : Color.surface, in: Capsule())
            .overlay {
                if !isSelected {
                    Capsule().strokeBorder(Color.line)
                }
            }
        }
        .buttonStyle(.plain)
    }

    private var matches: [ConversationSearchMatch] {
        store.searchConversations(query: search, projectId: store.selectedProjectFilterId)
    }

    private var days: [(title: String, chats: [ConversationSearchMatch])] {
        let calendar = Calendar.current
        var days: [(title: String, chats: [ConversationSearchMatch])] = []
        for match in matches.filter({ !$0.conversation.pinned }).sorted(by: { $0.conversation.date > $1.conversation.date }) {
            let age = calendar.dateComponents([.day], from: calendar.startOfDay(for: match.conversation.date), to: .now).day ?? 0
            let title = age < 1 ? "Today" : age < 2 ? "Yesterday" : age < 7 ? "This week" : "Older"
            if days.last?.title == title { days[days.count - 1].chats.append(match) } else { days.append((title, [match])) }
        }
        return days
    }

    @ViewBuilder private var emptyState: some View {
        if !store.hasLoaded {
            if store.connection != .offline { ProgressView("Connecting to your computer") }
        } else if !search.isEmpty, matches.isEmpty {
            ContentUnavailableView.search(text: search)
        } else if store.selectedProjectFilterId != nil, matches.isEmpty {
            ContentUnavailableView(
                "No chats in this project",
                systemImage: "folder",
                description: Text("Start a new chat or long-press any chat to assign it to this project.")
            )
        } else if store.conversations.isEmpty, store.approvals.isEmpty, store.waitingMessages.isEmpty {
            ContentUnavailableView {
                Label("No chats yet", systemImage: "bubble.left.and.bubble.right")
            } description: {
                Text("Start typing, or tap Voice to talk hands-free.")
            } actions: {
                Button("Start Voice Chat", systemImage: "waveform", action: onStartVoice)
                    .buttonStyle(.borderedProminent).foregroundStyle(Color.onAccent)
            }
        }
    }

    private func rows(_ items: [ConversationSearchMatch]) -> some View {
        ForEach(items) { match in
            let chat = match.conversation
            Button {
                onOpenChat(chat)
            } label: {
                ConversationRowView(match: match)
            }
            .listRowBackground(Color.surface)
            .contextMenu { actions(chat) }
            .swipeActions(edge: .leading) { pinButton(chat).tint(.accentColor) }
            .swipeActions { if store.phase == .paired || store.phase == .standalone { deleteButton(chat) } }
        }
    }

    @ViewBuilder private func actions(_ chat: ConversationSummary) -> some View {
        pinButton(chat)
        if store.phase == .paired || store.phase == .standalone {
            moveMenu(chat)
            Button("Rename", systemImage: "pencil") {
                newTitle = chat.title
                renaming = chat
            }
            deleteButton(chat)
        }
    }

    @ViewBuilder private func moveMenu(_ chat: ConversationSummary) -> some View {
        let groups = ProjectGroup.organise(store.projects)
        if !groups.isEmpty {
            Menu("Move to project", systemImage: "folder") {
                Picker("Project", selection: Binding(
                    get: { chat.projectId ?? "workspace_root" },
                    set: { id in Task { await store.assignConversation(chat.id, toProject: id == "workspace_root" ? nil : id) } }
                )) {
                    Text("No project").tag("workspace_root")
                    ProjectChoices(groups: groups)
                }
            }
        }
    }

    private func pinButton(_ chat: ConversationSummary) -> some View {
        Button(chat.pinned ? "Unpin" : "Pin", systemImage: chat.pinned ? "pin.slash" : "pin") {
            Task { await store.setPinned(chat.id, !chat.pinned) }
        }
    }

    private func deleteButton(_ chat: ConversationSummary) -> some View {
        Button("Delete", systemImage: "trash") { deleting = chat }.tint(.danger)
    }
}

private struct ConversationRowView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dynamicTypeSize) private var typeSize
    let match: ConversationSearchMatch

    private var chat: ConversationSummary { match.conversation }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline) {
                Text(chat.title).font(.body.weight(.medium)).lineLimit(typeSize.isAccessibilitySize ? 3 : 1)
                Spacer(minLength: 12)
                if chat.hasActiveRun {
                    ProgressView().controlSize(.small).accessibilityLabel("Working")
                } else {
                    Text(when).font(.footnote).foregroundStyle(Color.muted)
                }
            }
            if !match.snippet.isEmpty {
                HStack(spacing: 4) {
                    if match.matchedInMessageBody {
                        Image(systemName: "magnifyingglass")
                            .font(.caption2)
                            .foregroundStyle(Color.accentColor)
                    }
                    Text(match.snippet).font(.subheadline).foregroundStyle(Color.muted).lineLimit(2)
                }
            }
            if let projectName = resolvedProjectName {
                Label(projectName, systemImage: "folder")
                    .labelStyle(CloseLabel())
                    .font(.footnote)
                    .foregroundStyle(Color.muted)
            }
        }
        .padding(.vertical, 4)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }

    private var resolvedProjectName: String? {
        store.projects.first { $0.id == chat.projectId && $0.id != "workspace_root" }?.name
    }

    private var when: String {
        Calendar.current.isDateInToday(chat.date)
            ? chat.date.formatted(date: .omitted, time: .shortened)
            : chat.date.formatted(.dateTime.day().month(.abbreviated))
    }
}

// MARK: - Projects Manager Sheet

struct ProjectsManagerSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var editingProject: SyncedProjectRecord?
    @State private var isCreating = false
    @State private var closed: Set<String> = []

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text("Projects keep related chats together and share instructions with Teyrin. They are the same on all your devices, encrypted so that only you can read them. Incognito and Google Workspace chats are left out.")
                        .font(.footnote)
                        .foregroundStyle(Color.muted)
                }

                let groups = ProjectGroup.organise(store.projects)
                Section {
                    if groups.isEmpty {
                        Text("No projects yet. Tap + to create one.")
                            .foregroundStyle(Color.muted)
                    }
                    ForEach(groups) { group in
                        if group.children.isEmpty {
                            row(group.project)
                        } else {
                            DisclosureGroup(isExpanded: isOpen(group.id)) {
                                ForEach(group.children) { row($0) }
                            } label: {
                                row(group.project)
                            }
                        }
                    }
                } footer: {
                    if groups.flatMap({ [$0.project] + $0.children }).contains(where: { store.editableProject($0.id) == nil }) {
                        Text("Projects made on your computer are renamed, moved and deleted there.")
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.sidebar)
            .navigationTitle("Projects")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("New Project", systemImage: "plus") { isCreating = true }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .sheet(isPresented: $isCreating) {
                ProjectEditorSheet(existing: nil)
            }
            .sheet(item: $editingProject) { proj in
                ProjectEditorSheet(existing: proj)
            }
        }
    }

    private func isOpen(_ id: String) -> Binding<Bool> {
        Binding(
            get: { !closed.contains(id) },
            set: { open in if open { closed.remove(id) } else { closed.insert(id) } }
        )
    }

    @ViewBuilder private func row(_ project: Project) -> some View {
        let chats = store.conversations.count { $0.projectId == project.id }
        let label = VStack(alignment: .leading, spacing: 4) {
            HStack {
                Label(project.name, systemImage: "folder")
                    .font(.headline)
                    .foregroundStyle(Color.ink)
                Spacer()
                Text(chats == 1 ? "1 chat" : "\(chats) chats")
                    .font(.caption)
                    .foregroundStyle(Color.muted)
            }
            if let instructions = store.userProject(project.id)?.instructions, !instructions.isEmpty {
                Text(instructions)
                    .font(.footnote)
                    .foregroundStyle(Color.muted)
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 2)
        if let own = store.editableProject(project.id) {
            Button { editingProject = own } label: { label }
                .buttonStyle(.plain)
                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                    Button("Delete", role: .destructive) {
                        Task { await store.deleteUserProject(projectId: own.projectId) }
                    }
                }
        } else {
            label.accessibilityElement(children: .combine)
        }
    }
}

/// Every project as a choice in a picker, with those inside another set in.
struct ProjectChoices: View {
    let groups: [ProjectGroup]

    var body: some View {
        ForEach(groups) { group in
            Text(group.project.name).tag(group.project.id)
            ForEach(group.children) { child in
                Text("\(group.project.name) › \(child.name)").tag(child.id)
            }
        }
    }
}

private struct ProjectEditorSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let existing: SyncedProjectRecord?
    @State private var name: String
    @State private var instructions: String

    init(existing: SyncedProjectRecord?) {
        self.existing = existing
        _name = State(initialValue: existing?.name ?? "")
        _instructions = State(initialValue: existing?.instructions ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Project name") {
                    TextField("e.g. House Renovation", text: $name)
                }
                Section {
                    TextField("Custom instructions for chats in this project…", text: $instructions, axis: .vertical)
                        .lineLimit(3...10)
                } header: {
                    Text("Custom instructions")
                } footer: {
                    Text("Automatically included in standalone Cloud Chats assigned to this project (never used in Incognito or Google Workspace chats, and never store passwords or API keys here).")
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.sidebar)
            .navigationTitle(existing == nil ? "New Project" : "Edit Project")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        Task {
                            if await store.saveUserProject(
                                projectId: existing?.projectId,
                                name: name,
                                instructions: instructions
                            ) != nil {
                                dismiss()
                            }
                        }
                    }
                    .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }
}

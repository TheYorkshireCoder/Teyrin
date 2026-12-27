import SwiftUI
import TeyrinCore

struct HomeView: View {
    @Environment(AppStore.self) private var store
    @State private var isChatOpen = false
    @State private var isShowingSettings = false
    @State private var search = ""
    @State private var renaming: ConversationSummary?
    @State private var newTitle = ""
    @State private var deleting: ConversationSummary?

    var body: some View {
        NavigationStack {
            List {
                if let approval = store.approvals.first {
                    Section { ApprovalCard(approval: approval, more: store.approvals.count - 1) }
                        .listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
                }
                let pinned = matches.filter(\.pinned)
                if !pinned.isEmpty { Section("Pinned") { rows(pinned) } }
                ForEach(days, id: \.title) { day in Section(day.title) { rows(day.chats) } }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Color.canvas)
            .overlay { emptyState }
            .searchable(text: $search, prompt: "Search chats")
            .refreshable { await store.refresh() }
            .navigationTitle("Chats")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Settings", systemImage: "gearshape") { isShowingSettings = true }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu("New chat", systemImage: "square.and.pencil") {
                        Button("New chat", systemImage: "square.and.pencil") { startChat() }
                        Button("Incognito chat", systemImage: "eye.slash") { startChat(incognito: true) }
                    } primaryAction: { startChat() }
                }
            }
            .safeAreaInset(edge: .bottom) { ConnectionBar() }
            .navigationDestination(isPresented: $isChatOpen) { ChatView() }
            // Leaving an incognito chat clears it.
            .onChange(of: isChatOpen) { if !isChatOpen, store.chat.isIncognito { store.newChat() } }
        }
        .foregroundStyle(Color.ink)
        .sheet(isPresented: $isShowingSettings) { SettingsView() }
        .alert("Rename chat", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Name", text: $newTitle)
            Button("Cancel", role: .cancel) {}
            Button("Save") { [renaming] in Task { await store.rename(renaming?.id ?? "", to: newTitle) } }
        }
        .confirmationDialog(
            "Delete “\(deleting?.title ?? "")”?",
            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }), titleVisibility: .visible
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

    private var matches: [ConversationSummary] {
        let active = store.conversations.filter { !$0.archived }
        return search.isEmpty ? active : active.filter {
            $0.title.localizedStandardContains(search) || $0.preview.localizedStandardContains(search)
        }
    }

    private var days: [(title: String, chats: [ConversationSummary])] {
        let calendar = Calendar.current
        var days: [(title: String, chats: [ConversationSummary])] = []
        for chat in matches.filter({ !$0.pinned }).sorted(by: { $0.date > $1.date }) {
            let age = calendar.dateComponents([.day], from: calendar.startOfDay(for: chat.date), to: .now).day ?? 0
            let title = age < 1 ? "Today" : age < 2 ? "Yesterday" : age < 7 ? "This week" : "Older"
            if days.last?.title == title { days[days.count - 1].chats.append(chat) } else { days.append((title, [chat])) }
        }
        return days
    }

    @ViewBuilder private var emptyState: some View {
        if !store.hasLoaded {
            if store.connection != .offline { ProgressView("Connecting to your computer") }
        } else if !search.isEmpty, matches.isEmpty {
            ContentUnavailableView.search(text: search)
        } else if store.conversations.isEmpty, store.approvals.isEmpty {
            ContentUnavailableView(
                "No chats yet", systemImage: "bubble.left.and.bubble.right",
                description: Text("Start one here, or on your computer.")
            )
        }
    }

    private func rows(_ chats: [ConversationSummary]) -> some View {
        ForEach(chats) { chat in
            Button {
                store.open(chat)
                isChatOpen = true
            } label: { ChatRow(chat: chat) }
            .listRowBackground(Color.surface)
            .contextMenu { actions(chat) }
            .swipeActions(edge: .leading) { pinButton(chat).tint(.accentColor) }
            .swipeActions { if store.phase == .paired || store.phase == .standalone { deleteButton(chat) } }
        }
    }

    @ViewBuilder private func actions(_ chat: ConversationSummary) -> some View {
        pinButton(chat)
        if store.phase == .paired || store.phase == .standalone {
            Button("Rename", systemImage: "pencil") {
                newTitle = chat.title
                renaming = chat
            }
            deleteButton(chat)
        }
    }

    private func pinButton(_ chat: ConversationSummary) -> some View {
        Button(chat.pinned ? "Unpin" : "Pin", systemImage: chat.pinned ? "pin.slash" : "pin") {
            Task { await store.setPinned(chat.id, !chat.pinned) }
        }
    }

    private func deleteButton(_ chat: ConversationSummary) -> some View {
        // Not "destructive": the row must stay until the owner confirms.
        Button("Delete", systemImage: "trash") { deleting = chat }.tint(.danger)
    }

    private func startChat(incognito: Bool = false) {
        store.newChat(incognito: incognito)
        isChatOpen = true
    }
}

private struct ChatRow: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dynamicTypeSize) private var typeSize
    let chat: ConversationSummary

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
            if !chat.preview.isEmpty {
                Text(chat.preview).font(.subheadline).foregroundStyle(Color.muted).lineLimit(2)
            }
            if let project = store.projects.first(where: { $0.id == chat.projectId && $0.id != "workspace_root" }) {
                Label(project.name, systemImage: "folder").labelStyle(CloseLabel()).font(.footnote).foregroundStyle(Color.muted)
            }
        }
        .padding(.vertical, 4)
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }

    private var when: String {
        Calendar.current.isDateInToday(chat.date)
            ? chat.date.formatted(date: .omitted, time: .shortened)
            : chat.date.formatted(.dateTime.day().month(.abbreviated))
    }
}

/// Shown only when there is something to know about the connection.
struct ConnectionBar: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        if store.phase == .demo {
            bar("Demo mode. These chats are made up.", "sparkles") {
                Button("Leave") { store.leaveDemo() }.buttonStyle(LinkButton())
            }
        } else if store.connection == .offline {
            bar(store.connectionProblem ?? "Reconnecting to your computer.", "wifi.slash") {
                Button("Try again") {
                    store.suspend()
                    store.activate()
                }
                .buttonStyle(LinkButton())
            }
        }
    }

    private func bar(_ text: String, _ symbol: String, @ViewBuilder action: () -> some View) -> some View {
        HStack(spacing: 12) {
            Image(systemName: symbol).accessibilityHidden(true)
            Text(text).font(.footnote).frame(maxWidth: .infinity, alignment: .leading)
            action().font(.footnote.weight(.semibold)).frame(minHeight: 44)
        }
        .padding(.horizontal, 16)
        .foregroundStyle(Color.ink)
        .background(Color.sunken, in: .rect(cornerRadius: 14))
        .padding(.horizontal, 16)
        .padding(.bottom, 6)
    }
}

import SwiftUI
import TeyrinCore

struct HomeView: View {
    @Environment(AppStore.self) private var store
    @State private var isChatOpen = false
    @State private var isShowingSettings = false
    @State private var isShowingAutomations = false
    @State private var isShowingVoice = false
    @State private var voiceAutoStartListening = true
    @State private var search = ""

    var body: some View {
        NavigationStack {
            ConversationsView(
                search: $search,
                onOpenChat: { chat in
                    store.open(chat)
                    isChatOpen = true
                },
                onOpenWaiting: { message in
                    store.openWaiting(message)
                    isChatOpen = true
                },
                onStartVoice: {
                    store.newChat()
                    isChatOpen = true
                    voiceAutoStartListening = true
                    isShowingVoice = true
                }
            )
            .navigationTitle("Chats")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Settings", systemImage: "gearshape") { isShowingSettings = true }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Briefings & Automations", systemImage: "sun.horizon") {
                        isShowingAutomations = true
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Menu("New chat", systemImage: "square.and.pencil") {
                        Button("New chat", systemImage: "square.and.pencil") { startChat() }
                        Button("Voice conversation", systemImage: "waveform") {
                            startChat()
                            voiceAutoStartListening = true
                            isShowingVoice = true
                        }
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
        .sheet(isPresented: $isShowingAutomations) { AutomationsView() }
        .fullScreenCover(isPresented: $isShowingVoice) {
            VoiceConversationView(autoStartListening: voiceAutoStartListening)
        }
        .onChange(of: store.pendingDeepLink, initial: true) { _, link in
            guard let link else { return }
            store.clearPendingDeepLink()
            handleDeepLink(link)
        }
        .onChange(of: store.pendingPushRoute, initial: true) { _, route in
            guard let route else { return }
            store.clearPendingPushRoute()
            handlePushRoute(route)
        }
    }

    private func startChat(incognito: Bool = false) {
        store.newChat(incognito: incognito)
        isChatOpen = true
    }

    private func handleDeepLink(_ link: TeyrinDeepLink) {
        switch link {
        case .ask(let prompt):
            isShowingSettings = false
            isShowingAutomations = false
            store.newChat()
            if !prompt.isEmpty {
                store.chat.draft = prompt
            }
            isChatOpen = true
        case .voice:
            isShowingSettings = false
            isShowingAutomations = false
            if !isChatOpen {
                store.newChat()
                isChatOpen = true
            }
            // Smaller Point #1: External `teyrin://voice` deep links must require an
            // explicit tap before activating the microphone.
            voiceAutoStartListening = link.shouldAutoStartVoiceListening
            isShowingVoice = true
        case .briefings:
            isShowingSettings = false
            isShowingAutomations = true
        case .chat(let id):
            isShowingSettings = false
            isShowingAutomations = false
            if let existing = store.conversations.first(where: { $0.id == id }) {
                store.open(existing)
                isChatOpen = true
            }
        }
    }

    private func handlePushRoute(_ route: PushNotificationRoute) {
        switch route.kind {
        case .briefingReady:
            isShowingSettings = false
            isShowingAutomations = true
        case .approvalNeeded:
            isShowingSettings = false
            isShowingAutomations = false
            if let targetId = route.targetId,
               let conv = store.conversations.first(where: { $0.id == targetId })
            {
                store.open(conv)
                isChatOpen = true
            } else {
                isChatOpen = false
            }
        case .taskFinished:
            isShowingSettings = false
            isShowingAutomations = true
        case .chatReply:
            isShowingSettings = false
            isShowingAutomations = false
            if let targetId = route.targetId,
               let conv = store.conversations.first(where: { $0.id == targetId })
            {
                store.open(conv)
                isChatOpen = true
            }
        }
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

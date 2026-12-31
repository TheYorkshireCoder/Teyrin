import AVFoundation
import SwiftUI
import TeyrinCore
import VisionKit

struct PairingView: View {
    @Environment(AppStore.self) private var store
    @State private var pairing: PairingWay?
    @State private var isSettingUpCloud = false

    var body: some View {
        ScrollView {
            VStack(spacing: 28) {
                Image(.mark).resizable().frame(width: 104, height: 104).accessibilityHidden(true)
                VStack(spacing: 10) {
                    Text("Teyrin, in your pocket").font(.largeTitle.bold())
                    Text("Chat right away with AI on your phone — even with your computer off — or pair your Mac, Windows or Linux computer for files, coding and connected apps.")
                        .foregroundStyle(Color.muted)
                }
                .multilineTextAlignment(.center)
                VStack(spacing: 12) {
                    Button { Task { await store.startFreeStarter() } } label: {
                        if store.isPairing { ProgressView() } else { Label("Start chatting free", systemImage: "sparkles") }
                    }
                    .buttonStyle(PrimaryButton())
                    PasskeyButton(purpose: .signIn).buttonStyle(QuietButton())
                    Button { pairing = .scan } label: {
                        Label("Pair with computer (QR code)", systemImage: "qrcode.viewfinder")
                    }
                    .buttonStyle(QuietButton())
                    Button("Use a plan code or API key") { isSettingUpCloud = true }.buttonStyle(QuietButton())
                    Button("Pair without the camera") { pairing = .paste }.buttonStyle(LinkButton())
                    Button("Try demo mode") { store.startDemo() }.buttonStyle(LinkButton())
                }
                .disabled(store.isPairing)
                VStack(alignment: .leading, spacing: 14) {
                    Text("Pairing a computer unlocks local files, coding & connectors:").font(.footnote.weight(.semibold))
                    instruction(1, "On your computer, open Teyrin, then Settings, then Phone.")
                    instruction(2, "Turn on Phone access, then press Connect.")
                    instruction(3, "Press Show the code, then scan it here.")
                }
                .padding(20)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.surface, in: .rect(cornerRadius: 20))
                .overlay { RoundedRectangle(cornerRadius: 20).strokeBorder(Color.line) }
            }
            .padding(24)
            .frame(maxWidth: 520)
            .frame(maxWidth: .infinity)
        }
        .foregroundStyle(Color.ink)
        .background(Color.canvas)
        .pairsComputer($pairing)
        .sheet(isPresented: $isSettingUpCloud) { StandaloneCloudSetupSheet() }
    }

    private func instruction(_ number: Int, _ text: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            Text("\(number)").font(.callout.bold()).foregroundStyle(Color.accentColor).frame(width: 18)
            Text(text)
        }
        .accessibilityElement(children: .combine)
    }
}

/// The two ways to give this phone a computer's pairing link.
enum PairingWay { case paste, scan }

extension View {
    /// Pairs a computer when `way` is set: asks about sharing once, then takes the code.
    func pairsComputer(_ way: Binding<PairingWay?>) -> some View { modifier(ComputerPairing(way: way)) }
}

private struct ComputerPairing: ViewModifier {
    @Environment(AppStore.self) private var store
    @AppStorage("agreedToSharing") private var hasAgreed = false
    @Binding var way: PairingWay?
    @State private var step: Step?
    @State private var next: Step?

    private enum Step: String, Identifiable {
        case consent, scan, paste
        var id: String { rawValue }
    }

    func body(content: Content) -> some View {
        content
            .onChange(of: way) { _, wanted in
                guard let wanted else { return }
                way = nil
                start(wanted == .scan && DataScannerViewController.isSupported ? .scan : .paste)
            }
            .sheet(item: $step, onDismiss: {
                // One sheet can't open while another is closing. Nothing follows
                // if they didn't agree.
                step = hasAgreed ? next : nil
                next = nil
            }) { step in
                switch step {
                case .consent:
                    ConsentView {
                        hasAgreed = true
                        self.step = nil
                    }
                case .scan: ScanView(paste: { move(to: .paste) }, found: pair)
                case .paste: PasteView(found: pair)
                }
            }
    }

    private func start(_ step: Step) {
        if hasAgreed {
            self.step = step
        } else {
            next = step
            self.step = .consent
        }
    }

    private func move(to step: Step) {
        next = step
        self.step = nil
    }

    private func pair(_ link: String) {
        step = nil
        Task { await store.pair(link, deviceName: UIDevice.current.name) }
    }
}

/// Says where messages go, and asks, before anything can be sent.
private struct ConsentView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    let agree: () -> Void

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 22) {
                    point("desktopcomputer", "To your computer",
                          "Messages, photos and files you send from this phone go to Teyrin on your own computer.")
                    point("sparkles", "Then to the AI service you chose",
                          "Your computer passes them to the AI service set up there, such as Anthropic, OpenAI or Google, "
                              + "under your own account with it. If you use a model that runs on your computer, they stay there.")
                    point("lock", "Teyrin can't read them",
                          "If your phone connects through Teyrin's service, what passes is encrypted between your phone "
                              + "and your computer.")
                }
                .padding(24)
            }
            .safeAreaInset(edge: .bottom) {
                VStack(spacing: 4) {
                    Button("Agree and continue", action: agree).buttonStyle(PrimaryButton())
                    Button("Read the privacy policy") { openURL(AppInfo.privacy) }.buttonStyle(LinkButton())
                }
                .padding([.horizontal, .top], 24)
                .background(Color.canvas)
            }
            .background(Color.canvas)
            .navigationTitle("Where your messages go")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
        .foregroundStyle(Color.ink)
    }

    private func point(_ symbol: String, _ title: String, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 14) {
            Image(systemName: symbol).font(.title3).foregroundStyle(Color.accentColor).frame(width: 30)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.headline)
                Text(text).foregroundStyle(Color.muted)
            }
        }
        .accessibilityElement(children: .combine)
    }
}

private struct PasteView: View {
    @Environment(\.dismiss) private var dismiss
    @State private var link = ""
    let found: (String) -> Void

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    // Hidden from the keyboard's suggestions: it is a password.
                    TextField("Pairing link", text: $link, axis: .vertical)
                        .lineLimit(2...6)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    PasteButton(payloadType: String.self) { link = $0.first ?? "" }
                } footer: {
                    Text("On your computer, press Copy pairing link. It works once, for ten minutes.")
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.sidebar)
            .navigationTitle("Pair with a link")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Pair") { found(link) }.disabled(link.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

private struct StandaloneCloudSetupSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var code = ""
    @State private var providerId = "openai"
    @State private var apiKey = ""

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("Paste the code", text: $code)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                    Button("Turn on my plan") {
                        let clean = code
                        dismiss()
                        Task { await store.activateCloudPlan(clean) }
                    }
                    .disabled(code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                } header: {
                    Text("Already have a plan?")
                } footer: {
                    Text("In Teyrin on your computer, open Settings, then Plans & Usage, and copy the code for another device. It turns this on: \(planCovers) You can turn any of it off in Settings.")
                }
                Section("Or use your own AI model API key") {
                    Picker("Provider", selection: $providerId) {
                        ForEach(URLSessionDirectAiClient.supportedMobileByokProviders, id: \.id) { entry in
                            Text(entry.label).tag(entry.id)
                        }
                    }
                    SecureField("Provider API key (stored in Keychain)", text: $apiKey)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                    Button("Save API key & start chatting") {
                        store.saveDirectProviderKey(providerId: providerId, apiKey: apiKey)
                        dismiss()
                    }
                    .disabled(apiKey.trimmingCharacters(in: .whitespacesAndNewlines).count < 16)
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.sidebar)
            .navigationTitle("Cloud Chat setup")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
    }
}

private struct ScanView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var isAllowed: Bool?
    let paste: () -> Void
    let found: (String) -> Void

    var body: some View {
        NavigationStack {
            Group {
                if isAllowed == true {
                    CodeScanner(found: found).ignoresSafeArea(edges: .bottom)
                } else if isAllowed == false {
                    ContentUnavailableView {
                        Label("Teyrin can't use the camera", systemImage: "camera")
                    } description: {
                        Text("Allow the camera in Settings, or pair with a link instead.")
                    } actions: {
                        Button("Open Settings") { openURL(URL(string: UIApplication.openSettingsURLString)!) }
                        Button("Pair with a link", action: paste)
                    }
                }
            }
            .navigationTitle("Scan the code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
        .task { isAllowed = await AVCaptureDevice.requestAccess(for: .video) && DataScannerViewController.isAvailable }
    }
}

private struct CodeScanner: UIViewControllerRepresentable {
    let found: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(found: found) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])], isHighlightingEnabled: true
        )
        scanner.delegate = context.coordinator
        try? scanner.startScanning()
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) {}

    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        scanner.stopScanning()
    }

    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        private let found: (String) -> Void
        private var isDone = false

        init(found: @escaping (String) -> Void) { self.found = found }

        func dataScanner(
            _ scanner: DataScannerViewController, didAdd items: [RecognizedItem], allItems: [RecognizedItem]
        ) {
            for case .barcode(let code) in items where !isDone {
                // Other codes in view are ignored.
                guard let text = code.payloadStringValue, text.hasPrefix("teyrin-pair:") else { continue }
                isDone = true
                found(text)
            }
        }
    }
}

import SwiftUI
import TeyrinCore

struct MessageView: View {
    @Environment(AppStore.self) private var store
    let message: ChatMessage
    let isLive: Bool
    let canEditUser: Bool
    let canRegenerateAssistant: Bool
    let open: (ArtifactRef) -> Void
    let openDocument: (DetectedArtifact) -> Void
    let editUser: (() -> Void)?
    let regenerateAssistant: (() -> Void)?
    let report: () -> Void
    @State private var hasCopied = false
    @State private var showSourcesSheet = false

    init(
        message: ChatMessage,
        isLive: Bool,
        canEditUser: Bool = false,
        canRegenerateAssistant: Bool = false,
        open: @escaping (ArtifactRef) -> Void,
        openDocument: @escaping (DetectedArtifact) -> Void = { _ in },
        editUser: (() -> Void)? = nil,
        regenerateAssistant: (() -> Void)? = nil,
        report: @escaping () -> Void
    ) {
        self.message = message
        self.isLive = isLive
        self.canEditUser = canEditUser
        self.canRegenerateAssistant = canRegenerateAssistant
        self.open = open
        self.openDocument = openDocument
        self.editUser = editUser
        self.regenerateAssistant = regenerateAssistant
        self.report = report
    }

    var body: some View {
        if message.role == "user" {
            VStack(alignment: .trailing, spacing: 6) {
                Text(message.content)
                    .textSelection(.enabled)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 11)
                    .background(Color.sunken, in: .rect(cornerRadius: 20))
                    .contextMenu {
                        Button("Copy", systemImage: "doc.on.doc") {
                            UIPasteboard.general.string = message.content
                        }
                        if canEditUser, let editUser {
                            Button("Edit & resend", systemImage: "pencil", action: editUser)
                        }
                    }
                ForEach(message.attachedNames, id: \.self) {
                    Label($0, systemImage: "paperclip").font(.footnote).foregroundStyle(Color.muted)
                }
                if canEditUser, let editUser {
                    Button {
                        editUser()
                    } label: {
                        Label("Edit & resend", systemImage: "pencil")
                            .font(.caption)
                            .foregroundStyle(Color.muted)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.leading, 40)
            .frame(maxWidth: .infinity, alignment: .trailing)
        } else {
            VStack(alignment: .leading, spacing: 14) {
                if !steps.isEmpty { ActivityView(steps: steps) }
                if !planSteps.isEmpty { LivePlanCard(steps: planSteps) }
                ForEach(message.generatedImages) { MadePictureView(picture: $0) }
                if !message.content.isEmpty {
                    FlowingAnswer(text: message.richContent ?? message.content, citations: message.citations, isLive: isLive, trustedMedia: message.richContent != nil && !isLive)
                }
                if !isLive, let detected = ArtifactDetector.detect(messageId: message.id, content: message.content) {
                    Button {
                        openDocument(detected)
                    } label: {
                        Label("Open as document", systemImage: "doc.richtext")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(Color.accentColor)
                            .padding(.horizontal, 14)
                            .padding(.vertical, 9)
                            .background(Color.surface, in: Capsule())
                            .overlay { Capsule().strokeBorder(Color.accentColor.opacity(0.35)) }
                    }
                    .buttonStyle(.plain)
                }
                ForEach(message.artifacts) { artifact in
                    Button { open(artifact) } label: { ArtifactRow(artifact: artifact) }.buttonStyle(.plain)
                }
                if !message.citations.isEmpty {
                    SourcesPillButton(citations: message.citations) {
                        showSourcesSheet = true
                    }
                }
                if !isLive, message.outcome != nil {
                    if let note = message.earlyEndNote { Text(note).font(.subheadline).foregroundStyle(Color.muted) }
                    if store.canTryAgain(message) {
                        Button("Try again") { Task { await store.tryAgain(message) } }.buttonStyle(QuietButton())
                    }
                } else if !isLive, (!message.content.isEmpty || !message.generatedImages.isEmpty) {
                    if !message.memoriesUsed.isEmpty { MemoriesUsedView(memories: message.memoriesUsed) }
                    footer
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .sheet(isPresented: $showSourcesSheet) {
                SourcesSheetView(citations: message.citations)
            }
            .contextMenu {
                if !message.content.isEmpty {
                    Button("Copy", systemImage: "doc.on.doc") {
                        UIPasteboard.general.string = message.content
                    }
                }
                if !isLive, let detected = ArtifactDetector.detect(messageId: message.id, content: message.content) {
                    Button("Open as document", systemImage: "doc.richtext") {
                        openDocument(detected)
                    }
                }
                if canRegenerateAssistant, let regenerateAssistant {
                    Button("Regenerate", systemImage: "arrow.clockwise", action: regenerateAssistant)
                }
            }
        }
    }

    /// The live line says what is happening now, so this says only what is done.
    private var steps: [ToolStep] {
        let work = message.toolSteps.filter { $0.name != ActivityText.planStepName }
        return isLive ? work.filter { $0.status.lowercased() != "running" } : work
    }

    private var planSteps: [LivePlanStep] {
        ActivityText.livePlan(from: message.toolSteps)
    }

    private var footer: some View {
        HStack(spacing: 0) {
            action(hasCopied ? "Copied" : "Copy", hasCopied ? "checkmark" : "doc.on.doc") {
                UIPasteboard.general.string = message.content
                hasCopied = true
                Task {
                    try? await Task.sleep(for: .seconds(2))
                    hasCopied = false
                }
            }
            ShareLink(item: message.content) { icon("square.and.arrow.up") }.accessibilityLabel("Share")
            if canRegenerateAssistant, let regenerateAssistant {
                action("Regenerate reply", "arrow.clockwise", regenerateAssistant)
            }
            action("Report this reply", "flag", report)
            Spacer()
            Text(facts).font(.caption).lineLimit(1)
        }
        .foregroundStyle(Color.muted)
        .padding(.leading, -12)
    }

    private var facts: String {
        let cost = message.costUsd.flatMap { $0 > 0 ? $0.formatted(.currency(code: "USD").precision(.significantDigits(1...2))) : nil }
        return [message.modelLabel, cost].compactMap { $0 }.joined(separator: " · ")
    }

    private func action(_ name: String, _ symbol: String, _ run: @escaping () -> Void) -> some View {
        Button(action: run) { icon(symbol) }.accessibilityLabel(name)
    }

    private func icon(_ symbol: String) -> some View {
        Image(systemName: symbol).font(.subheadline).frame(width: 44, height: 36).contentShape(.rect)
    }
}

/// The saved facts an answer had to hand. Each opens to the fact and where it came from.
private struct MemoriesUsedView: View {
    let memories: [MemoryUsed]
    @State private var openId: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            FlowLayout(spacing: 6, lineSpacing: 6) {
                ForEach(memories) { memory in
                    let isOpen = openId == memory.id
                    Button { withAnimation(.snappy) { openId = isOpen ? nil : memory.id } } label: {
                        HStack(spacing: 4) {
                            Text("Used: \(memory.label)").lineLimit(1)
                            Image(systemName: "chevron.down").imageScale(.small)
                                .rotationEffect(.degrees(isOpen ? 180 : 0)).accessibilityHidden(true)
                        }
                        .font(.caption)
                        .foregroundStyle(Color.muted)
                        .padding(.horizontal, 11)
                        .frame(minHeight: 32)
                        .overlay { Capsule().strokeBorder(Color.line) }
                        .contentShape(.capsule)
                    }
                    .buttonStyle(.plain)
                    .accessibilityValue(isOpen ? "Open" : "Closed")
                }
            }
            if let memory = memories.first(where: { $0.id == openId }) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(memory.text).font(.footnote)
                    if let source = memory.source { Text(source).font(.caption).foregroundStyle(Color.muted) }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.sunken, in: .rect(cornerRadius: 12))
            }
        }
    }
}

/// One line saying what was done, opening to every step.
private struct ActivityView: View {
    @State private var isOpen = false
    let steps: [ToolStep]

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button { withAnimation(.snappy) { isOpen.toggle() } } label: {
                HStack(spacing: 6) {
                    Text(ActivityText.summary(steps)).multilineTextAlignment(.leading)
                    Image(systemName: "chevron.right").font(.caption.bold())
                        .rotationEffect(.degrees(isOpen ? 90 : 0)).accessibilityHidden(true)
                }
                .font(.subheadline).foregroundStyle(Color.muted).frame(minHeight: 32).contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityValue(isOpen ? "Open" : "Closed")
            if isOpen {
                ForEach(steps) { step in
                    HStack(alignment: .firstTextBaseline, spacing: 10) {
                        symbol(step.status).font(.footnote).frame(width: 16)
                        Text(step.label).font(.subheadline)
                    }
                    .accessibilityElement(children: .combine)
                }
            }
        }
    }

    private func symbol(_ status: String) -> some View {
        switch status.lowercased() {
        case "running": Image(systemName: "circle.dotted").foregroundStyle(Color.accentColor).accessibilityLabel("Running")
        case "failed": Image(systemName: "xmark").foregroundStyle(Color.danger).accessibilityLabel("Failed")
        case "denied": Image(systemName: "hand.raised").foregroundStyle(Color.warning).accessibilityLabel("Declined")
        case "stopped": Image(systemName: "stop").foregroundStyle(Color.muted).accessibilityLabel("Stopped")
        default: Image(systemName: "checkmark").foregroundStyle(Color.muted).accessibilityLabel("Done")
        }
    }
}

/// A picture made in this chat, or where to find it when another device made it.
private struct MadePictureView: View {
    @Environment(AppStore.self) private var store
    let picture: GeneratedImageAttachment
    @State private var isOpen = false

    var body: some View {
        if let url = store.generatedImageURL(for: picture), let image = UIImage(contentsOfFile: url.path) {
            Button { isOpen = true } label: {
                VStack(alignment: .leading, spacing: 6) {
                    Image(uiImage: image).resizable().scaledToFit()
                        .frame(maxWidth: 360, maxHeight: 360)
                        .clipShape(.rect(cornerRadius: 16))
                        .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Color.line) }
                    Label("Tap to preview, save or share", systemImage: "sparkles")
                        .font(.caption).foregroundStyle(Color.muted)
                }
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Generated image: \(picture.prompt)")
            .fullScreenCover(isPresented: $isOpen) { GeneratedImageLightboxSheet(attachment: picture, fileURL: url) }
        } else {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Image(systemName: "photo").foregroundStyle(Color.accentColor).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text("This picture is on the device that made it").font(.subheadline.weight(.medium))
                    if !picture.prompt.isEmpty {
                        Text(picture.prompt).font(.footnote).foregroundStyle(Color.muted).lineLimit(3)
                    }
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.surface, in: .rect(cornerRadius: 16))
            .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Color.line) }
            .accessibilityElement(children: .combine)
        }
    }
}

private struct ArtifactRow: View {
    let artifact: ArtifactRef

    var body: some View {
        HStack(spacing: 14) {
            Image(systemName: "doc.text").font(.title2).foregroundStyle(Color.accentColor).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(artifact.title).font(.body.weight(.medium)).lineLimit(2)
                Text("\(artifact.format.uppercased()) · \(artifact.sizeBytes.formatted(.byteCount(style: .file)))")
                    .font(.footnote).foregroundStyle(Color.muted)
            }
            Spacer()
            Image(systemName: "chevron.right").font(.footnote.bold()).foregroundStyle(Color.muted).accessibilityHidden(true)
        }
        .padding(14)
        .background(Color.surface, in: .rect(cornerRadius: 16))
        .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Color.line) }
        .contentShape(.rect)
        .accessibilityElement(children: .combine)
    }
}

/// Sleek compact rounded `Sources` pill replacing the legacy disclosure list.
private struct SourcesPillButton: View {
    let citations: [Citation]
    let action: () -> Void

    private var previewDomains: [String] {
        var seen: Set<String> = []
        var out: [String] = []
        for cite in citations {
            let domain = cite.shortDomain
            if seen.insert(domain).inserted {
                out.append(domain)
                if out.count >= 2 { break }
            }
        }
        return out
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Image(systemName: "globe")
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Color.muted)
                Text("Sources")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(Color.ink)
                if !previewDomains.isEmpty {
                    Text(previewDomains.joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(Color.muted)
                        .lineLimit(1)
                }
                Text("\(citations.count)")
                    .font(.caption2.weight(.semibold))
                    .monospacedDigit()
                    .foregroundStyle(Color.muted)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Color.sunken, in: Capsule())
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .background(Color.surface, in: Capsule())
            .overlay { Capsule().strokeBorder(Color.line) }
        }
        .buttonStyle(.plain)
        .accessibilityLabel(citations.count == 1 ? "View 1 source" : "View \(citations.count) sources")
    }
}

private struct SourcesSheetView: View {
    let citations: [Citation]
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            List {
                ForEach(citations) { citation in
                    if let url = URL(string: citation.locator), ["http", "https"].contains(url.scheme?.lowercased()) {
                        Link(destination: url) {
                            HStack(spacing: 12) {
                                Image(systemName: "globe")
                                    .font(.subheadline)
                                    .foregroundStyle(Color.muted)
                                    .frame(width: 24)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(citation.title)
                                        .font(.subheadline.weight(.medium))
                                        .foregroundStyle(Color.ink)
                                        .multilineTextAlignment(.leading)
                                    Text(citation.shortDomain)
                                        .font(.caption)
                                        .foregroundStyle(Color.muted)
                                }
                                Spacer(minLength: 8)
                                Image(systemName: "arrow.up.right")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Color.muted)
                            }
                            .padding(.vertical, 2)
                        }
                    } else {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(citation.title)
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(Color.ink)
                            Text(citation.shortDomain)
                                .font(.caption)
                                .foregroundStyle(Color.muted)
                        }
                        .padding(.vertical, 2)
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Color.sidebar)
            .navigationTitle(citations.count == 1 ? "1 source" : "\(citations.count) sources")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

/// Renders calm rounded domain citation pills (`alnwickcastle.com +1`) as crisp
/// retina inline capsule images so they sit naturally right after the full stop
/// on the exact same line (matching ChatGPT iOS) in both light and dark modes.
@MainActor
private enum CitationPillRenderer {
    static func image(label: String, colorScheme: ColorScheme, scale: CGFloat) -> UIImage {
        let isDark = (colorScheme == .dark)
        let fillColor = isDark
            ? UIColor(red: 0x23 / 255.0, green: 0x25 / 255.0, blue: 0x28 / 255.0, alpha: 1)
            : UIColor(red: 0xEF / 255.0, green: 0xED / 255.0, blue: 0xE6 / 255.0, alpha: 1)
        let strokeColor = isDark
            ? UIColor(red: 0x2B / 255.0, green: 0x2D / 255.0, blue: 0x31 / 255.0, alpha: 1)
            : UIColor(red: 0xE3 / 255.0, green: 0xE0 / 255.0, blue: 0xD8 / 255.0, alpha: 1)
        let textColor = isDark
            ? UIColor(red: 0xA2 / 255.0, green: 0xA4 / 255.0, blue: 0xA8 / 255.0, alpha: 1)
            : UIColor(red: 0x52 / 255.0, green: 0x55 / 255.0, blue: 0x5E / 255.0, alpha: 1)

        let baseFont = UIFont.preferredFont(forTextStyle: .caption2)
        let font = UIFont.systemFont(ofSize: min(12, max(10, baseFont.pointSize)), weight: .medium)
        let attrs: [NSAttributedString.Key: Any] = [
            .font: font,
            .foregroundColor: textColor,
        ]
        let textSize = (label as NSString).size(withAttributes: attrs)
        let hPad: CGFloat = 7
        let vPad: CGFloat = 2
        let size = CGSize(width: ceil(textSize.width + hPad * 2), height: ceil(textSize.height + vPad * 2))

        let format = UIGraphicsImageRendererFormat()
        format.scale = max(2, scale)
        format.opaque = false
        return UIGraphicsImageRenderer(size: size, format: format).image { _ in
            let rect = CGRect(origin: .zero, size: size).insetBy(dx: 0.5, dy: 0.5)
            let path = UIBezierPath(roundedRect: rect, cornerRadius: rect.height / 2)
            fillColor.setFill()
            path.fill()
            strokeColor.setStroke()
            path.lineWidth = 0.75
            path.stroke()
            let textOrigin = CGPoint(
                x: (size.width - textSize.width) / 2,
                y: (size.height - textSize.height) / 2
            )
            (label as NSString).draw(at: textOrigin, withAttributes: attrs)
        }
    }
}

private struct InlineCitedText: View {
    let text: String
    let citations: [Citation]
    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.displayScale) private var displayScale

    var body: some View {
        let segments = MarkdownBlock.inlineSegments(text, citations: citations)
        if segments.isEmpty {
            Text(MarkdownBlock.inline(text))
        } else {
            segments.reduce(Text("")) { partial, segment in
                switch segment {
                case .text(let chunk):
                    return partial + Text(MarkdownBlock.inline(chunk))
                case .citationGroup(let group):
                    let pill = CitationPillRenderer.image(
                        label: group.pillLabel,
                        colorScheme: colorScheme,
                        scale: displayScale
                    )
                    return partial + Text(" ") + Text(Image(uiImage: pill)).baselineOffset(-2.5)
                }
            }
        }
    }
}

/// An answer that flows in at a steady pace while it is written, however unevenly it arrives.
private struct FlowingAnswer: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    let text: String
    let citations: [Citation]
    let isLive: Bool
    let trustedMedia: Bool
    @State private var pace = Pace()

    @Observable @MainActor final class Pace {
        var shown: Int?
        @ObservationIgnored var text = ""
    }

    private var isFlowing: Bool { isLive && !reduceMotion }

    var body: some View {
        MarkdownView(
            text: isFlowing ? SmoothText.start(of: text, pace.shown ?? text.utf8.count) : text, citations: citations, isLive: isLive, trustedMedia: trustedMedia
        )
        .onChange(of: text, initial: true) { old, new in
            // An answer begun again starts from its first word.
            if !new.hasPrefix(old) { pace.shown = 0 }
            pace.text = new
        }
        .task(id: isFlowing) {
            guard isFlowing else { return }
            // What was already here when the chat was opened is not played back.
            var shown = pace.shown ?? pace.text.utf8.count
            var last = ContinuousClock.now
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(33))
                let now = ContinuousClock.now, passed = Double((now - last).components.attoseconds) / 1e18
                last = now
                if let restarted = pace.shown, restarted < shown { shown = restarted }
                shown = SmoothText.next(after: shown, of: pace.text, seconds: passed)
                if pace.shown != shown { pace.shown = shown }
            }
        }
    }
}

struct MarkdownView: View {
    let text: String
    let citations: [Citation]
    /// Still being written, so a card may only be half here.
    let isLive: Bool

    let trustedMedia: Bool

    init(text: String, citations: [Citation] = [], isLive: Bool = false, trustedMedia: Bool = false) {
        self.text = text
        self.citations = citations
        self.isLive = isLive
        self.trustedMedia = trustedMedia
    }

    var body: some View {
        let blocks = MarkdownBlock.parse(text)
        VStack(alignment: .leading, spacing: 12) {
            // Blocks only ever grow at the end, so their place is their identity.
            ForEach(blocks.indices, id: \.self) { draw(blocks[$0]) }
        }
        .textSelection(.enabled)
    }

    @ViewBuilder private func draw(_ block: MarkdownBlock) -> some View {
        switch block {
        case .heading(let level, let text):
            InlineCitedText(text: text, citations: citations)
                .font(level == 1 ? .title2.bold() : level == 2 ? .title3.bold() : .headline)
                .padding(.top, 4)
                .accessibilityAddTraits(.isHeader)
        case .paragraph(let text):
            InlineCitedText(text: text, citations: citations).lineSpacing(4)
        case .item(let depth, let marker, let text):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(marker).foregroundStyle(Color.muted).monospacedDigit()
                InlineCitedText(text: text, citations: citations).lineSpacing(4)
            }
            .padding(.leading, CGFloat(depth) * 18)
            .accessibilityElement(children: .combine)
        case .quote(let text):
            InlineCitedText(text: text, citations: citations).foregroundStyle(Color.muted).padding(.leading, 14)
                .overlay(alignment: .leading) { Capsule().fill(Color.line).frame(width: 3) }
        case .code(let language, let code):
            switch language.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            case "teyrin-weather":
                if let weather = WeatherCardData.parse(code) {
                    WeatherForecastCardView(card: weather)
                } else if isLive {
                    RichCardLoadingView(label: "Loading weather forecast…")
                }
            case "teyrin-gallery":
                if let gallery = GalleryCardData.parse(code) {
                    ImageGalleryCardView(card: gallery)
                } else if isLive {
                    RichCardLoadingView(label: "Loading photos…")
                }
            case "teyrin-bars":
                if let bars = BarsCardData.parse(code) {
                    BarsComparisonCardView(card: bars)
                } else if isLive {
                    RichCardLoadingView(label: "Loading comparison…")
                }
            case "teyrin-chart":
                if let chart = ChartCardData.parse(code) {
                    AnswerChartView(card: chart)
                } else if isLive {
                    RichCardLoadingView(label: "Drawing chart…")
                }
            case "teyrin-cards":
                if let cards = ProductCardsData.parse(code, trustedMedia: trustedMedia) {
                    ProductCardsView(card: cards)
                } else if isLive {
                    RichCardLoadingView(label: "Setting out the picks…")
                }
            case "teyrin-map":
                if let places = PlacesCardData.parse(code) {
                    PlacesCardView(card: places)
                } else if isLive {
                    RichCardLoadingView(label: "Finding the places…")
                }
            case GeneratedImageAttachment.noteKind:
                if let picture = GeneratedImageAttachment(note: code) { MadePictureView(picture: picture) }
            default:
                CodeView(language: language, code: code)
            }
        case .table(let header, let rows):
            TableView(header: header, rows: rows, citations: citations)
        case .rule: Rectangle().fill(Color.line).frame(height: 1)
        }
    }
}

private struct CodeView: View {
    let language: String
    let code: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language.isEmpty ? "Code" : language)
                Spacer()
                Button("Copy") { UIPasteboard.general.string = code }.frame(minHeight: 36)
            }
            .font(.footnote).foregroundStyle(Color.muted).padding(.horizontal, 14)
            ScrollView(.horizontal) {
                Text(code).font(.footnote.monospaced()).padding([.horizontal, .bottom], 14)
            }
        }
        .background(Color.codeBackground, in: .rect(cornerRadius: 12))
    }
}

/// Non-clipping mobile Markdown table:
/// - 1–2 columns: constrained 100% inside the available viewport width with clean multi-line wrapping.
/// - 3+ columns: rendered as clean stacked cards (bold header label + wrapped value per field) so
///   wide comparison tables never overflow off-screen on narrow iPhones.
private struct TableView: View {
    let header: [String]
    let rows: [[String]]
    let citations: [Citation]

    var body: some View {
        switch MarkdownTableLayout.style(columnCount: header.count) {
        case .compactColumns:
            compactTwoColumnTable
        case .stackedCards:
            stackedCardsTable
        }
    }

    private var compactTwoColumnTable: some View {
        Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 12, verticalSpacing: 10) {
            GridRow {
                compactRowCells(header, isHeader: true)
            }
            ForEach(rows.indices, id: \.self) { index in
                Rectangle().fill(Color.line).frame(height: 1).gridCellUnsizedAxes(.horizontal)
                GridRow {
                    compactRowCells(rows[index], isHeader: false)
                }
            }
        }
        .font(.subheadline)
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.surface, in: .rect(cornerRadius: 12))
        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Color.line) }
    }

    @ViewBuilder
    private func compactRowCells(_ row: [String], isHeader: Bool) -> some View {
        if header.count <= 1 {
            let text = row.first ?? ""
            InlineCitedText(text: text, citations: citations)
                .fontWeight(isHeader ? .semibold : .regular)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            let first = row.indices.contains(0) ? row[0] : ""
            let second = row.indices.contains(1) ? row[1] : ""
            InlineCitedText(text: first, citations: citations)
                .fontWeight(isHeader ? .semibold : .medium)
                .foregroundStyle(isHeader ? Color.ink : Color.muted)
                .fixedSize(horizontal: false, vertical: true)
                .frame(minWidth: 76, maxWidth: 126, alignment: .leading)
            InlineCitedText(text: second, citations: citations)
                .fontWeight(isHeader ? .semibold : .regular)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var stackedCardsTable: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(rows.indices, id: \.self) { rowIndex in
                let row = rows[rowIndex]
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(header.indices, id: \.self) { col in
                        let label = header[col].trimmingCharacters(in: .whitespacesAndNewlines)
                        let value = col < row.count ? row[col].trimmingCharacters(in: .whitespacesAndNewlines) : ""
                        if !value.isEmpty {
                            VStack(alignment: .leading, spacing: 2) {
                                if !label.isEmpty {
                                    Text(MarkdownBlock.inline(label))
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(Color.muted)
                                }
                                InlineCitedText(text: value, citations: citations)
                                    .font(col == 0 ? .subheadline.weight(.semibold) : .subheadline)
                                    .foregroundStyle(Color.ink)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
                .padding(12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Color.line)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

private struct RichCardLoadingView: View {
    let label: String

    var body: some View {
        Text(label)
            .font(.footnote)
            .foregroundStyle(Color.muted)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 14)
            .padding(.vertical, 12)
            .background(Color.surface, in: .rect(cornerRadius: 14))
            .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color.line) }
    }
}

private struct WeatherForecastCardView: View {
    let card: WeatherCardData
    @Environment(AppStore.self) private var store

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .center) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(card.location).font(.headline)
                    Text(card.dateLabel).font(.footnote).foregroundStyle(Color.muted)
                }
                Spacer()
                HStack(spacing: 8) {
                    Image(systemName: symbol(card.headerIcon))
                        .font(.title2)
                        .foregroundStyle(Color.accentColor)
                    Text(store.region.temperatures(card.tempRangeC)).font(.title3.bold())
                }
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(card.summary).font(.subheadline).foregroundStyle(Color.muted)
                if let wind = card.windSummary {
                    Text(store.region.wind(wind)).font(.footnote).foregroundStyle(Color.muted)
                }
            }

            Rectangle().fill(Color.line).frame(height: 1)

            ScrollView(.horizontal) {
                HStack(spacing: 10) {
                    ForEach(card.hourly, id: \.time) { slot in
                        VStack(spacing: 5) {
                            Text(WeatherCardData.formatHourShort(slot.time))
                                .font(.caption)
                                .foregroundStyle(Color.muted)
                            Image(systemName: symbol(WeatherCardData.normalizedIcon(slot.icon, rainPct: slot.rainPct)))
                                .font(.body)
                                .frame(height: 22)
                                .foregroundStyle(Color.accentColor)
                            Text(store.region.temperature(slot.tempC))
                                .font(.subheadline.weight(.semibold))
                            Text("\(slot.rainPct)% rain")
                                .font(.caption2)
                                .foregroundStyle(Color.accentColor)
                        }
                        .frame(minWidth: 56)
                        .padding(.vertical, 8)
                        .padding(.horizontal, 8)
                        .background(Color.sunken, in: .rect(cornerRadius: 12))
                    }
                }
            }
            .scrollIndicators(.hidden)

            if let bestWindow = card.bestWindow {
                Text(bestWindow)
                    .font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .background(Color.sunken, in: .rect(cornerRadius: 12))
            }
        }
        .padding(16)
        .background(Color.surface, in: .rect(cornerRadius: 16))
        .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Color.line) }
    }

    private func symbol(_ kind: String) -> String {
        switch kind.lowercased() {
        case "sun": "sun.max.fill"
        case "partly_cloudy": "cloud.sun.fill"
        case "drizzle": "cloud.drizzle.fill"
        case "rain": "cloud.rain.fill"
        case "storm": "cloud.bolt.rain.fill"
        case "snow": "cloud.snow.fill"
        case "fog": "cloud.fog.fill"
        default: "cloud.fill"
        }
    }
}

/// Exact 60/40 horizontal split layout for ChatGPT's editorial 3-photo bento
/// collage (1 large hero left + 2 stacked right) with zero GeometryReader height bugs.
private struct BentoSplitLayout: Layout {
    let spacing: CGFloat
    let leftRatio: CGFloat
    let totalHeight: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? 320
        return CGSize(width: width, height: totalHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        guard subviews.count >= 2 else {
            subviews.first?.place(
                at: bounds.origin,
                proposal: ProposedViewSize(width: bounds.width, height: totalHeight)
            )
            return
        }
        let usable = max(0, bounds.width - spacing)
        let leftWidth = floor(usable * leftRatio)
        let rightWidth = max(0, usable - leftWidth)
        subviews[0].place(
            at: CGPoint(x: bounds.minX, y: bounds.minY),
            proposal: ProposedViewSize(width: leftWidth, height: totalHeight)
        )
        subviews[1].place(
            at: CGPoint(x: bounds.minX + leftWidth + spacing, y: bounds.minY),
            proposal: ProposedViewSize(width: rightWidth, height: totalHeight)
        )
    }
}

private struct GalleryLightboxSelection: Identifiable {
    let startIndex: Int
    var id: Int { startIndex }
}

private struct ImageGalleryCardView: View {
    let card: GalleryCardData
    @State private var lightboxSelection: GalleryLightboxSelection?

    private let tileGap: CGFloat = 3
    private let bentoHeight: CGFloat = 220

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            collageBody
                .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 16, style: .continuous)
                        .strokeBorder(Color.line)
                }

            let footer = [card.title, card.images.first?.attribution].compactMap { $0 }.joined(separator: " · ")
            if !footer.isEmpty {
                Text(footer)
                    .font(.caption)
                    .foregroundStyle(Color.muted)
                    .lineLimit(1)
            }
        }
        .sheet(item: $lightboxSelection) { selection in
            GalleryLightboxSheet(card: card, startIndex: selection.startIndex)
        }
    }

    @ViewBuilder
    private var collageBody: some View {
        switch card.images.count {
        case 0:
            EmptyView()
        case 1:
            photoTile(index: 0, height: 210)
        case 2:
            BentoSplitLayout(spacing: tileGap, leftRatio: 0.5, totalHeight: 170) {
                photoTile(index: 0, height: 170)
                photoTile(index: 1, height: 170)
            }
        default:
            let rightTileHeight = (bentoHeight - tileGap) / 2
            let overflowCount = max(0, card.images.count - 3)
            BentoSplitLayout(spacing: tileGap, leftRatio: 0.6, totalHeight: bentoHeight) {
                photoTile(index: 0, height: bentoHeight)
                VStack(spacing: tileGap) {
                    photoTile(index: 1, height: rightTileHeight)
                    photoTile(index: 2, height: rightTileHeight, extraCountBadge: overflowCount)
                }
            }
        }
    }

    private func photoTile(index: Int, height: CGFloat, extraCountBadge: Int = 0) -> some View {
        let item = card.images[index]
        return Button {
            lightboxSelection = GalleryLightboxSelection(startIndex: index)
        } label: {
            ZStack {
                Color.sunken
                AsyncImage(url: item.url) { phase in
                    switch phase {
                    case .success(let image):
                        image
                            .resizable()
                            .scaledToFill()
                    default:
                        Color.sunken
                    }
                }
                if extraCountBadge > 0 {
                    Color.black.opacity(0.42)
                    Text("+\(extraCountBadge)")
                        .font(.title3.bold())
                        .foregroundStyle(Color.white)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(Color.black.opacity(0.35), in: Capsule())
                }
            }
            .frame(maxWidth: .infinity)
            .frame(height: height)
            .clipped()
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(
            extraCountBadge > 0
                ? "\(item.alt), plus \(extraCountBadge) more photos"
                : item.alt
        )
    }
}

private struct GalleryLightboxSheet: View {
    let card: GalleryCardData
    @State private var selectedIndex: Int
    @Environment(\.dismiss) private var dismiss

    init(card: GalleryCardData, startIndex: Int) {
        self.card = card
        let safeIdx = max(0, min(max(0, card.images.count - 1), startIndex))
        _selectedIndex = State(initialValue: safeIdx)
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                TabView(selection: $selectedIndex) {
                    ForEach(card.images.indices, id: \.self) { idx in
                        let item = card.images[idx]
                        VStack(spacing: 12) {
                            Spacer(minLength: 0)
                            AsyncImage(url: item.url) { phase in
                                switch phase {
                                case .success(let image):
                                    image
                                        .resizable()
                                        .scaledToFit()
                                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                                case .failure:
                                    Image(systemName: "photo")
                                        .font(.largeTitle)
                                        .foregroundStyle(Color.muted)
                                default:
                                    ProgressView()
                                }
                            }
                            .padding(.horizontal, 16)
                            Spacer(minLength: 0)
                            VStack(alignment: .leading, spacing: 6) {
                                Text(item.alt)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(Color.ink)
                                HStack {
                                    if let attr = item.attribution ?? item.sourceTitle {
                                        Text(attr)
                                            .font(.caption)
                                            .foregroundStyle(Color.muted)
                                    }
                                    Spacer()
                                    if let sourceUrl = item.sourceUrl {
                                        Link("Open source", destination: sourceUrl)
                                            .font(.caption.weight(.semibold))
                                    }
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 20)
                            .padding(.bottom, 24)
                        }
                        .tag(idx)
                    }
                }
                .tabViewStyle(.page(indexDisplayMode: .automatic))
            }
            .background(Color.canvas)
            .navigationTitle(card.title ?? "Photos (\(selectedIndex + 1)/\(card.images.count))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
    }
}

private struct BarsComparisonCardView: View {
    let card: BarsCardData

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let title = card.title {
                Text(title).font(.headline)
            }
            VStack(spacing: 10) {
                ForEach(card.items) { item in
                    HStack(spacing: 12) {
                        Text(item.label)
                            .font(.subheadline)
                            .frame(width: 88, alignment: .leading)
                            .lineLimit(1)
                        GeometryReader { proxy in
                            ZStack(alignment: .leading) {
                                Capsule().fill(Color.sunken)
                                Capsule()
                                    .fill(barColor(item.tone))
                                    .frame(width: max(8, proxy.size.width * item.ratio))
                            }
                        }
                        .frame(height: 8)
                        Text(item.value)
                            .font(.subheadline.weight(.semibold))
                            .monospacedDigit()
                    }
                }
            }
            if let caption = card.caption {
                Text(caption).font(.footnote).foregroundStyle(Color.muted)
            }
        }
        .padding(16)
        .background(Color.surface, in: .rect(cornerRadius: 16))
        .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Color.line) }
    }

    private func barColor(_ tone: String?) -> Color {
        switch tone?.lowercased() {
        case "green": Color.green
        case "amber": Color.warning
        case "red": Color.danger
        case "muted": Color.muted
        default: Color.accentColor
        }
    }
}

private struct LivePlanCard: View {
    let steps: [LivePlanStep]
    @State private var expanded = true

    private var doneCount: Int {
        steps.count { $0.status == .done }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                withAnimation(.snappy) { expanded.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Text("Plan")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Color.ink)
                    Text("\(doneCount) of \(steps.count) done")
                        .font(.caption)
                        .foregroundStyle(Color.muted)
                    Spacer()
                    Image(systemName: "chevron.down")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Color.muted)
                        .rotationEffect(.degrees(expanded ? 180 : 0))
                        .accessibilityHidden(true)
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Plan, \(doneCount) of \(steps.count) done")
            .accessibilityValue(expanded ? "Open" : "Closed")

            if expanded {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(steps) { step in
                        HStack(alignment: .center, spacing: 10) {
                            statusIcon(step.status)
                            Text(step.title)
                                .font(step.status == .inProgress ? .subheadline.weight(.semibold) : .subheadline)
                                .foregroundStyle(stepColor(step.status))
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.surface, in: .rect(cornerRadius: 14))
        .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color.line) }
    }

    @ViewBuilder
    private func statusIcon(_ status: LivePlanStep.Status) -> some View {
        switch status {
        case .done:
            Image(systemName: "checkmark.circle.fill")
                .font(.subheadline)
                .foregroundStyle(Color.green)
                .accessibilityLabel("Done")
        case .inProgress:
            Image(systemName: "circle.inset.filled")
                .font(.subheadline)
                .foregroundStyle(Color.accentColor)
                .accessibilityLabel("In progress")
        case .failed:
            Image(systemName: "exclamationmark.circle")
                .font(.subheadline)
                .foregroundStyle(Color.danger)
                .accessibilityLabel("Failed")
        case .pending, .skipped:
            Image(systemName: "circle")
                .font(.subheadline)
                .foregroundStyle(Color.muted.opacity(0.6))
                .accessibilityLabel(status == .skipped ? "Skipped" : "Pending")
        }
    }

    private func stepColor(_ status: LivePlanStep.Status) -> Color {
        switch status {
        case .inProgress: Color.ink
        case .failed: Color.danger
        case .done, .pending, .skipped: Color.muted
        }
    }
}

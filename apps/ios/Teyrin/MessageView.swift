import SwiftUI
import TeyrinCore

struct MessageView: View {
    let message: ChatMessage
    let isLive: Bool
    let open: (ArtifactRef) -> Void
    let report: () -> Void
    @State private var hasCopied = false

    var body: some View {
        if message.role == "user" {
            VStack(alignment: .trailing, spacing: 6) {
                Text(message.content)
                    .textSelection(.enabled)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 11)
                    .background(Color.sunken, in: .rect(cornerRadius: 20))
                ForEach(message.attachedNames, id: \.self) {
                    Label($0, systemImage: "paperclip").font(.footnote).foregroundStyle(Color.muted)
                }
            }
            .padding(.leading, 40)
            .frame(maxWidth: .infinity, alignment: .trailing)
        } else {
            VStack(alignment: .leading, spacing: 14) {
                if !steps.isEmpty { ActivityView(steps: steps) }
                if !message.content.isEmpty { MarkdownView(text: message.content) }
                ForEach(message.artifacts) { artifact in
                    Button { open(artifact) } label: { ArtifactRow(artifact: artifact) }.buttonStyle(.plain)
                }
                if !message.citations.isEmpty { SourcesView(citations: message.citations) }
                if !isLive, !message.content.isEmpty { footer }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    /// The live line says what is happening now, so this says only what is done.
    private var steps: [ToolStep] {
        isLive ? message.toolSteps.filter { $0.status.lowercased() != "running" } : message.toolSteps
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

private struct SourcesView: View {
    let citations: [Citation]

    var body: some View {
        DisclosureGroup(citations.count == 1 ? "1 source" : "\(citations.count) sources") {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(citations) { citation in
                    if let url = URL(string: citation.locator), ["http", "https"].contains(url.scheme) {
                        Link(destination: url) {
                            VStack(alignment: .leading) {
                                Text(citation.title).multilineTextAlignment(.leading)
                                Text(url.host() ?? "").font(.footnote).foregroundStyle(Color.muted)
                            }
                        }
                    } else {
                        Text(citation.title)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 8)
        }
        .font(.subheadline)
        .tint(Color.muted)
    }
}

struct MarkdownView: View {
    let text: String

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
            Text(MarkdownBlock.inline(text))
                .font(level == 1 ? .title2.bold() : level == 2 ? .title3.bold() : .headline)
                .padding(.top, 4)
                .accessibilityAddTraits(.isHeader)
        case .paragraph(let text): Text(MarkdownBlock.inline(text)).lineSpacing(4)
        case .item(let depth, let marker, let text):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(marker).foregroundStyle(Color.muted).monospacedDigit()
                Text(MarkdownBlock.inline(text)).lineSpacing(4)
            }
            .padding(.leading, CGFloat(depth) * 18)
            .accessibilityElement(children: .combine)
        case .quote(let text):
            Text(MarkdownBlock.inline(text)).foregroundStyle(Color.muted).padding(.leading, 14)
                .overlay(alignment: .leading) { Capsule().fill(Color.line).frame(width: 3) }
        case .code(let language, let code): CodeView(language: language, code: code)
        case .table(let header, let rows): TableView(header: header, rows: rows)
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

private struct TableView: View {
    let header: [String]
    let rows: [[String]]

    var body: some View {
        ScrollView(.horizontal) {
            Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 20, verticalSpacing: 10) {
                GridRow { cells(header) }.fontWeight(.semibold)
                ForEach(rows.indices, id: \.self) { index in
                    Rectangle().fill(Color.line).frame(height: 1).gridCellUnsizedAxes(.horizontal)
                    GridRow { cells(rows[index]) }
                }
            }
            .font(.subheadline)
            .padding(14)
        }
        .scrollIndicators(.hidden)
        .background(Color.surface, in: .rect(cornerRadius: 12))
        .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Color.line) }
    }

    private func cells(_ row: [String]) -> some View {
        ForEach(row.indices, id: \.self) { Text(MarkdownBlock.inline(row[$0])).frame(maxWidth: 260, alignment: .leading) }
    }
}

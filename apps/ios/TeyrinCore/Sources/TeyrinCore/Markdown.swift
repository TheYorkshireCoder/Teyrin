import Foundation

/// The parts of a reply, ready to draw. Small on purpose: it covers what models
/// write, and anything it doesn't know is shown as plain text.
public enum MarkdownBlock: Equatable, Sendable {
    case heading(level: Int, String)
    case paragraph(String)
    case item(depth: Int, marker: String, String)
    case quote(String)
    case code(language: String, String)
    case table(header: [String], rows: [[String]])
    case rule

    public static func parse(_ text: String) -> [MarkdownBlock] {
        var blocks: [MarkdownBlock] = []
        var paragraph: [String] = []
        let lines = text.components(separatedBy: "\n")
        var index = 0
        func flush() {
            if !paragraph.isEmpty { blocks.append(.paragraph(paragraph.joined(separator: "\n"))) }
            paragraph = []
        }
        while index < lines.count {
            let line = lines[index]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            index += 1
            if trimmed.hasPrefix("```") || trimmed.hasPrefix("~~~") {
                flush()
                let fence = String(trimmed.prefix(3))
                var code: [String] = []
                while index < lines.count, !lines[index].trimmingCharacters(in: .whitespaces).hasPrefix(fence) {
                    code.append(lines[index])
                    index += 1
                }
                index += 1
                let language = trimmed.dropFirst(3).trimmingCharacters(in: .whitespaces)
                blocks.append(.code(language: language, code.joined(separator: "\n")))
            } else if trimmed.isEmpty {
                flush()
            } else if let match = trimmed.wholeMatch(of: /(#{1,6})\s+(.+?)\s*#*/) {
                flush()
                blocks.append(.heading(level: match.1.count, String(match.2)))
            } else if trimmed.wholeMatch(of: /(-\s*){3,}|(\*\s*){3,}|(_\s*){3,}/) != nil {
                flush()
                blocks.append(.rule)
            } else if let match = line.wholeMatch(of: /(\s*)([-*+]|\d{1,4}[.)])\s+(.*)/) {
                flush()
                let marker = String(match.2)
                blocks.append(.item(
                    depth: min(match.1.count / 2, 4), marker: "-*+".contains(marker) ? "•" : marker, String(match.3)
                ))
            } else if trimmed.hasPrefix(">") {
                flush()
                let body = trimmed.dropFirst().trimmingCharacters(in: .whitespaces)
                if case .quote(let before) = blocks.last, index >= 2, lines[index - 2].contains(">") {
                    blocks[blocks.count - 1] = .quote(before + "\n" + body)
                } else {
                    blocks.append(.quote(body))
                }
            } else if trimmed.hasPrefix("|"), index < lines.count, isDivider(lines[index]) {
                flush()
                index += 1
                let header = cells(trimmed)
                var rows: [[String]] = []
                while index < lines.count, lines[index].trimmingCharacters(in: .whitespaces).hasPrefix("|") {
                    let row = cells(lines[index])
                    rows.append((0..<header.count).map { $0 < row.count ? row[$0] : "" })
                    index += 1
                }
                blocks.append(.table(header: header, rows: rows))
            } else {
                paragraph.append(trimmed)
            }
        }
        flush()
        return blocks
    }

    /// Bold, italics, code and links. A link opens only if it goes to the web:
    /// a reply can't start a call or open another app.
    public static func inline(_ text: String) -> AttributedString {
        let clean = text.replacing(/\[\[cite:[^\]]*\]\]/, with: "")
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .inlineOnlyPreservingWhitespace, failurePolicy: .returnPartiallyParsedIfPossible
        )
        guard var styled = try? AttributedString(markdown: clean, options: options) else { return AttributedString(clean) }
        for run in styled.runs {
            if let link = run.link, !["http", "https"].contains(link.scheme?.lowercased()) { styled[run.range].link = nil }
        }
        return styled
    }

    private static func isDivider(_ line: String) -> Bool {
        let trimmed = line.trimmingCharacters(in: .whitespaces)
        return trimmed.contains("-") && trimmed.allSatisfy { "|-: ".contains($0) }
    }

    private static func cells(_ line: String) -> [String] {
        var text = Substring(line.trimmingCharacters(in: .whitespaces))
        if text.hasPrefix("|") { text = text.dropFirst() }
        if text.hasSuffix("|") { text = text.dropLast() }
        return text.split(separator: "|", omittingEmptySubsequences: false).map {
            $0.trimmingCharacters(in: .whitespaces)
        }
    }
}

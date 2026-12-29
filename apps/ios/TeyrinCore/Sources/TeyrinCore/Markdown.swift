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
    /// Strips `[[cite:...]]` markers cleanly without leaving stray `" ."` spaces before punctuation.
    public static func inline(_ text: String) -> AttributedString {
        let stripped = text.replacing(/\[\[cite:[^\]]*\]\]/, with: "")
        let clean = cleanInlineSpacing(stripped)
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .inlineOnlyPreservingWhitespace, failurePolicy: .returnPartiallyParsedIfPossible
        )
        guard var styled = try? AttributedString(markdown: clean, options: options) else { return AttributedString(clean) }
        for run in styled.runs {
            if let link = run.link, !["http", "https"].contains(link.scheme?.lowercased()) { styled[run.range].link = nil }
        }
        return styled
    }

    /// Cleans stray horizontal spaces immediately before punctuation (e.g. `" ."` left
    /// behind by stripped inline links or citation markers) while preserving inline
    /// backtick code spans untouched.
    public static func cleanInlineSpacing(_ text: String) -> String {
        guard !text.isEmpty else { return text }
        let parts = text.split(separator: "`", omittingEmptySubsequences: false)
        var rebuilt: [String] = []
        rebuilt.reserveCapacity(parts.count)
        for (idx, part) in parts.enumerated() {
            if idx % 2 == 1 {
                // Inside inline code span — keep verbatim.
                rebuilt.append(String(part))
            } else {
                var s = String(part)
                // Remove empty markdown links left behind by stripped links: "[](...)" -> ""
                s = s.replacingOccurrences(of: #"\[\s*\]\([^)]*\)"#, with: "", options: .regularExpression)
                // Collapse repeated spaces/tabs (preserving newlines).
                s = s.replacingOccurrences(of: #"[ \t]{2,}"#, with: " ", options: .regularExpression)
                // Remove stray space immediately before punctuation (except leading ellipsis "...").
                s = s.replacingOccurrences(of: #"[ \t]+([.,;:!?])(?!\.\.)"#, with: "$1", options: .regularExpression)
                // Remove empty parens left behind when an inline link was stripped: "( )" -> ""
                s = s.replacingOccurrences(of: #"[ \t]*\(\s*\)"#, with: "", options: .regularExpression)
                rebuilt.append(s)
            }
        }
        return rebuilt.joined(separator: "`")
    }

    /// Parses inline text into alternating prose segments and collapsed domain citation pills
    /// (`alnwickcastle.com +1`), automatically moving immediately following sentence punctuation
    /// BEFORE the pill so pills sit calmly after the full stop with zero stray `" ."` spaces.
    public static func inlineSegments(_ text: String, citations: [Citation]) -> [InlineMarkdownSegment] {
        guard text.contains("[[cite:") else {
            let cleaned = cleanInlineSpacing(text)
            return cleaned.isEmpty ? [] : [.text(cleaned)]
        }
        let citeById = Dictionary(citations.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        guard let groupRegex = try? NSRegularExpression(
            pattern: #"(?:\[\[cite:([^\]\s]+)\]\](?:[\s,;·]*\[\[cite:([^\]\s]+)\]\])*)"#,
            options: []
        ),
        let singleRegex = try? NSRegularExpression(pattern: #"\[\[cite:([^\]\s]+)\]\]"#, options: [])
        else {
            let cleaned = cleanInlineSpacing(text.replacing(/\[\[cite:[^\]]*\]\]/, with: ""))
            return cleaned.isEmpty ? [] : [.text(cleaned)]
        }

        let ns = text as NSString
        let matches = groupRegex.matches(in: text, range: NSRange(location: 0, length: ns.length))
        guard !matches.isEmpty else {
            let cleaned = cleanInlineSpacing(text)
            return cleaned.isEmpty ? [] : [.text(cleaned)]
        }

        var segments: [InlineMarkdownSegment] = []
        var cursor = 0
        var groupIndex = 0

        func appendText(_ chunk: String) {
            guard !chunk.isEmpty else { return }
            if case .text(let prev) = segments.last {
                segments[segments.count - 1] = .text(prev + chunk)
            } else {
                segments.append(.text(chunk))
            }
        }

        for match in matches {
            guard match.range.location >= cursor else { continue }
            var prefix = ns.substring(with: NSRange(location: cursor, length: match.range.location - cursor))
            let rawGroup = ns.substring(with: match.range)
            let rawGroupNs = rawGroup as NSString
            let idMatches = singleRegex.matches(in: rawGroup, range: NSRange(location: 0, length: rawGroupNs.length))

            var resolved: [Citation] = []
            var seenLocators: Set<String> = []
            for idMatch in idMatches {
                let cid = rawGroupNs.substring(with: idMatch.range(at: 1))
                if let cite = citeById[cid] {
                    let dedupeKey = cite.locator.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    if seenLocators.insert(dedupeKey.isEmpty ? cite.id : dedupeKey).inserted {
                        resolved.append(cite)
                    }
                }
            }

            var nextCursor = match.range.location + match.range.length
            if resolved.isEmpty {
                // Unknown citation marker — strip cleanly without creating stray space before punctuation.
                appendText(prefix)
                cursor = nextCursor
                continue
            }

            // Look ahead right after the citation run: if sentence punctuation immediately follows
            // (e.g. "Dogs are welcome [[cite:c1]] [[cite:c2]]."), move the punctuation BEFORE the pill!
            var movedPunctuation = ""
            if nextCursor < ns.length {
                let remainder = ns.substring(from: nextCursor)
                if let punctMatch = remainder.wholeMatch(of: /^([ \t]*)([)\]”"’']?[.,;:!?]+[”"’'\)\]]*)(?=$|[\s\n])([\s\S]*)/) {
                    movedPunctuation = String(punctMatch.2)
                    let consumedLen = (String(punctMatch.1) + movedPunctuation as NSString).length
                    nextCursor += consumedLen
                }
            }

            // Trim trailing spaces from prefix before punctuation or pill so there is never " ."
            while prefix.hasSuffix(" ") || prefix.hasSuffix("\t") {
                prefix.removeLast()
            }
            if !movedPunctuation.isEmpty {
                prefix += movedPunctuation
            }
            appendText(prefix)

            groupIndex += 1
            segments.append(.citationGroup(InlineCitationGroup(id: "cg_\(groupIndex)", citations: resolved)))
            cursor = nextCursor
        }

        if cursor < ns.length {
            appendText(ns.substring(from: cursor))
        }

        // Final spacing pass on all text segments (keeps leading single space after a pill intact).
        return segments.compactMap { seg in
            switch seg {
            case .text(let raw):
                let hasLeadingSpace = raw.hasPrefix(" ")
                let cleaned = cleanInlineSpacing(raw)
                let finalText = (hasLeadingSpace && !cleaned.hasPrefix(" ") && !cleaned.isEmpty) ? " \(cleaned)" : cleaned
                return finalText.isEmpty ? nil : .text(finalText)
            case .citationGroup(let group):
                return .citationGroup(group)
            }
        }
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

public extension Citation {
    /// Clean short host domain without leading `www.` (e.g. `alnwickcastle.com`),
    /// falling back to a concise title label when the locator has no web host.
    var shortDomain: String {
        if let url = URL(string: locator.trimmingCharacters(in: .whitespacesAndNewlines)),
           let host = url.host?.lowercased(), !host.isEmpty
        {
            if host.hasPrefix("www.") {
                return String(host.dropFirst(4))
            }
            return host
        }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return cleanTitle.isEmpty ? id : String(cleanTitle.prefix(24))
    }
}

public struct InlineCitationGroup: Equatable, Sendable, Identifiable {
    public let id: String
    public let citations: [Citation]

    public init(id: String, citations: [Citation]) {
        self.id = id
        self.citations = citations
    }

    public var primaryDomain: String {
        citations.first?.shortDomain ?? "source"
    }

    /// Compact pill label, e.g. `"alnwickcastle.com"` or `"alnwickcastle.com +1"`.
    public var pillLabel: String {
        let extra = max(0, citations.count - 1)
        return extra > 0 ? "\(primaryDomain) +\(extra)" : primaryDomain
    }

    public var accessibilityLabel: String {
        let names = citations.map(\.shortDomain).joined(separator: ", ")
        return citations.count == 1 ? "Source: \(names)" : "Sources: \(names)"
    }
}

public enum InlineMarkdownSegment: Equatable, Sendable {
    case text(String)
    case citationGroup(InlineCitationGroup)
}

public enum MarkdownTableLayout: Equatable, Sendable {
    /// 1- or 2-column tables constrained strictly inside available mobile viewport width.
    case compactColumns
    /// 3+ column tables rendered as clean stacked cards so nothing clips off-screen.
    case stackedCards

    public static func style(columnCount: Int) -> MarkdownTableLayout {
        columnCount >= 3 ? .stackedCards : .compactColumns
    }
}

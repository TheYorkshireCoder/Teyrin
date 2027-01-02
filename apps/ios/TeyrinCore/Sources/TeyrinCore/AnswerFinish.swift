import Foundation

/// The last touches to an answer written on this phone: cards go once, after the opening words, and are never the model's own.
enum AnswerFinish {
    /// A weather card or place photos, wherever in the text. Only Teyrin makes these.
    private static let made = #"```[ \t]*teyrin-(weather|gallery|generated-image)[ \t]*\r?\n([\s\S]*?)```"#

    private static func cards(in text: String) -> [(kind: String, code: String)] {
        guard text.contains("teyrin-"), let regex = try? NSRegularExpression(pattern: made, options: .caseInsensitive) else { return [] }
        return regex.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap { match in
            guard let kind = Range(match.range(at: 1), in: text), let code = Range(match.range(at: 2), in: text) else { return nil }
            return (text[kind].lowercased(), String(text[code]))
        }
    }

    /// What a card is about, to tell when it was shown before.
    private static func subject(_ card: (kind: String, code: String)) -> String? {
        func plain(_ text: String) -> String {
            text.lowercased().split { !$0.isLetter && !$0.isNumber }.joined(separator: " ")
        }
        switch card.kind {
        case "weather":
            guard let weather = WeatherCardData.parse(card.code) else { return nil }
            let place = plain(weather.location).replacingOccurrences(
                of: #"\b(?:united kingdom|england|scotland|wales|northern ireland|gb|uk)$"#, with: "uk", options: .regularExpression
            )
            let day = plain(weather.dateLabel)
            return "weather|\(place)|\(["today", "tomorrow"].first { day.hasPrefix($0) } ?? day)"
        case "gallery": return GalleryCardData.parse(card.code)?.title.map { "gallery|\(plain($0))" }
        default: return nil
        }
    }

    static func finish(_ reply: String, cards made: [String], after earlier: [ChatMessage]) -> String {
        let words = reply.replacingOccurrences(of: Self.made, with: "", options: [.regularExpression, .caseInsensitive])
            .replacingOccurrences(of: "\n{3,}", with: "\n\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        var shown = Set(earlier.filter { $0.role == "assistant" }.flatMap { cards(in: $0.content) }.compactMap(subject))
        let new = made.filter { block in
            guard let subject = cards(in: block).first.flatMap(subject) else { return true }
            return shown.insert(subject).inserted
        }
        guard !new.isEmpty else { return words }
        let block = new.joined(separator: "\n\n")
        guard !words.isEmpty else { return block }
        if let gap = words.range(of: "\n\n"), words.distance(from: words.startIndex, to: gap.lowerBound) <= 600,
           !words.hasPrefix("```"), !words.hasPrefix("|")
        {
            return "\(words[..<gap.lowerBound])\n\n\(block)\n\n\(words[gap.upperBound...])"
        }
        return "\(words)\n\n\(block)"
    }

    /// An earlier answer as the model should read it again, so it does not copy the cards.
    static func forModel(_ text: String) -> String {
        guard text.contains("teyrin-") else { return text }
        let stand = [
            "weather": "[Weather forecast card already shown above — do not repeat it unless asked for a different place or day]",
            "gallery": "[Place photos already shown above — do not repeat them]", "generated-image": "[A picture was made here.]",
        ]
        return stand.reduce(text) { text, card in
            text.replacingOccurrences(
                of: "```[ \\t]*teyrin-\(card.key)[ \\t]*\\r?\\n[\\s\\S]*?```", with: card.value, options: [.regularExpression, .caseInsensitive]
            )
        }
    }

    static func withoutCards(_ text: String) -> String {
        guard text.contains("teyrin-") else { return text }
        return text.replacingOccurrences(
            of: #"```[ \t]*teyrin-[a-z-]+[\s\S]*?(?:```|$)"#, with: " ", options: [.regularExpression, .caseInsensitive]
        )
    }

    /// One plain line for the list of chats.
    static func preview(_ text: String) -> String {
        var plain = withoutCards(text)
        for (pattern, words) in [
            (#"```[\w-]*"#, " "), (#"\s*\[\[(?:cite|source):[^\]]*\]\]"#, ""),
            (#"\[([^\]]+)\]\([^)\s]*\)"#, "$1"), (#"(?m)^\s*\|?[\s:|-]*-{2,}[\s:|-]*$"#, " "), (#"(?m)^\s*(?:#{1,6}|>|[-*+])\s+"#, ""),
            (#"\*\*|__|`"#, ""), (#"\s*\|\s*"#, " "), (#"\s+"#, " "),
        ] {
            plain = plain.replacingOccurrences(of: pattern, with: words, options: [.regularExpression, .caseInsensitive])
        }
        return String(plain.trimmingCharacters(in: .whitespaces).prefix(120))
    }
}

extension Today {
    /// The same everyday care the computer and Android ask for.
    static let everydayCare = """
    - Never state a different weekday for today or tomorrow, apply summer-only opening hours in winter, or plan to arrive before a confirmed opening time. Never recommend events, markets or activities whose dates have already passed; when searching what's on, include today's exact date rather than a bare month.
    - For a short follow-up, stay on the same place or subject as earlier in the chat and answer briefly.
    - Choose the simplest format that makes the answer genuinely clearest and most useful on any topic: quick facts stay concise prose, comparisons use tables or charts, processes use steps or diagrams, and sets of recommendations, ideas, recipes, activities, places or options use visual cards with photos and expandable details whenever visuals help. You decide whether visuals are required; do not force media onto plain factual replies.
    - For visual recommendations on any topic (recipes, snacks, meals, activities, crafts, hobbies, gardening, travel ideas, gifts, DIY or learning), use one or two ```teyrin-cards blocks with "kind":"collection", grouped cleanly (for example "Sweet snacks" and "Savoury snacks"). Give each item a title, a crisp one-line subtitle and secondary notes in details. For any recipe or scalable quantities, add a calculator object with base, label, min, max, step and value at the card root, plus amount and unit on each item; Teyrin scales locally. Set imageQuery to a short 2–4 word generic public subject (such as "banana oat muffins", "greek yoghurt berries" or "sweet potato wedges") for Teyrin to look up across any everyday subject; never include personal names, family names, private details or image URLs. Teyrin resolves or omits the photo safely, so the answer stays complete without it. Never handwrite image, schemaVersion or photosResolved fields.
    - Start straight with the answer: no preamble such as "I've looked up", no remarks about using saved memories, no raw HTML tags such as <br>, and no separate 'Sources' list.
    - Never write teyrin-weather or teyrin-gallery blocks yourself, and never check the weather again for a place and day already answered unless asked for an update.
    """
}

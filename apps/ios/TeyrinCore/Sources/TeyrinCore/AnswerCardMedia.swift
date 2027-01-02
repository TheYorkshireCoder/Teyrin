import Foundation

/// Finalizes the product-card format after the model turn. Only native lookups
/// can attach collection images, and the readable reply keeps a separate copy.
enum AnswerCardMedia {
    private static let fence = try! NSRegularExpression(pattern: #"```teyrin-cards[^\n]*\n([\s\S]*?)(?:```|$)"#)
    private static let hosts: Set<String> = ["upload.wikimedia.org", "thumb.wikimedia.org"]
    private static let allowedChars = try! NSRegularExpression(pattern: #"^[\p{L}\p{N}\s&-]+$"#)
    private static let possessive = try! NSRegularExpression(pattern: #"(?:'s|’s|s'|s’)(?:\b|$)"#, options: [.caseInsensitive])
    private static let personalRelation = try! NSRegularExpression(
        pattern: #"\b(?:my|our|your|his|her|their|mine|ours|wife|husband|partner|daughter|son|mum|mom|dad|mother|father|sister|brother|friend|boss|colleague|client|doctor|dentist|solicitor|accountant|neighbour|neighbor|family\s+photo)\b"#,
        options: [.caseInsensitive]
    )
    private static let sensitive = try! NSRegularExpression(
        pattern: #"\b(?:medical|diagnosis|prescription|prescribed|medication|symptom|therapy|therapist|salary|payslip|payroll|tax|hmrc|bank|banking|mortgage|loan|invoice|receipt|passport|password|passcode|pin|secret|token|api\s*key|confidential|private|divorce|legal|lawsuit|court|police|complaint|account\s+number|sort\s+code|iban|cvv|ssn|nhs)\b"#,
        options: [.caseInsensitive]
    )
    private static let ukPostcode = try! NSRegularExpression(pattern: #"\b[a-z]{1,2}\d[a-z\d]?\s*\d[a-z]{2}\b"#, options: [.caseInsensitive])
    private static let address = try! NSRegularExpression(
        pattern: #"\b\d+\s+[\p{L}]+(?:\s+[\p{L}]+){0,2}\s+(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|close|court|ct|crescent|way|place|pl|terrace|gardens|grove|park)\b"#,
        options: [.caseInsensitive]
    )
    private static let longDigits = try! NSRegularExpression(pattern: #"\d{4,}"#)
    private static let commonNonNames: Set<String> = [
        "you", "your", "live", "lives", "living", "work", "works", "working",
        "have", "has", "prefer", "prefers", "like", "likes", "love", "loves",
        "use", "uses", "want", "wants", "need", "needs", "plan", "plans",
        "based", "from", "near", "with", "called", "named", "born", "aged",
        "old", "year", "years", "month", "months", "monday", "tuesday",
        "wednesday", "thursday", "friday", "saturday", "sunday", "january",
        "february", "march", "april", "may", "june", "july", "august",
        "september", "october", "november", "december", "uk", "gb", "us", "usa",
        "england", "scotland", "wales", "ireland", "london", "manchester",
        "newcastle", "hexham", "york", "leeds", "edinburgh", "glasgow",
        "bristol", "oxford", "cambridge", "british", "english", "metric",
        "imperial", "daughter", "daughters", "son", "sons", "wife", "husband",
        "partner", "child", "children", "kids", "toddler", "baby", "dog",
        "cat", "pet", "home", "house", "garden", "room", "build", "project",
        "food", "snack", "snacks", "the", "this", "that", "these", "those",
        "what", "when", "where", "which", "who", "why", "how", "please",
        "always", "never", "keep", "my", "our", "his", "her", "their",
        "here", "there", "they", "we", "she", "he", "it", "for", "about",
        "after", "before", "some", "all", "any", "each", "every", "only",
        "make", "remember", "note", "owner", "user",
    ]

    private static func matches(_ regex: NSRegularExpression, in text: String) -> Bool {
        regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    static func extractPersonalBlockedTokens(memoryTexts: [String], projectNames: [String] = []) -> Set<String> {
        var blocked = Set<String>()
        func addToken(_ raw: String) {
            let trimmed = raw.trimmingCharacters(in: CharacterSet.letters.inverted).lowercased()
            if trimmed.count >= 2 && !commonNonNames.contains(trimmed) {
                blocked.insert(trimmed)
            }
        }
        let namedPatterns = [
            try! NSRegularExpression(pattern: #"\b(?:called|named)\s+([A-Z][\p{L}-]{1,30}(?:\s+(?:and|&)\s+[A-Z][\p{L}-]{1,30})*)"#),
            try! NSRegularExpression(pattern: #"\b(?:wife|husband|partner|daughter|daughters|son|sons|child|children|mum|mom|dad|sister|brother|dog|cat)\s+(?:is|are)\s+([A-Z][\p{L}-]{1,30}(?:\s+(?:and|&)\s+[A-Z][\p{L}-]{1,30})*)"#),
        ]
        let capitalizedWord = try! NSRegularExpression(pattern: #"^[A-Z][\p{L}-]{1,30}$"#)
        for memory in memoryTexts {
            for pattern in namedPatterns {
                for match in pattern.matches(in: memory, range: NSRange(memory.startIndex..., in: memory)) {
                    guard let range = Range(match.range(at: 1), in: memory) else { continue }
                    let segment = String(memory[range])
                    for tok in segment.split(whereSeparator: { $0.isWhitespace || $0 == "&" }) {
                        let word = String(tok)
                        if word.lowercased() == "and" { continue }
                        if word.first?.isUppercase == true { addToken(word) }
                    }
                }
            }
            for sentence in memory.components(separatedBy: CharacterSet(charactersIn: ".!?\n")) {
                let words = sentence.trimmingCharacters(in: .whitespacesAndNewlines).split(whereSeparator: \.isWhitespace)
                for tok in words {
                    let word = String(tok)
                    if matches(capitalizedWord, in: word) { addToken(word) }
                }
            }
        }
        for project in projectNames {
            let trimmed = project.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if trimmed.count >= 3 { blocked.insert(trimmed) }
            let words = trimmed.split(whereSeparator: \.isWhitespace)
            for word in words {
                let str = String(word)
                if str.count >= 3 { addToken(str) }
            }
        }
        return blocked
    }

    static func isSafeQuery(_ raw: String, blockedPersonalTokens: Set<String> = []) -> Bool {
        let trimmed = raw.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 2 && trimmed.count <= 60 else { return false }
        guard !matches(possessive, in: trimmed) else { return false }
        guard matches(allowedChars, in: trimmed) else { return false }
        let tokens = trimmed.lowercased().split(whereSeparator: \.isWhitespace).map(String.init)
        guard !tokens.isEmpty && tokens.count <= 6 else { return false }
        guard !matches(personalRelation, in: trimmed) else { return false }
        guard !matches(sensitive, in: trimmed) else { return false }
        guard !matches(ukPostcode, in: trimmed) else { return false }
        guard !matches(address, in: trimmed) else { return false }
        guard !matches(longDigits, in: trimmed) else { return false }
        if !blockedPersonalTokens.isEmpty {
            let lowered = trimmed.lowercased()
            let padded = " \(lowered) "
            if blockedPersonalTokens.contains(lowered) { return false }
            if tokens.contains(where: { blockedPersonalTokens.contains($0) }) { return false }
            if blockedPersonalTokens.contains(where: { $0.contains(" ") && padded.contains(" \($0) ") }) { return false }
        }
        return true
    }

    private static func query(_ item: [String: Any], blockedPersonalTokens: Set<String> = []) -> String? {
        guard let value = item["imageQuery"] as? String else { return nil }
        let collapsed = value.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard isSafeQuery(collapsed, blockedPersonalTokens: blockedPersonalTokens) else { return nil }
        return collapsed.lowercased()
    }

    private static func blocks(_ text: String) -> [(Range<String.Index>, [String: Any]?)] {
        fence.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap { match in
            guard let whole = Range(match.range, in: text),
                  let body = Range(match.range(at: 1), in: text) else { return nil }
            let parsed = try? JSONSerialization.jsonObject(with: Data(text[body].utf8))
            return (whole, parsed as? [String: Any])
        }
    }

    static func requests(in text: String, blockedPersonalTokens: Set<String> = []) -> [String] {
        var seen = Set<String>()
        return blocks(text).flatMap { _, card -> [String] in
            guard card?["kind"] as? String == "collection", let items = card?["items"] as? [Any] else { return [] }
            return items.compactMap { ($0 as? [String: Any]).flatMap { query($0, blockedPersonalTokens: blockedPersonalTokens) } }
                .filter { seen.insert($0).inserted }
        }.prefix(6).map { $0 }
    }

    private static let trackingParam = try! NSRegularExpression(
        pattern: #"^(?:utm_|gclid|fbclid|msclkid|ref$|srsltid)"#,
        options: [.caseInsensitive]
    )

    private static func samePageKey(_ raw: String) -> String? {
        guard MobileCloudResearch.isSafePublicHttpsUrl(raw),
              var comps = URLComponents(string: raw.trimmingCharacters(in: .whitespacesAndNewlines)),
              let host = comps.host?.lowercased()
        else { return nil }
        let strippedHost = host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        var path = comps.path
        while path.hasSuffix("/") { path.removeLast() }
        let keptItems = (comps.queryItems ?? [])
            .filter { !matches(trackingParam, in: $0.name) }
            .sorted { ($0.name, $0.value ?? "") < ($1.name, $1.value ?? "") }
        comps.queryItems = keptItems.isEmpty ? nil : keptItems
        let query = comps.percentEncodedQuery.map { "?\($0)" } ?? ""
        return "\(strippedHost)\(path)\(query)"
    }

    private static func usedPageFor(_ url: String, known: [String: String]) -> String? {
        guard let key = samePageKey(url) else { return nil }
        if let exact = known[key] { return exact }
        let parts = key.split(separator: "?", maxSplits: 1).map(String.init)
        let path = parts.first ?? ""
        let query = parts.count > 1 ? parts[1] : nil
        guard path.contains("/") else { return nil }
        if query != nil { return known[path] }
        let variants = known.keys.filter { $0.hasPrefix("\(path)?") }
        return variants.count == 1 ? known[variants[0]] : nil
    }

    static func rebuild(
        _ text: String,
        photos: [String: CloudSearchImageItem] = [:],
        readPages: [String] = [],
        blockedPersonalTokens: Set<String> = []
    ) -> String {
        var knownPages: [String: String] = [:]
        for page in readPages {
            let trimmed = page.trimmingCharacters(in: .whitespacesAndNewlines)
            if let key = samePageKey(trimmed), knownPages[key] == nil {
                knownPages[key] = trimmed
            }
        }
        var output = ""
        var cursor = text.startIndex
        var placed = Set<String>()
        for (range, original) in blocks(text) {
            output += text[cursor..<range.lowerBound]
            cursor = range.upperBound
            guard var card = original, let items = card["items"] as? [Any] else { continue }
            let isCollection = card["kind"] as? String == "collection"
            card.removeValue(forKey: "schemaVersion")
            card.removeValue(forKey: "photosResolved")
            var hasVerifiedLink = false
            card["items"] = items.compactMap { entry -> [String: Any]? in
                guard var item = entry as? [String: Any] else { return nil }
                let subject = query(item, blockedPersonalTokens: blockedPersonalTokens)
                let requestedUrl = (item["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                item.removeValue(forKey: "image")
                item.removeValue(forKey: "imageQuery")
                item.removeValue(forKey: "url")
                if let requestedUrl, !knownPages.isEmpty,
                   let matched = usedPageFor(requestedUrl, known: knownPages) {
                    item["url"] = matched
                    hasVerifiedLink = true
                }
                if isCollection, let subject, let photo = photos[subject],
                   let url = URL(string: photo.url), url.scheme == "https",
                   let host = url.host?.lowercased(), hosts.contains(host),
                   url.user == nil, url.password == nil, url.query == nil,
                   placed.insert(subject).inserted {
                    var image = ["url": photo.url, "alt": photo.alt, "query": subject]
                    image["attribution"] = photo.attribution
                    image["sourceTitle"] = photo.sourceTitle
                    image["sourceUrl"] = photo.sourceUrl
                    item["image"] = image
                }
                return item
            }
            if isCollection && !photos.isEmpty { card["photosResolved"] = true }
            if hasVerifiedLink { card["schemaVersion"] = 1 }
            if let data = try? JSONSerialization.data(withJSONObject: card, options: [.sortedKeys, .withoutEscapingSlashes]),
               let body = String(data: data, encoding: .utf8) {
                output += "```teyrin-cards\n\(body)\n```"
            }
        }
        return output + text[cursor...]
    }

    /// Converts `teyrin-cards` blocks to readable plain Markdown matching Desktop's
    /// `answerCardsAsTextV1`, so synced replies preserve `richContent` on Desktop
    /// and degrade cleanly on older apps.
    static func asReadableText(_ text: String) -> String {
        guard text.contains("```teyrin-cards") else { return text }
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "en_GB")
        formatter.maximumFractionDigits = 2
        func words(_ value: Any?, limit: Int) -> String? {
            guard let s = value as? String else { return nil }
            let clean = s.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return clean.isEmpty ? nil : String(clean.prefix(limit))
        }
        func wordList(_ value: Any?, maxItems: Int, limit: Int) -> [String] {
            guard let arr = value as? [Any] else { return [] }
            return Array(arr.compactMap { words($0, limit: limit) }.prefix(maxItems))
        }
        var output = ""
        var cursor = text.startIndex
        for (range, original) in blocks(text) {
            output += text[cursor..<range.lowerBound]
            cursor = range.upperBound
            guard let card = original, let rawItems = card["items"] as? [Any] else { continue }
            let checked = (card["schemaVersion"] as? NSNumber)?.intValue == 1
            let itemTexts: [String] = rawItems.prefix(6).compactMap { entry in
                guard let item = entry as? [String: Any],
                      let title = words(item["title"] ?? item["name"], limit: 90) else { return nil }
                let link = words(item["url"], limit: 2_048).flatMap {
                    checked && MobileCloudResearch.isSafePublicHttpsUrl($0) ? $0 : nil
                }
                let name = link.map { "[\(title)](\($0))" } ?? title
                let amountNum: Double? = {
                    guard let num = item["amount"] as? NSNumber, !(item["amount"] is Bool) else { return nil }
                    let d = num.doubleValue
                    return d.isFinite && abs(d) <= 1_000_000_000 ? d : nil
                }()
                let unit = words(item["unit"], limit: 16)
                let amount = amountNum.map {
                    (formatter.string(from: NSNumber(value: $0)) ?? String($0)) + (unit.map { " \($0)" } ?? "")
                }
                let price = [amount, words(item["price"], limit: 40), words(item["priceNote"], limit: 120)]
                    .compactMap { $0 }.joined(separator: " · ")
                let badge = words(item["badge"], limit: 48)
                let subtitle = words(item["subtitle"], limit: 140)
                let chips = wordList(item["chips"], maxItems: 6, limit: 36)
                let points = wordList(item["points"], maxItems: 5, limit: 180)
                let details = wordList(item["details"], maxItems: 6, limit: 240)
                var lines = ["**\(name)**\(price.isEmpty ? "" : " – \(price)")\(badge.map { " (\($0))" } ?? "")"]
                if let subtitle {
                    lines.append("")
                    lines.append(subtitle)
                }
                if !chips.isEmpty {
                    lines.append("")
                    lines.append(chips.joined(separator: " · "))
                }
                if !points.isEmpty {
                    lines.append("")
                    lines.append(contentsOf: points.map { "- \($0)" })
                }
                if !details.isEmpty {
                    lines.append("")
                    lines.append(contentsOf: details.map { "- \($0)" })
                }
                return lines.joined(separator: "\n")
            }
            guard !itemTexts.isEmpty else { continue }
            let title = words(card["title"], limit: 90)
            let link = itemTexts.count > 1 ? words(card["link"], limit: 60) : nil
            let linkNote = link != nil ? words(card["linkNote"], limit: 90) : nil
            let join = link.map { "\n\n⇅ \([$0, linkNote].compactMap { $0 }.joined(separator: " · "))\n\n" } ?? "\n\n"
            var blockLines: [String] = []
            if let title { blockLines.append("**\(title)**") }
            blockLines.append(itemTexts.joined(separator: join))
            output += blockLines.joined(separator: "\n\n")
        }
        output += text[cursor...]
        return output.replacingOccurrences(of: #"\n{3,}"#, with: "\n\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

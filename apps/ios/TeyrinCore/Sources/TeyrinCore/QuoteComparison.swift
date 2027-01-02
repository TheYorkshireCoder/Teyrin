import Foundation

/// Works out quotes with VAT and delivery exactly, in pence, so a small model never gets the sums wrong.
/// The same rules as the computer and Android. Anything unusual is left to the model.
struct QuoteComparison: Equatable {
    struct Quote: Equatable {
        let label: String
        let vatRate: Double?
        let includesVat: Bool
        let delivery: Int
        let total: Int
        let isIncomplete: Bool
    }

    struct DeliveryVat: Equatable {
        let label: String
        let rate: Double
        let total: Int
        let winner: String
        let saving: Int
    }

    let symbol: String
    let ranked: [Quote]
    let incomplete: [Quote]
    let deliveryVat: DeliveryVat?

    var saving: Int? { ranked.count > 1 ? ranked[1].total - ranked[0].total : nil }

    // MARK: Reading the question

    private static let currency = #"(?:£|GBP\s*|\$|USD\s*|€|EUR\s*)"#
    private static let amount = #"(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)"#

    private static let isComparison = #"\b(?:quotes?|rank|cheapest|lowest|compare|total|saving|difference|all[\s-]?in|vat|delivery|shipping)\b"#
    private static let isTooUnusual = [
        #"\b\d+(?:\.\d+)?\s*[km]\b|\b(?:million|thousand|billion)\b"#,
        #"\b(?:per|a\s+(?:month|week|year|day)|/\s*(?:mo|month|wk|week|yr|year)|monthly|weekly|annually|for\s+\d+\s+(?:months?|weeks?|years?))\b"#,
        #"\b(?:less|minus|off|discount|trade[\s-]?in|cashback|rebate)\b"#,
    ]
    private static let clause = #"(?:^|[.;\n]\s*|\b(?:quotes?|options?|suppliers?)\s*[:.-]?\s*)(?:(?:quote|option|supplier)\s+)?"#
        + #"([A-Z]|\d{1,2})\s+(?:is|costs?|=|:)\s*("# + currency + ")" + amount + #"([^.;\n]*)"#
    private static let anotherQuote = #"\b(?:quote|option|supplier)\s+[A-Z0-9]\b|\b[A-Z]\s+(?:is|costs?|=|:)\s*(?:£|\$|€|GBP|USD|EUR)\s*\d"#
    private static let plusVat = #"\b(?:plus|\+|excl(?:uding)?\.?|ex\.?)\s*(\d{1,2}(?:\.\d{1,2})?)\s*%\s*(?:vat|tax)\b"#
    private static let withoutVat = #"\b(?:ex(?:cl(?:uding)?)?\.?\s*(?:vat|tax)|\+\s*(?:vat|tax))\b"#
    private static let withVat = #"\b(?:inc(?:l(?:uding)?)?\.?|including)\s*(?:vat|tax)\b"#
    private static let allIn = #"\b(?:all[\s-]?in|total|flat|fixed)\b"#
    private static let plusDelivery = #"\b(?:plus|\+)\s*("# + currency + ")?" + amount + #"\s*(?:delivery|shipping|postage|carriage|fee)\b"#
    private static let unknownAmount = #"\b(?:(?:plus|\+)\s*)?(?:delivery|shipping|postage|vat|tax|fees?|total)\s*(?:is\s*)?"#
        + #"(?:tbc|tbd|unknown|extra|to\s+be\s+confirmed|\?)\b|\b(?:plus|\+)\s*(?:delivery|shipping|postage|vat|tax)\b(?!\s*(?:£|\$|€|GBP|USD|EUR|\d))"#
    private static let unknown = #"\b(?:tbc|tbd|unknown)\b"#

    /// Each match, as its whole text then its groups. A group that took no part is nil.
    private static func matches(_ pattern: String, in text: String) -> [[String?]] {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive) else { return [] }
        return regex.matches(in: text, range: NSRange(text.startIndex..., in: text)).map { match in
            (0..<match.numberOfRanges).map { Range(match.range(at: $0), in: text).map { String(text[$0]) } }
        }
    }

    private static func has(_ pattern: String, _ text: String) -> Bool { !matches(pattern, in: text).isEmpty }

    private static func symbol(_ token: String) -> String {
        let token = token.trimmingCharacters(in: .whitespaces).uppercased()
        return token.hasPrefix("£") || token.hasPrefix("GBP") ? "£" : token.hasPrefix("€") || token.hasPrefix("EUR") ? "€" : "$"
    }

    private static func pence(_ number: String) -> Int {
        Int(((Double(number.replacingOccurrences(of: ",", with: "")) ?? 0) * 100).rounded())
    }

    init?(_ question: String, onConflictingLabel: ((String) -> Void)? = nil) {
        let text = question.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (15...4_000).contains(text.count), Self.has(Self.isComparison, text), !Self.isTooUnusual.contains(where: { Self.has($0, text) })
        else { return nil }

        var symbol: String?
        var rate: Double?
        var quotes: [Quote] = []
        for match in Self.matches(Self.clause, in: text) {
            guard let label = match[1]?.uppercased(), let token = match[2], let number = match[3] else { continue }
            let tail = (match[4] ?? "").trimmingCharacters(in: .whitespaces)
            guard !Self.has(Self.anotherQuote, tail), symbol == nil || symbol == Self.symbol(token) else { return nil }
            symbol = Self.symbol(token)

            let vat = Self.matches(Self.plusVat, in: tail).first
            let delivery = Self.matches(Self.plusDelivery, in: tail).first
            if let other = delivery?[1], Self.symbol(other) != symbol { return nil }

            // Every word has to be understood, or the sum could be wrong.
            var rest = tail
            for used in [delivery?[0], vat?[0]].compactMap(\.self) { rest = rest.replacingOccurrences(of: used, with: " ") }
            guard !Self.has(Self.withoutVat, rest) else { return nil }
            let includesVat = Self.has(Self.withVat, tail), isAllIn = Self.has(Self.allIn, tail)
            var isIncomplete = false
            if let missing = Self.matches(Self.unknownAmount, in: rest).first?[0] {
                isIncomplete = true
                rest = rest.replacingOccurrences(of: missing, with: " ")
            } else if !isAllIn, vat == nil, !includesVat, Self.has(Self.unknown, rest) {
                isIncomplete = true
                rest = rest.replacingOccurrences(of: Self.unknown, with: " ", options: [.regularExpression, .caseInsensitive])
            }
            for understood in [Self.withVat, Self.allIn, #"\b(?:and|with)\b"#] {
                rest = rest.replacingOccurrences(of: understood, with: " ", options: [.regularExpression, .caseInsensitive])
            }
            guard !Self.has("[a-z0-9]", rest) else { return nil }

            let base = Self.pence(number), vatRate = vat?[1].flatMap(Double.init)
            rate = vatRate ?? rate
            let deliveryPence = delivery?[2].map(Self.pence) ?? 0
            let quote = Quote(
                label: label, vatRate: vatRate, includesVat: includesVat || isAllIn, delivery: deliveryPence,
                total: base + Self.share(vatRate ?? 0, of: base) + deliveryPence, isIncomplete: isIncomplete
            )
            if let previous = quotes.first(where: { $0.label == label }) {
                guard previous == quote else {
                    onConflictingLabel?(label)
                    return nil
                }
            } else {
                quotes.append(quote)
            }
        }
        guard quotes.count >= 2, let symbol else { return nil }
        self.symbol = symbol
        incomplete = quotes.filter(\.isIncomplete)
        let ranked = quotes.filter { !$0.isIncomplete }.sorted { ($0.total, $0.label) < ($1.total, $1.label) }
        self.ranked = ranked
        deliveryVat = rate.flatMap { rate in
            guard ranked.count > 1, let quote = ranked.first(where: { $0.includesVat && $0.delivery > 0 && $0.vatRate == nil }) else { return nil }
            let total = quote.total + Self.share(rate, of: quote.delivery)
            let again = ranked.map { (total: $0.label == quote.label ? total : $0.total, label: $0.label) }.sorted { $0 < $1 }
            return DeliveryVat(label: quote.label, rate: rate, total: total, winner: again[0].label, saving: again[1].total - again[0].total)
        }
    }

    private static func share(_ rate: Double, of pence: Int) -> Int { Int((Double(pence) * rate / 100).rounded()) }

    // MARK: Telling the model

    func money(_ pence: Int) -> String {
        let whole = (pence / 100).formatted(.number.locale(Locale(identifier: "en_GB")))
        return pence % 100 == 0 ? "\(symbol)\(whole)" : "\(symbol)\(whole).\(String(format: "%02d", pence % 100))"
    }

    var guidance: String {
        var lines = ["<verified_calculations>", "Arithmetic check for these exact stated figures (double-check if any condition or assumption differs):"]
        if let saving {
            lines.append("Winner: \(ranked[0].label) at \(money(ranked[0].total)), saving \(money(saving)) over \(ranked[1].label) (\(money(ranked[1].total))).")
        }
        lines.append("Ranked table (lowest to highest):")
        for (index, quote) in ranked.enumerated() {
            lines.append("\(index + 1). \(quote.label): \(money(quote.total)) (\(index == 0 ? "Best" : "+\(money(quote.total - ranked[0].total))"))")
        }
        if !incomplete.isEmpty {
            let list = incomplete.map { "\($0.label) (unspecified VAT or delivery charge)" }.joined(separator: ", ")
            lines.append("Incomplete / unranked (flag before ranking): \(list)")
        }
        if let vat = deliveryVat {
            let rate = vat.rate.formatted(.number.locale(Locale(identifier: "en_GB")))
            lines.append(
                "Assumption caveat: If \(rate)% VAT also applies on top of delivery for \(vat.label), \(vat.label) becomes "
                    + "\(money(vat.total)) and \(vat.winner) wins by \(money(vat.saving))."
            )
        }
        lines.append(
            "Present a compact 3-column table (`Quote | Total | Extra`) ordered strictly as listed above (do NOT add a Rank column). "
                + "Put the winner and exact saving in the very first sentence."
        )
        return (lines + ["</verified_calculations>"]).joined(separator: "\n")
    }

    static func guidance(for prompt: String) -> String? {
        var conflictingLabel: String?
        if let parsed = QuoteComparison(prompt, onConflictingLabel: { conflictingLabel = $0 }) {
            return parsed.guidance
        }
        return conflictingLabel.map {
            "Quote \($0) is repeated with different prices or terms. Ask the owner to distinguish them before ranking."
        }
    }
}

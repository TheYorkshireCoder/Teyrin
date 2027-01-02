import Foundation

// Charts, product cards and place lists from the computer's answers. The rules
// match ChartCard.tsx, AnswerCards.tsx and MapCard.tsx in the desktop app, and
// DrawnAnswerCards.kt on Android.

public struct ChartCardData: Equatable, Sendable {
    public struct Series: Equatable, Sendable {
        public let name: String
        /// One for each label; nil where there is nothing to show.
        public let values: [Double?]
    }

    public let title: String?
    public let unit: String?
    public let note: String?
    public let isLine: Bool
    public let labels: [String]
    public let series: [Series]

    public static func parse(_ raw: String) -> ChartCardData? {
        guard let card = JSONValue(card: raw), let labels = card["labels"]?.array?.prefix(60).map({ $0.words(60) ?? "" }),
              labels.count >= 2
        else { return nil }
        let series = (card["series"]?.array ?? []).prefix(6).enumerated().compactMap { index, entry -> Series? in
            guard let source = entry["values"]?.array else { return nil }
            let values = labels.indices.map { source.indices.contains($0) ? source[$0].finiteNumber : nil }
            guard values.contains(where: { $0 != nil }) else { return nil }
            return Series(name: entry["name"]?.words(60) ?? "Series \(index + 1)", values: values)
        }
        guard !series.isEmpty else { return nil }
        return ChartCardData(
            title: card["title"]?.words(120), unit: card["unit"]?.words(16), note: card["note"]?.words(240),
            isLine: card["type"]?.string == "line", labels: labels, series: series
        )
    }

    /// The unit and note beneath the chart. Short units are on the numbers already.
    public var footer: String? {
        let spelt = unit.flatMap { $0.count > 1 && $0 != "°C" && $0 != "°F" ? "In \($0)" : nil }
        let parts = [spelt, note].compactMap(\.self)
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    public func text(_ value: Double, compact: Bool = false) -> String {
        let size = abs(value)
        let money = unit.map { ["£", "$", "€", "¥"].contains($0) } ?? false
        let shorten = compact && size >= 10_000
        let (shown, suffix): (Double, String) = switch size {
        case 1_000_000_000... where shorten: (size / 1_000_000_000, "B")
        case 1_000_000... where shorten: (size / 1_000_000, "M")
        case 1_000... where shorten: (size / 1_000, "K")
        default: (size, "")
        }
        let most = shorten ? 1 : size >= 1_000 ? 0 : 2
        let least = money && !shorten && size < 1_000 && value != value.rounded(.down) ? 2 : 0
        let number = shown.formatted(
            .number.precision(.fractionLength(least...most)).locale(Locale(identifier: "en_GB"))
        ) + suffix
        let sign = value < 0 ? "−" : ""
        guard let unit else { return sign + number }
        if money { return sign + unit + number }
        if ["%", "°C", "°F"].contains(unit) { return sign + number + unit }
        return compact ? sign + number : "\(sign)\(number) \(unit)"
    }

    /// Which labels fit under the chart without touching: always the first one.
    public static func labelStep(count: Int, widestLabel: Double, width: Double) -> Int {
        guard count > 1, width > 0 else { return 1 }
        let fit = max(1, Int(width / (widestLabel + 16)))
        return max(1, Int((Double(count) / Double(fit)).rounded(.up)))
    }
}

public struct AnswerCardImageData: Equatable, Sendable {
    public let url: URL
    public let alt: String
    public let attribution: String?
    public let sourceTitle: String?
    public let sourceURL: URL?
    public let query: String?
}

public struct AnswerCardCalculatorData: Equatable, Sendable {
    public let base: Int
    public let label: String
    public let max: Int
    public let min: Int
    public let step: Int
    public let value: Int

    public func scaled(_ amount: Double, servings: Int) -> Double {
        let selected = Swift.min(max, Swift.max(min, servings))
        return (amount * Double(selected) * 100 / Double(base)).rounded() / 100
    }

    public func formatted(_ value: Double) -> String {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "en_GB")
        formatter.maximumFractionDigits = 2
        return formatter.string(from: NSNumber(value: value)) ?? String(value)
    }

    fileprivate static func parse(_ value: JSONValue?) -> AnswerCardCalculatorData? {
        func integer(_ key: String) -> Int? {
            guard let number = value?[key]?.finiteNumber,
                  number.rounded() == number, abs(number) <= 1_000
            else { return nil }
            return Int(number)
        }
        guard let base = integer("base"), let min = integer("min"), let max = integer("max"),
              let step = integer("step"), let requested = integer("value"),
              base > 0, min >= 1, max > min, step > 0, step <= 100
        else { return nil }
        return AnswerCardCalculatorData(
            base: base, label: value?["label"]?.words(40) ?? "Servings",
            max: max, min: min, step: step, value: Swift.min(max, Swift.max(min, requested))
        )
    }
}

public struct ProductCardsData: Equatable, Sendable {
    public struct Item: Equatable, Sendable {
        public let title: String
        public let badge: String?
        public let tone: String?
        public let subtitle: String?
        public let price: String?
        public let priceNote: String?
        public let points: [String]
        public let chips: [String]
        public let url: URL?
        public let details: [String]
        public let image: AnswerCardImageData?
        public let amount: Double?
        public let unit: String?

        /// The shop's address, as the button names it.
        public var shop: String? {
            url?.host.map { $0.hasPrefix("www.") ? String($0.dropFirst(4)) : $0 }
        }
    }

    public let title: String?
    /// What joins the parts of one set-up.
    public let link: String?
    public let linkNote: String?
    public let items: [Item]
    public let kind: String?
    public let calculator: AnswerCardCalculatorData?

    private static func image(_ value: JSONValue?) -> AnswerCardImageData? {
        guard let raw = value?["url"]?.words(2_048),
              MobileCloudResearch.isSafePublicHttpsUrl(raw),
              let url = URL(string: raw),
              url.user == nil, url.password == nil, url.query == nil,
              ["upload.wikimedia.org", "thumb.wikimedia.org"].contains(url.host?.lowercased() ?? "")
        else { return nil }
        let source = value?["sourceUrl"]?.words(2_048).flatMap {
            MobileCloudResearch.isSafePublicHttpsUrl($0) ? URL(string: $0) : nil
        }
        return AnswerCardImageData(
            url: url, alt: value?["alt"]?.words(160) ?? "Photo",
            attribution: value?["attribution"]?.words(120),
            sourceTitle: value?["sourceTitle"]?.words(120), sourceURL: source,
            query: value?["query"]?.words(80)
        )
    }

    public static func parse(_ raw: String, trustedMedia: Bool = false) -> ProductCardsData? {
        guard let card = JSONValue(card: raw) else { return nil }
        // Only Teyrin's own check adds the version or phone photo marker.
        let checked = trustedMedia && card["schemaVersion"]?.finiteNumber == 1
        let photosResolved = trustedMedia && card["photosResolved"]?.bool == true
        let items = (card["items"]?.array ?? []).compactMap { entry -> Item? in
            guard let title = entry["title"]?.words(120) else { return nil }
            let link = entry["url"]?.words(2_048).flatMap {
                checked && MobileCloudResearch.isSafePublicHttpsUrl($0) ? URL(string: $0) : nil
            }
            let amount = entry["amount"]?.finiteNumber.flatMap { abs($0) <= 1_000_000_000 ? $0 : nil }
            return Item(
                title: title, badge: entry["badge"]?.words(60), tone: entry["tone"]?.words(10),
                subtitle: entry["subtitle"]?.words(140), price: entry["price"]?.words(60),
                priceNote: entry["priceNote"]?.words(120),
                points: Array((entry["points"]?.array ?? []).compactMap { $0.words(160) }.prefix(5)),
                chips: Array((entry["chips"]?.array ?? []).compactMap { $0.words(40) }.prefix(5)), url: link,
                details: Array((entry["details"]?.array ?? []).compactMap { $0.words(240) }.prefix(6)),
                image: checked || photosResolved ? image(entry["image"]) : nil,
                amount: amount, unit: entry["unit"]?.words(16)
            )
        }.prefix(6)
        guard !items.isEmpty else { return nil }
        let kind = card["kind"]?.words(20).flatMap { ["collection", "picks"].contains($0) ? $0 : nil }
        return ProductCardsData(
            title: card["title"]?.words(120), link: card["link"]?.words(60), linkNote: card["linkNote"]?.words(100),
            items: Array(items), kind: kind,
            calculator: kind == "collection" ? AnswerCardCalculatorData.parse(card["calculator"]) : nil
        )
    }
}

public struct PlacesCardData: Equatable, Sendable {
    public struct Place: Equatable, Sendable {
        public let name: String
        public let description: String?
        public let latitude: Double
        public let longitude: Double

        /// Opens Maps with the place already named.
        public var mapsURL: URL? {
            var link = URLComponents(string: "https://maps.apple.com/")
            let spot = String(format: "%.6f,%.6f", locale: Locale(identifier: "en_US_POSIX"), latitude, longitude)
            link?.queryItems = [URLQueryItem(name: "ll", value: spot), URLQueryItem(name: "q", value: name)]
            return link?.url
        }
    }

    public let title: String?
    public let places: [Place]

    public static func parse(_ raw: String) -> PlacesCardData? {
        guard let card = JSONValue(card: raw) else { return nil }
        let places = (card["places"]?.array ?? []).compactMap { entry -> Place? in
            guard let name = entry["name"]?.words(120),
                  let latitude = entry["lat"]?.finiteNumber, (-90...90).contains(latitude),
                  let longitude = entry["lon"]?.finiteNumber, (-180...180).contains(longitude)
            else { return nil }
            return Place(name: name, description: entry["description"]?.words(240), latitude: latitude, longitude: longitude)
        }.prefix(12)
        return places.isEmpty ? nil : PlacesCardData(title: card["title"]?.words(120), places: Array(places))
    }
}

private extension JSONValue {
    init?(card raw: String) {
        guard let value = try? JSONDecoder().decode(JSONValue.self, from: Data(raw.utf8)) else { return nil }
        self = value
    }

    func words(_ limit: Int) -> String? {
        let source: String? = if case .number = self { displayString } else { string }
        guard let source else { return nil }
        let text = source.split(whereSeparator: \.isWhitespace).joined(separator: " ").prefix(limit)
        return text.isEmpty ? nil : String(text)
    }

    var finiteNumber: Double? { double.flatMap { $0.isFinite ? $0 : nil } }
}

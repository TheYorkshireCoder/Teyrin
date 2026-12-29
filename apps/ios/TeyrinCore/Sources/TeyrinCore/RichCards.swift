import Foundation

public struct WeatherHourlySlot: Equatable, Sendable, Codable {
    public let time: String
    public let tempC: Int
    public let rainPct: Int
    public let icon: String
    public let windKmh: Int?

    public init(time: String, tempC: Int, rainPct: Int, icon: String, windKmh: Int? = nil) {
        self.time = time
        self.tempC = tempC
        self.rainPct = rainPct
        self.icon = icon
        self.windKmh = windKmh
    }
}

public struct WeatherCardData: Equatable, Sendable {
    public let location: String
    public let dateLabel: String
    public let tempRangeC: String
    public let summary: String
    public let windSummary: String?
    public let bestWindow: String?
    public let hourly: [WeatherHourlySlot]

    private static let wetIconKinds: Set<String> = ["rain", "drizzle", "showers", "storm"]

    /// Normalises an hourly weather icon against its precipitation probability.
    /// Whenever `rainPct < 20`, never emit or render a rain/drizzle/storm icon —
    /// use `"partly_cloudy"` (at 0%) or `"cloud"` (1–19%) instead.
    public static func normalizedIcon(_ rawIcon: String, rainPct: Int) -> String {
        let cleaned = rawIcon.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let icon = cleaned.isEmpty ? "partly_cloudy" : cleaned
        if rainPct < 20 && wetIconKinds.contains(icon) {
            return rainPct == 0 ? "partly_cloudy" : "cloud"
        }
        return icon
    }

    /// Normalises a weather card summary heading against hourly precipitation probabilities.
    /// Whenever max hourly rain probability is `< 20%`, never allow a contradictory
    /// `"Rain · up to 11% rain chance"` or `"Showers"` heading — lead with `"Mostly dry"`.
    public static func normalizedSummary(_ rawSummary: String, hourly: [WeatherHourlySlot]) -> String {
        let trimmed = rawSummary.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !hourly.isEmpty else { return trimmed }
        let maxRain = hourly.map(\.rainPct).max() ?? 0
        guard maxRain < 20 else { return trimmed }

        let lower = trimmed.lowercased()
        let alreadyLeadsDry = lower.hasPrefix("mostly dry") || lower.hasPrefix("mainly dry")
        let mentionsPrecipitation = lower.range(
            of: #"\b(?:rain|drizzle|showers?|thunderstorms?|storms?|wet)\b"#,
            options: [.regularExpression]
        ) != nil
        guard !alreadyLeadsDry && mentionsPrecipitation else { return trimmed }

        if maxRain > 0 {
            return "Mostly dry · up to \(maxRain)% rain chance"
        }
        if hourly.allSatisfy({ $0.icon == "sun" }) {
            return "Mostly dry · sunny"
        }
        if hourly.allSatisfy({ $0.icon == "sun" || $0.icon == "partly_cloudy" }) {
            return "Mostly dry · partly cloudy"
        }
        return "Mostly dry · cloudy"
    }

    /// Representative header icon guaranteed never to contradict `< 20%` rain chances.
    public var headerIcon: String {
        let maxRain = hourly.map(\.rainPct).max() ?? 0
        let raw = hourly.first?.icon ?? "partly_cloudy"
        return Self.normalizedIcon(raw, rainPct: maxRain)
    }

    public static func parse(_ raw: String) -> WeatherCardData? {
        guard let data = raw.trimmingCharacters(in: .whitespacesAndNewlines).data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let location = (obj["location"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !location.isEmpty,
              let dateLabel = (obj["dateLabel"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !dateLabel.isEmpty,
              let tempRangeC = (obj["tempRangeC"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !tempRangeC.isEmpty,
              let rawSummary = (obj["summary"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !rawSummary.isEmpty,
              let rawHourly = obj["hourly"] as? [[String: Any]]
        else { return nil }

        let slots: [WeatherHourlySlot] = rawHourly.prefix(8).compactMap { entry in
            guard let time = (entry["time"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !time.isEmpty,
                  let tempNum = entry["tempC"] as? NSNumber,
                  let rainNum = entry["rainPct"] as? NSNumber
            else { return nil }
            let rainPct = max(0, min(100, Int(round(rainNum.doubleValue))))
            let rawIcon = ((entry["icon"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "partly_cloudy"
            let icon = Self.normalizedIcon(rawIcon, rainPct: rainPct)
            let windKmh = (entry["windKmh"] as? NSNumber).map { Int(round($0.doubleValue)) }
            return WeatherHourlySlot(
                time: time,
                tempC: Int(round(tempNum.doubleValue)),
                rainPct: rainPct,
                icon: icon,
                windKmh: windKmh
            )
        }
        guard !slots.isEmpty else { return nil }
        let summary = Self.normalizedSummary(rawSummary, hourly: slots)
        let windSummary = (obj["windSummary"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let bestWindow = (obj["bestWindow"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return WeatherCardData(
            location: location,
            dateLabel: dateLabel,
            tempRangeC: tempRangeC,
            summary: summary,
            windSummary: windSummary?.isEmpty == true ? nil : windSummary,
            bestWindow: bestWindow?.isEmpty == true ? nil : bestWindow,
            hourly: slots
        )
    }

    public static func formatHourShort(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let parts = trimmed.split(separator: ":")
        guard parts.count == 2, parts[1] == "00", let hour = Int(parts[0]) else { return trimmed }
        if hour == 0 { return "12am" }
        if hour < 12 { return "\(hour)am" }
        if hour == 12 { return "12pm" }
        return "\(hour - 12)pm"
    }
}

public struct GalleryImageItem: Equatable, Sendable, Identifiable {
    public var id: String { url.absoluteString }
    public let url: URL
    public let alt: String
    public let sourceTitle: String?
    public let sourceUrl: URL?
    public let attribution: String?
}

public struct GalleryCardData: Equatable, Sendable {
    public let title: String?
    public let images: [GalleryImageItem]

    public static func parse(_ raw: String) -> GalleryCardData? {
        guard let data = raw.trimmingCharacters(in: .whitespacesAndNewlines).data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rawImages = obj["images"] as? [[String: Any]]
        else { return nil }

        var seen = Set<String>()
        var images: [GalleryImageItem] = []
        for entry in rawImages {
            if images.count >= 6 { break }
            guard let urlStr = (entry["url"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                  let url = URL(string: urlStr),
                  url.scheme?.lowercased() == "https",
                  let host = url.host?.lowercased(),
                  host == "upload.wikimedia.org" || host == "thumb.wikimedia.org",
                  seen.insert(urlStr).inserted
            else { continue }
            let alt = ((entry["alt"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? "Photo"
            let sourceTitle = (entry["sourceTitle"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let sourceUrl: URL? = (entry["sourceUrl"] as? String)
                .flatMap { URL(string: $0.trimmingCharacters(in: .whitespacesAndNewlines)) }
                .flatMap { $0.scheme?.lowercased() == "https" && $0.host != nil ? $0 : nil }
            let attribution = (entry["attribution"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            images.append(GalleryImageItem(
                url: url,
                alt: alt,
                sourceTitle: sourceTitle?.isEmpty == true ? nil : sourceTitle,
                sourceUrl: sourceUrl,
                attribution: attribution?.isEmpty == true ? nil : attribution
            ))
        }
        guard !images.isEmpty else { return nil }
        let title = (obj["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return GalleryCardData(title: title?.isEmpty == true ? nil : title, images: images)
    }
}

public struct BarsCardItem: Equatable, Sendable, Identifiable {
    public var id: String { "\(label)-\(value)" }
    public let label: String
    public let value: String
    public let ratio: Double
    public let tone: String?
}

public struct BarsCardData: Equatable, Sendable {
    public let title: String?
    public let caption: String?
    public let items: [BarsCardItem]

    public static func parse(_ raw: String) -> BarsCardData? {
        guard let data = raw.trimmingCharacters(in: .whitespacesAndNewlines).data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rawItems = obj["items"] as? [[String: Any]]
        else { return nil }

        let items: [BarsCardItem] = rawItems.prefix(8).compactMap { entry in
            guard let label = (entry["label"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty,
                  let value = (entry["value"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty,
                  let ratioNum = entry["ratio"] as? NSNumber
            else { return nil }
            let ratio = max(0.05, min(1.0, ratioNum.doubleValue))
            let tone = (entry["tone"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            return BarsCardItem(label: label, value: value, ratio: ratio, tone: tone?.isEmpty == true ? nil : tone)
        }
        guard !items.isEmpty else { return nil }
        let title = (obj["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let caption = (obj["caption"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return BarsCardData(
            title: title?.isEmpty == true ? nil : title,
            caption: caption?.isEmpty == true ? nil : caption,
            items: items
        )
    }
}

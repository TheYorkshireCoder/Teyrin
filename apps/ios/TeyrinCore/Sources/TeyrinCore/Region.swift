import Foundation

/// How the owner likes temperatures, speeds, money and dates written. The same on every device.
public struct RegionChoices: Codable, Equatable, Sendable {
    public static let unitChoices = [("auto", "Auto"), ("uk", "UK (°C, mph)"), ("metric", "Metric (°C, km/h)"), ("us", "US (°F, mph)")]
    public static let countryChoices = [
        ("AUTO", "Auto (from this iPhone)"), ("GB", "United Kingdom"), ("US", "United States"), ("CA", "Canada"), ("AU", "Australia"),
        ("IE", "Ireland"), ("NZ", "New Zealand"), ("DE", "Germany"), ("FR", "France"), ("ES", "Spain"), ("IT", "Italy"),
        ("NL", "Netherlands"), ("SE", "Sweden"), ("CH", "Switzerland"), ("IN", "India"), ("JP", "Japan"), ("SG", "Singapore"),
    ]
    public static let currencyChoices = [
        ("AUTO", "Auto (from region)"), ("GBP", "GBP (£)"), ("USD", "USD ($)"), ("EUR", "EUR (€)"), ("AUD", "AUD (A$)"), ("CAD", "CAD (CA$)"),
    ]
    public static let dateChoices = [("auto", "Auto"), ("dmy", "30 Dec"), ("mdy", "Dec 30"), ("iso", "2026-12-30")]

    public var units = "auto"
    public var country = "AUTO"
    public var currency = "AUTO"
    public var dates = "auto"
    /// When the owner last chose. Nil until they do, so a new phone never replaces choices made elsewhere.
    public var updatedAt: String?

    public init() {}

    // MARK: Keeping devices in step

    static let recordId = "prefs_regional_v1"
    static let recordKind = "favourite_models"

    /// What another device chose, or nil when it is not a set of these choices.
    init?(payload: [String: JSONValue], updatedAt fallback: String) {
        guard payload["preferenceKind"]?.string == "regional",
              let time = [payload["updatedAt"]?.string, fallback].compactMap(\.self).first(where: { Date(iso8601: $0) != nil })
        else { return nil }
        func known(_ key: String, _ choices: [(String, String)]) -> String {
            let sent = payload[key]?.string?.trimmingCharacters(in: .whitespaces) ?? ""
            return choices.first { $0.0.lowercased() == sent.lowercased() }?.0 ?? choices[0].0
        }
        units = known("unitSystem", Self.unitChoices)
        currency = known("currencyDisplay", Self.currencyChoices)
        dates = known("dateFormat", Self.dateChoices)
        // A computer may offer countries this list does not.
        let sent = payload["regionCountry"]?.string?.trimmingCharacters(in: .whitespaces).uppercased() ?? ""
        country = sent.range(of: "^[A-Z]{2}$", options: .regularExpression) != nil ? sent : "AUTO"
        updatedAt = time
    }

    var payload: [String: JSONValue] {
        [
            "currencyDisplay": .string(currency), "dateFormat": .string(dates), "preferenceKind": .string("regional"),
            "regionCountry": .string(country), "schemaVersion": .number(1), "unitSystem": .string(units),
            "updatedAt": .string(updatedAt ?? ""),
        ]
    }

    func isNewer(than other: RegionChoices) -> Bool {
        guard let mine = updatedAt.flatMap(Date.init(iso8601:)) else { return false }
        return other.updatedAt.flatMap(Date.init(iso8601:)).map { mine > $0 } ?? true
    }

    // MARK: What they mean

    /// The country to assume, from the choice, then where the clock is set, then the phone's language and region.
    public func homeCountry(locale: String? = Locale.current.region?.identifier, timeZone: String = TimeZone.current.identifier) -> String? {
        if country != "AUTO" { return country }
        if timeZone == "Europe/London" { return "GB" }
        if timeZone.hasPrefix("Australia/") { return "AU" }
        if timeZone == "Pacific/Auckland" { return "NZ" }
        return locale?.count == 2 ? locale : nil
    }

    /// `uk`, `us` or `metric`.
    public func measures(locale: String? = Locale.current.region?.identifier, timeZone: String = TimeZone.current.identifier) -> String {
        if units != "auto" { return units }
        return switch homeCountry(locale: locale, timeZone: timeZone) {
        case "US", "LR", "MM": "us"
        case "GB": "uk"
        default: "metric"
        }
    }

    /// Tells the model how to write its answers.
    var instruction: String {
        let units = switch measures() {
        case "us": "Preferred units: US (°F, mph, miles)."
        case "uk": "Preferred units: UK (°C, mph, miles)."
        default: "Preferred units: Metric (°C, km/h, km)."
        }
        var lines = [units]
        if currency != "AUTO" { lines.append("Preferred currency: \(currency).") }
        if let example = Self.dateChoices.first(where: { $0.0 == dates && dates != "auto" })?.1 {
            lines.append("Write dates in the style \(example).")
        }
        return lines.joined(separator: " ")
    }

    // MARK: Forecasts, which always arrive in °C and km/h

    public func temperature(_ celsius: Int) -> String {
        measures() == "us" ? "\(Self.fahrenheit(Double(celsius)))°" : "\(celsius)°"
    }

    public func temperatures(_ text: String) -> String { Self.temperatureRange(text, measures()) }
    public func wind(_ text: String) -> String { Self.windText(text, measures()) }

    private static let number = #"(?<![\d.])(-?\d+(?:\.\d+)?)"#
    private static let degrees = #"(?:°\s*C|°)(?![A-Za-z%])"#

    static func temperatureRange(_ text: String, _ measures: String) -> String {
        let text = inText(text.trimmingCharacters(in: .whitespacesAndNewlines), measures)
        guard measures != "us", !text.contains("°C"), !text.contains("°F") else { return text }
        return text.hasSuffix("°") ? text + "C" : text.last?.isNumber == true ? text + "°C" : text
    }

    static func windText(_ text: String, _ measures: String) -> String {
        let isMetric = measures == "metric"
        let (from, to, times) = isMetric ? ("mph", "km/h", 1.609344) : ("km/h", "mph", 0.621371)
        func converted(_ value: String) -> String { String(Int((Double(value)! * times).rounded())) }
        let ranges = replacing("\(number)\\s*(?:–|-)\\s*(\\d+(?:\\.\\d+)?)\\s*\(from)", in: text) { "\(converted($0[1]))–\(converted($0[2])) \(to)" }
        return inText(replacing("\(number)\\s*\(from)", in: ranges) { "\(converted($0[1])) \(to)" }, measures)
    }

    private static func inText(_ text: String, _ measures: String) -> String {
        guard measures == "us" else {
            // "-2–-1°C" is hard to read.
            return replacing("\(number)\\s*(?:–|-)\\s*(-\\d+(?:\\.\\d+)?)\\s*°\\s*C?", in: text) { "\($0[1]) to \($0[2])°C" }
        }
        func converted(_ value: String) -> Int { fahrenheit(Double(value)!) }
        let ranges = replacing("\(number)\\s*(?:°\\s*C|°)?\\s*(?:–|-|to)\\s*(-?\\d+(?:\\.\\d+)?)\\s*\(degrees)", in: text) {
            let (low, high) = (converted($0[1]), converted($0[2]))
            return high < 0 ? "\(low) to \(high)°F" : "\(low)–\(high)°F"
        }
        return replacing("\(number)\\s*\(degrees)", in: ranges) { "\(converted($0[1]))°F" }
    }

    private static func fahrenheit(_ celsius: Double) -> Int { Int((celsius * 9 / 5 + 32).rounded()) }

    private static func replacing(_ pattern: String, in text: String, with new: ([String]) -> String) -> String {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive) else { return text }
        var result = text
        for match in regex.matches(in: text, range: NSRange(text.startIndex..., in: text)).reversed() {
            let parts = (0..<match.numberOfRanges).map { Range(match.range(at: $0), in: text).map { String(text[$0]) } ?? "" }
            if let range = Range(match.range, in: result) { result.replaceSubrange(range, with: new(parts)) }
        }
        return result
    }
}

/// Tells the model what day it is; it cannot know.
enum Today {
    static func instruction(_ now: Date = .now, timeZone: TimeZone = .current) -> String {
        let format = DateFormatter()
        format.locale = Locale(identifier: "en_GB")
        format.timeZone = timeZone
        format.dateFormat = "EEEE, d MMMM yyyy"
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let day = format.string(from: now)
        let tomorrow = format.string(from: calendar.date(byAdding: .day, value: 1, to: now) ?? now)
        format.dateFormat = "HH:mm"
        return "Today is \(day) and the local time is \(format.string(from: now)) (\(timeZone.identifier)). Tomorrow is \(tomorrow)."
    }
}

/// Several towns share a name. This finds the one that was meant.
enum TownChoice {
    private static let countries = [
        "uk": "gb", "united kingdom": "gb", "great britain": "gb", "usa": "us", "united states": "us", "america": "us",
    ]
    private static let states = [
        "al": "alabama", "ak": "alaska", "az": "arizona", "ar": "arkansas", "ca": "california", "co": "colorado", "ct": "connecticut",
        "de": "delaware", "dc": "district of columbia", "fl": "florida", "ga": "georgia", "hi": "hawaii", "id": "idaho", "il": "illinois",
        "in": "indiana", "ia": "iowa", "ks": "kansas", "ky": "kentucky", "la": "louisiana", "me": "maine", "md": "maryland",
        "ma": "massachusetts", "mi": "michigan", "mn": "minnesota", "ms": "mississippi", "mo": "missouri", "mt": "montana", "ne": "nebraska",
        "nv": "nevada", "nh": "new hampshire", "nj": "new jersey", "nm": "new mexico", "ny": "new york", "nc": "north carolina",
        "nd": "north dakota", "oh": "ohio", "ok": "oklahoma", "or": "oregon", "pa": "pennsylvania", "ri": "rhode island",
        "sc": "south carolina", "sd": "south dakota", "tn": "tennessee", "tx": "texas", "ut": "utah", "vt": "vermont", "va": "virginia",
        "wa": "washington", "wv": "west virginia", "wi": "wisconsin", "wy": "wyoming",
    ]

    /// Areas with no forecast of their own, and a town in each.
    private static let areas = [
        "northumberland": ("Alnwick", "Northumberland"), "county durham": ("Durham", "County Durham"),
        "lake district": ("Keswick", "Lake District"), "cornwall": ("Truro", "Cornwall"), "cotswolds": ("Cirencester", "Cotswolds"),
        "yorkshire dales": ("Skipton", "Yorkshire Dales"), "north york moors": ("Pickering", "North York Moors"),
        "peak district": ("Bakewell", "Peak District"), "snowdonia": ("Betws-y-Coed", "Snowdonia"),
        "gibside": ("Rowlands Gill", "Gibside"), "cragside": ("Rothbury", "Cragside"), "beamish": ("Stanley", "Beamish"),
    ]

    static func area(_ said: String, home: String?) -> (town: String, name: String)? {
        let parts = said.lowercased().split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }
        let isBritish = parts.dropFirst().last.map { ["uk", "united kingdom", "england", "scotland", "wales"].contains($0) } ?? (home == "GB")
        guard isBritish, let first = parts.first else { return nil }
        return areas[first.hasPrefix("the ") ? String(first.dropFirst(4)) : first].map { ($0.0, "\($0.1), United Kingdom") }
    }

    /// `said` is what was asked for, such as "Portland, ME"; `home` is the country to assume when it does not say.
    static func best(_ towns: [[String: Any]], said: String, home: String?) -> [String: Any]? {
        func text(_ town: [String: Any], _ key: String) -> String { (town[key] as? String ?? "").lowercased() }
        func people(_ town: [String: Any]) -> Int { (town["population"] as? NSNumber)?.intValue ?? 0 }
        let hints = said.lowercased().split(separator: ",").dropFirst().map { $0.trimmingCharacters(in: .whitespaces) }
        func agreement(_ town: [String: Any]) -> Int {
            let places = ["country", "country_code", "admin1", "admin2", "admin3"].map { text(town, $0) }
            return hints.count { hint in
                places.contains(hint) || places.contains(countries[hint] ?? hint)
                    || (text(town, "country_code") == "us" && places.contains(states[hint] ?? hint))
            }
        }
        if let most = towns.map(agreement).max(), most > 0 { return towns.first { agreement($0) == most } }
        guard hints.isEmpty, let home, let first = towns.first,
              let near = towns.first(where: { text($0, "country_code") == home.lowercased() })
        else { return towns.first }
        // "Paris" means the city in France, even to someone in Texas.
        return people(first) >= 500_000 && people(near) * 50 < people(first) ? first : near
    }
}

extension AppStore {
    /// Saves a choice here and passes it to the owner's other devices.
    public func setRegion(_ change: (inout RegionChoices) -> Void) {
        var next = region
        change(&next)
        guard next != region else { return }
        next.updatedAt = Date.now.iso8601
        region = next
        if cloudSyncEnabled { Task { await syncCloudVaultNow(silent: true) } }
    }
}

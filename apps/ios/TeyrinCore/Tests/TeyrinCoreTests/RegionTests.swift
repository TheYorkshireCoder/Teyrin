import Foundation
import Testing
@testable import TeyrinCore

struct RegionTests {
    private func choices(_ change: (inout RegionChoices) -> Void) -> RegionChoices {
        var made = RegionChoices()
        change(&made)
        return made
    }

    @Test func autoFollowsTheRegionThenTheClockThenThePhone() {
        let auto = RegionChoices()
        #expect(auto.measures(locale: "US", timeZone: "America/Chicago") == "us")
        #expect(auto.measures(locale: "US", timeZone: "Europe/London") == "uk")
        #expect(auto.measures(locale: "US", timeZone: "Australia/Sydney") == "metric")
        #expect(choices { $0.country = "FR" }.measures(locale: "US", timeZone: "America/New_York") == "metric")
        #expect(choices { $0.units = "us" }.measures(locale: "GB", timeZone: "Europe/London") == "us")
    }

    @Test(arguments: [
        ("50–54°F", "us", "50–54°F"),
        ("45°F to 50°F", "us", "45°F to 50°F"),
        ("50–54°F (feels like 8°C)", "us", "50–54°F (feels like 46°F)"),
        ("High 15°C, low 10°C, 20-30% rain", "us", "High 59°F, low 50°F, 20-30% rain"),
        ("10 to 12 km/h", "us", "10 to 12 km/h"),
        ("9–5", "us", "9–5"),
        ("10–12°", "us", "50–54°F"),
        ("7°C to 10°C", "us", "45–50°F"),
        ("-2–3°C", "us", "28–37°F"),
        ("10–12°C", "uk", "10–12°C"),
        ("10–12", "metric", "10–12°C"),
        ("-2–-1°C", "uk", "-2 to -1°C"),
        ("-2--1°C", "metric", "-2 to -1°C"),
    ])
    func temperaturesAreWrittenTheOwnersWay(text: String, measures: String, expected: String) {
        #expect(RegionChoices.temperatureRange(text, measures) == expected)
    }

    @Test(arguments: [
        ("Wind 10.5 km/h", "uk", "Wind 7 mph"),
        ("Wind 10 mph", "metric", "Wind 16 km/h"),
        ("feels like 2.5°C", "us", "feels like 37°F"),
        ("Wind 16–20 km/h · feels like 8–10°C", "us", "Wind 10–12 mph · feels like 46–50°F"),
        ("Wind 16–20 km/h · feels like 8–10°C", "uk", "Wind 10–12 mph · feels like 8–10°C"),
        ("Wind 16–24 km/h · feels like -2--1°C", "uk", "Wind 10–15 mph · feels like -2 to -1°C"),
    ])
    func windIsWrittenTheOwnersWay(text: String, measures: String, expected: String) {
        #expect(RegionChoices.windText(text, measures) == expected)
    }

    @Test func choicesFromAnotherDeviceAreReadSafely() throws {
        let sent = try #require(RegionChoices(payload: [
            "preferenceKind": .string("regional"), "unitSystem": .string("US"), "regionCountry": .string("pt"),
            "currencyDisplay": .string("BTC"), "dateFormat": .string("iso"), "updatedAt": .string("not a date"),
        ], updatedAt: "2026-12-31T10:00:00Z"))
        #expect([sent.units, sent.country, sent.currency, sent.dates] == ["us", "PT", "AUTO", "iso"])
        #expect(sent.updatedAt == "2026-12-31T10:00:00Z" && sent.isNewer(than: RegionChoices()))
        #expect(!RegionChoices().isNewer(than: sent) && !sent.isNewer(than: sent))
        #expect(RegionChoices(payload: ["unitSystem": .string("us")], updatedAt: "2026-12-31T10:00:00Z") == nil)
    }

    @Test func theModelIsToldTheDayAndTheStyle() throws {
        let zone = try #require(TimeZone(identifier: "Europe/London"))
        let night = try #require(Date(iso8601: "2026-12-31T23:30:00Z"))
        #expect(Today.instruction(night, timeZone: zone)
            == "Today is Thursday, 31 December 2026 and the local time is 23:30 (Europe/London). Tomorrow is Friday, 1 January 2027.")
        let style = choices { $0.units = "uk"; $0.currency = "GBP"; $0.dates = "dmy" }
        #expect(style.instruction == "Preferred units: UK (°C, mph, miles). Preferred currency: GBP. Write dates in the style 30 Dec.")
        #expect(choices { $0.units = "metric" }.instruction == "Preferred units: Metric (°C, km/h, km).")
    }

    @Test func theRightTownIsFound() {
        func town(_ country: String, _ admin: String, _ people: Int) -> [String: Any] {
            ["country_code": country, "admin1": admin, "population": people]
        }
        func found(_ towns: [[String: Any]], _ said: String, _ home: String?) -> String? {
            TownChoice.best(towns, said: said, home: home)?["admin1"] as? String
        }
        let newcastle = [town("AU", "New South Wales", 322_000), town("GB", "England", 192_000), town("ZA", "KwaZulu-Natal", 56_000)]
        #expect(found(newcastle, "Newcastle", "GB") == "England")
        #expect(found(newcastle, "Newcastle", "FR") == "New South Wales")
        #expect(found(newcastle, "Newcastle, Australia", "GB") == "New South Wales")
        #expect(found(newcastle, "Newcastle, UK", "AU") == "England")
        let portland = [town("US", "Oregon", 632_000), town("US", "Maine", 66_000), town("GB", "England", 13_000)]
        #expect(found(portland, "Portland, ME", "GB") == "Maine")
        #expect(found([town("FR", "Île-de-France", 2_138_000), town("US", "Texas", 24_000)], "Paris", "US") == "Île-de-France")
        #expect(found([], "Nowhere", "GB") == nil)

        #expect(TownChoice.area("the Lake District", home: "GB")?.town == "Keswick")
        #expect(TownChoice.area("Cornwall, UK", home: "CA")?.name == "Cornwall, United Kingdom")
        #expect(TownChoice.area("Cornwall", home: "CA") == nil && TownChoice.area("Cornwall, Ontario", home: "GB") == nil)
    }
}

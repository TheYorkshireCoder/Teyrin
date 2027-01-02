import Foundation
import Testing

@testable import TeyrinCore

@Suite struct DrawnCardsTests {
    @Test func aChartKeepsItsGapsAndNamesItsSeries() throws {
        let chart = try #require(ChartCardData.parse(#"""
        {"type":"line","title":" Rent ","unit":"£","note":"Before bills","labels":[2024,"2025","2026"],
         "series":[{"name":"Leeds","values":[900,null,"1000"]},{"values":[800,850.5]},{"name":"Empty","values":[null]}]}
        """#))
        #expect(chart.isLine)
        #expect(chart.title == "Rent")
        #expect(chart.labels == ["2024", "2025", "2026"])
        #expect(chart.series.map(\.name) == ["Leeds", "Series 2"])
        // Words are not numbers, and a short list has nothing at the end.
        #expect(chart.series.map(\.values) == [[900, nil, nil], [800, 850.5, nil]])
        #expect(chart.footer == "Before bills")
        #expect(ChartCardData.parse(#"{"labels":["One"],"series":[{"values":[1]}]}"#) == nil)
        #expect(ChartCardData.parse(#"{"labels":["One","Two"],"ser"#) == nil)
    }

    @Test(arguments: [
        (1_234.5, "£", false, "£1,234"), (12.5, "£", false, "£12.50"), (12, "£", false, "£12"),
        (-3.25, "°C", false, "−3.25°C"), (12_500, "£", true, "£12.5K"), (2_000_000, "people", true, "2M"),
        (40, "miles", false, "40 miles"), (0, "%", false, "0%"),
    ])
    func numbersReadAsTheyDoOnTheComputer(value: Double, unit: String, compact: Bool, shown: String) {
        let chart = ChartCardData(title: nil, unit: unit, note: nil, isLine: false, labels: [], series: [])
        #expect(chart.text(value, compact: compact) == shown)
    }

    @Test func labelsAreThinnedUntilTheyFit() {
        #expect(ChartCardData.labelStep(count: 4, widestLabel: 40, width: 300) == 1)
        #expect(ChartCardData.labelStep(count: 12, widestLabel: 40, width: 300) == 3)
        #expect(ChartCardData.labelStep(count: 12, widestLabel: 900, width: 300) == 12)
    }

    @Test func aProductLinkNeedsTheComputersOwnCheck() throws {
        let item = #"{"title":"Drill","price":"£60","chips":["18V",""],"url":"https://www.shop.example.com/drill"}"#
        let checked = try #require(ProductCardsData.parse(#"{"schemaVersion":1,"link":"Fits","items":[\#(item),{"price":"£1"}]}"#, trustedMedia: true))
        #expect(checked.items.count == 1)
        #expect(checked.items[0].chips == ["18V"])
        #expect(checked.items[0].shop == "shop.example.com")
        #expect(ProductCardsData.parse(#"{"items":[\#(item)]}"#)?.items[0].url == nil)
        let unsafe = item.replacingOccurrences(of: "https://", with: "http://")
        #expect(ProductCardsData.parse(#"{"schemaVersion":1,"items":[\#(unsafe)]}"#)?.items[0].url == nil)
        #expect(ProductCardsData.parse(#"{"items":[]}"#) == nil)
    }

    @Test func placesOpenInMapsByName() throws {
        let card = try #require(PlacesCardData.parse(#"""
        {"title":"Cafés","places":[{"name":"Tea & Cake","lat":53.8,"lon":-1.55},{"name":"Nowhere","lat":120,"lon":0}]}
        """#))
        #expect(card.places.map(\.name) == ["Tea & Cake"])
        #expect(card.places[0].mapsURL?.absoluteString == "https://maps.apple.com/?ll=53.800000,-1.550000&q=Tea%20%26%20Cake")
    }

    @Test func aRunningReplyKeepsBothVersionsInStep() throws {
        let start = [ChatMessage(id: "stream-r", role: "assistant", content: "Words", richContent: "Card")]
        func event(_ fields: [String: JSONValue]) -> JSONValue { .object(["runId": .string("r"), "chatEvent": .object(fields)]) }
        let more = try #require(ChatStream.apply(event(["type": .string("chat.delta"), "content": .string("!")]), to: start, conversationId: "c"))
        #expect(more[0].content == "Words!")
        #expect(more[0].richContent == "Card!")
        let reset = try #require(ChatStream.apply(event(["type": .string("chat.response_reset")]), to: more, conversationId: "c"))
        #expect(reset[0].richContent == nil)
    }
}

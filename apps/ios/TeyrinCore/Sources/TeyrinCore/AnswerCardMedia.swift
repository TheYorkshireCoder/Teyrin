import Foundation

/// Finalizes the product-card format after the model turn. Only native lookups
/// can attach collection images, and the readable reply keeps a separate copy.
enum AnswerCardMedia {
    private static let fence = try! NSRegularExpression(pattern: #"```teyrin-cards[^\n]*\n([\s\S]*?)(?:```|$)"#)
    private static let subjects: Set<String> = [
        "apple",
        "apple slices",
        "apple slices yoghurt",
        "avocado toast",
        "banana",
        "berries",
        "blueberries",
        "carrot sticks",
        "cheese",
        "cherry tomatoes",
        "chickpeas",
        "cucumber",
        "eggs",
        "fruit salad",
        "granola",
        "hummus",
        "oats",
        "oatcakes",
        "pancakes",
        "plain yoghurt",
        "porridge",
        "raspberries",
        "smoothie",
        "strawberries",
        "toast",
        "trail walking",
        "woodland walk",
        "family trail walks",
        "camping tent",
        "bicycle",
        "board games",
        "jigsaw puzzle",
        "watercolour painting",
        "gardening",
        "tomato plant",
        "garden shed",
        "flour",
    ]
    private static let hosts: Set<String> = ["upload.wikimedia.org", "thumb.wikimedia.org"]

    private static func query(_ item: [String: Any]) -> String? {
        guard let value = item["imageQuery"] as? String else { return nil }
        let clean = value.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return subjects.contains(clean) ? clean : nil
    }

    private static func blocks(_ text: String) -> [(Range<String.Index>, [String: Any]?)] {
        fence.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap { match in
            guard let whole = Range(match.range, in: text),
                  let body = Range(match.range(at: 1), in: text) else { return nil }
            let parsed = try? JSONSerialization.jsonObject(with: Data(text[body].utf8))
            return (whole, parsed as? [String: Any])
        }
    }

    static func requests(in text: String) -> [String] {
        var seen = Set<String>()
        return blocks(text).flatMap { _, card -> [String] in
            guard card?["kind"] as? String == "collection", let items = card?["items"] as? [Any] else { return [] }
            return items.compactMap { ($0 as? [String: Any]).flatMap(query) }.filter { seen.insert($0).inserted }
        }.prefix(6).map { $0 }
    }

    static func rebuild(_ text: String, photos: [String: CloudSearchImageItem] = [:]) -> String {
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
            card["items"] = items.compactMap { entry -> [String: Any]? in
                guard var item = entry as? [String: Any] else { return nil }
                let subject = query(item)
                item.removeValue(forKey: "image")
                item.removeValue(forKey: "imageQuery")
                item.removeValue(forKey: "url")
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
            if let data = try? JSONSerialization.data(withJSONObject: card, options: [.sortedKeys]),
               let body = String(data: data, encoding: .utf8) {
                output += "```teyrin-cards\n\(body)\n```"
            }
        }
        return output + text[cursor...]
    }
}

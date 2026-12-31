import Foundation

/// Lets an answer flow on to the screen instead of arriving in lumps. The same pace as the computer and Android.
public enum SmoothText {
    /// How far into the text to show next, in UTF-8 steps, `seconds` after `shown` was.
    public static func next(after shown: Int, of text: String, seconds: Double) -> Int {
        let end = text.utf8.count
        guard shown < end else { return end }
        let speed = 55 + Double(end - max(shown, 0)) * 6
        var place = min(end, max(shown, 0) + max(1, Int(speed * min(max(seconds, 0.008), 0.05))))
        place = past("```teyrin-", until: "\n```", in: text, at: place, lookBack: 20_000)
        place = past("[[", until: "]]", in: text, at: place, lookBack: 80)
        // Never stop inside a letter or an emoji.
        while place < end, String.Index(text.utf8.index(text.startIndex, offsetBy: place), within: text) == nil { place += 1 }
        return place
    }

    /// Shows a card or a source mark whole. An unfinished card shows as far as it goes, which draws its "loading" line.
    private static func past(_ opening: String, until closing: String, in text: String, at place: Int, lookBack: Int) -> Int {
        let end = text.utf8.count
        guard place < end else { return place }
        let bytes = text.utf8
        let here = bytes.index(bytes.startIndex, offsetBy: place)
        let from = bytes.index(bytes.startIndex, offsetBy: max(0, place - lookBack))
        guard let start = bytes[from..<here].lastRange(of: opening.utf8) else { return place }
        guard let close = bytes[start.upperBound...].firstRange(of: closing.utf8) else {
            return opening == "[[" ? bytes.distance(from: bytes.startIndex, to: start.lowerBound) : end
        }
        return max(place, bytes.distance(from: bytes.startIndex, to: close.upperBound))
    }

    public static func start(of text: String, _ length: Int) -> String {
        guard length < text.utf8.count else { return text }
        return String(text[..<text.utf8.index(text.startIndex, offsetBy: max(0, length))])
    }
}

private extension Substring.UTF8View {
    func lastRange(of other: String.UTF8View) -> Range<Index>? { ranges(of: other).last }
}

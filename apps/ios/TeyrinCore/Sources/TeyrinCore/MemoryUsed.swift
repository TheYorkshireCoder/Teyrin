import Foundation

/// A saved fact that fits the question, shown under the answer so nothing about the owner is used unseen.
public struct MemoryUsed: Codable, Equatable, Identifiable, Sendable {
    public var id: String
    /// "your dog Mylo"
    public var label: String
    public var text: String
    /// Where it came from: "From “Weekend plans”".
    public var source: String?

    init(_ memory: PersonalMemoryRecord) {
        id = memory.id
        label = Self.label(memory.text)
        text = memory.text
        let title = memory.sourceConversationTitle?.trimmingCharacters(in: .whitespaces) ?? ""
        let parts = [title.isEmpty ? nil : "From “\(title)”", memory.projectName.map { "Project: \($0)" }].compactMap(\.self)
        source = parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    /// The three facts closest to the question; none when nothing fits.
    static func fitting(_ question: String, in memories: [PersonalMemoryRecord]) -> [MemoryUsed] {
        let asked = words(question)
        guard !asked.isEmpty else { return [] }
        let scored = memories.compactMap { memory -> (score: Int, memory: PersonalMemoryRecord)? in
            guard !MemoryRules.hasExpired(memory.expiresAt) else { return nil }
            let known = words(memory.text)
            let hint = hints.first { hint in known.contains { word in hint.about.contains(where: word.hasPrefix) } && !hint.asked.isDisjoint(with: asked) }
            let score = known.intersection(asked).count * 2 + (hint == nil ? 0 : 2)
            return score > 0 ? (score, memory) : nil
        }
        return scored.sorted { ($0.score, $0.memory.updatedAt) > ($1.score, $1.memory.updatedAt) }.prefix(3).map { MemoryUsed($0.memory) }
    }

    /// Questions a fact matters to, even when they share no words.
    private static let hints: [(about: [String], asked: Set<String>)] = [
        (["allerg", "diabet", "vegan", "vegetarian", "coeliac"], [
            "eat", "food", "recipe", "restaurant", "dinner", "lunch", "medicine", "tablet", "painkiller", "antibiotic", "safe", "meal", "snack", "cake",
        ]),
        (["dog", "cat", "puppy", "kitten"], ["walk", "park", "vet", "pub", "pubs", "cafe", "hotel", "beach", "pet", "friendly", "dog", "cat"]),
        (["live", "staying"], ["weather", "rain", "near", "nearby", "local", "drive", "train", "weekend"]),
    ]

    private static let small: Set<String> = [
        "the", "and", "for", "that", "this", "with", "from", "have", "what", "when", "where", "did", "you", "your", "our", "about", "into", "can",
        "could", "would", "should", "was", "were", "are", "how", "why", "who", "any", "some", "got", "get", "had", "has", "not", "called", "named",
    ]

    private static func words(_ text: String) -> Set<String> {
        Set(text.lowercased().split { !$0.isLetter && !$0.isNumber }.map(String.init).filter { $0.count >= 3 && !small.contains($0) })
    }

    // MARK: Short names

    private static let relatives = "wife|husband|partner|daughter|son|child|kid|mum|mom|dad|sister|brother|friend"
    private static let shapes: [(pattern: String, label: String)] = [
        ("(?:my|your) (\(relatives))(?:'s)? (?:is )?allergic to (.{1,24})", "your $1's $2 allergy"),
        ("(?:i'm|i am|you're|you are) allergic to (.{1,24})", "your $1 allergy"),
        ("(?:i|you) have an? (.{1,24}) allergy", "your $1 allergy"),
        (".*?\\b(type [12] )?diabetic\\b.*", "your $1diabetes"),
        ("(?:(?:we|i|you)(?:'ve got| have) an?|your|my|our) (dog|cat|puppy|kitten|pet|rabbit|horse) (?:(?:is )?(?:called|named)|is) (\\S{2,25})", "your $1 $2"),
        ("(?:my|your|our) (\(relatives)) (?:is )?(?:called|named) (\\S{2,25})", "your $1 $2"),
        ("(?:i'm|i am|you're|you are|we're|we are) staying ((?:near|in|at) .{1,28})", "your stay $1"),
        ("(?:i|you|we) live in (.{1,28}?)(?: now)?", "your home in $1"),
        ("(?:i|you)(?:'ve just started a new job| work| have a job) (at|for) (.{1,26})", "your job $1 $2"),
    ]

    static func label(_ text: String) -> String {
        let clean = text.replacingOccurrences(of: "’", with: "'").replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: " .!?"))
        for shape in shapes {
            guard let regex = try? NSRegularExpression(pattern: "^\(shape.pattern)$", options: .caseInsensitive),
                  let match = regex.firstMatch(in: clean, range: NSRange(clean.startIndex..., in: clean))
            else { continue }
            var label = shape.label
            for index in 1..<match.numberOfRanges {
                let found = Range(match.range(at: index), in: clean).map { String(clean[$0]) } ?? ""
                label = label.replacingOccurrences(of: "$\(index)", with: found)
            }
            return label.replacingOccurrences(of: "nuts allergy", with: "nut allergy")
        }
        let opening = "^(?:your|my|our|you are|you're|i am|i'm|we are|we're|you have|you've got|i have|i've got|you prefer|i prefer) "
        let rest = clean.replacingOccurrences(of: opening, with: "", options: [.regularExpression, .caseInsensitive])
        let short = rest.count > 34 ? rest.prefix(33).trimmingCharacters(in: .whitespaces) + "…" : rest
        return "“\(short)”"
    }
}

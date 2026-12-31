import Foundation

/// One service's models in the list, or the free ones.
public struct ModelGroup: Equatable, Identifiable, Sendable {
    /// Every model that costs nothing, wherever it comes from.
    public static let free = "Free"

    public var provider: String
    public var models: [ModelOption]
    /// Its models are showing.
    public var isOpen: Bool
    public var id: String { provider }
}

/// Auto, then favourites, then each service: closed until opened or searched.
public struct ModelChoiceList: Equatable, Sendable {
    public var auto: [ModelOption]
    public var favourites: [ModelOption]
    public var groups: [ModelGroup]

    public var isEmpty: Bool { auto.isEmpty && favourites.isEmpty && groups.isEmpty }

    public init(models: [ModelOption], query: String, favourites: [String], openProviders: [String]) {
        let terms = query.lowercased().split(whereSeparator: \.isWhitespace)
        let matching = models.filter { model in
            let text = "\(model.label) \(model.modelId ?? "") \(model.provider)".lowercased()
            return terms.allSatisfy { text.contains($0) }
        }
        let named = matching.filter { !$0.isAuto }
        // Favourites are shortcuts: a service still lists everything it offers. A
        // search shows each match once.
        let starred = named.filter { favourites.contains($0.value) }
        let listed = terms.isEmpty ? named : named.filter { !favourites.contains($0.value) }
        var providers: [String] = []
        for model in listed where !providers.contains(model.provider) { providers.append(model.provider) }
        let byProvider = Dictionary(grouping: listed, by: \.provider)

        // Free models are a shortcut too, so a search leaves them to their service.
        let free = terms.isEmpty && providers.count > 1 ? named.filter(\.free) : []
        var groups = free.isEmpty
            ? [] : [ModelGroup(provider: ModelGroup.free, models: free, isOpen: openProviders.contains(ModelGroup.free))]
        groups += providers.map { provider in
            ModelGroup(
                provider: provider, models: byProvider[provider] ?? [],
                isOpen: !terms.isEmpty || providers.count == 1 || openProviders.contains(provider)
            )
        }
        auto = matching.filter(\.isAuto)
        self.favourites = starred
        self.groups = groups
    }
}

extension ModelOption {
    public var isAuto: Bool { value == "auto" || value.hasPrefix("auto:") }
}

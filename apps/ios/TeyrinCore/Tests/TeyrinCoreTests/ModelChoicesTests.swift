import Foundation
import Testing

@testable import TeyrinCore

@Suite struct ModelChoicesTests {
    private func model(_ label: String, _ provider: String, free: Bool = false) -> ModelOption {
        ModelOption(
            value: label == "Auto" ? "auto" : "\(provider):\(label)", routeId: provider, modelId: label, label: label,
            provider: provider, local: false, free: free
        )
    }

    private var models: [ModelOption] {
        [
            model("Auto", "Teyrin chooses"), model("Sonnet", "Anthropic"), model("Haiku", "Anthropic"),
            model("Router Free", "OpenRouter", free: true), model("Sonnet via OpenRouter", "OpenRouter"),
        ]
    }

    @Test func autoThenFavouritesThenFreeThenEachServiceFolded() {
        let list = ModelChoiceList(models: models, query: " ", favourites: ["Anthropic:Haiku"], openProviders: ["Anthropic"])
        #expect(list.auto.map(\.label) == ["Auto"])
        #expect(list.favourites.map(\.label) == ["Haiku"])
        #expect(list.groups.map(\.provider) == ["Free", "Anthropic", "OpenRouter"])
        #expect(list.groups.map(\.isOpen) == [false, true, false])
        // A favourite is still listed with its service.
        #expect(list.groups[1].models.map(\.label) == ["Sonnet", "Haiku"])
    }

    @Test func aSearchOpensEverythingAndShowsEachMatchOnce() {
        let list = ModelChoiceList(models: models, query: "sonnet", favourites: ["Anthropic:Sonnet"], openProviders: [])
        #expect(list.favourites.map(\.label) == ["Sonnet"])
        #expect(list.groups.map(\.provider) == ["OpenRouter"])
        #expect(list.groups.map(\.isOpen) == [true])
        #expect(ModelChoiceList(models: models, query: "nothing like it", favourites: [], openProviders: []).isEmpty)
    }

    @Test func aModelFromAnOlderComputerIsNotCalledFree() throws {
        let sent = #"{"value":"a","routeId":"a","label":"A","provider":"P","local":false}"#
        #expect(try JSONDecoder().decode(ModelOption.self, from: Data(sent.utf8)).free == false)
    }

    @Test func openRoutersFreeModelsAreReadFromItsPublicList() throws {
        let body = #"""
        {"data":[
          {"id":"z-ai/glm:free","name":" GLM (free) "},{"id":"z-ai/glm:free","name":"Again"},
          {"id":"z-ai/glm","name":"Paid"},{"id":"some/toolcall:free"},{"id":"bad id:free"},{"id":"no/name:free"},{"name":"No id"}
        ]}
        """#
        let found = try URLSessionDirectAiClient.parseOpenRouterFreeModels(Data(body.utf8))
        #expect(found.map(\.label) == ["GLM (free)", "no/name:free"])
        #expect(found.map(\.free) == [true, true])
        #expect(URLSessionDirectAiClient.parseDirectModelValue(found[0].value)?.modelId == "z-ai/glm:free")

        let offered = URLSessionDirectAiClient.buildAvailableDirectModels(
            planId: nil, hasPaidLicence: false, hasFreePass: false, configuredProviders: ["openrouter"], openRouterFreeModels: found
        )
        #expect(offered.map(\.label).contains("OpenRouter Auto"))
        // Never the default, and never sent a photo.
        #expect(offered.first?.free == false)
        for id in ["openrouter/free", "z-ai/glm:free"] {
            #expect(!URLSessionDirectAiClient.directRouteCapabilities(providerId: "openrouter", modelId: id).supportsImages)
        }
        #expect(URLSessionDirectAiClient.directRouteCapabilities(providerId: "openrouter", modelId: "openrouter/auto").supportsImages)
    }
}

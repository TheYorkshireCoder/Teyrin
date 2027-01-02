import Testing
@testable import TeyrinCore

struct RichEverydayAnswerCardsTests {
    @Test func generalCollectionKeepsDetailsSafePhotosAndExactScaling() throws {
        let card = ProductCardsData.parse(#"""
        {"schemaVersion":1,"kind":"collection","title":"Pancakes",
         "calculator":{"base":4,"label":"Servings","min":1,"max":12,"step":1,"value":4},
         "items":[
           {"title":"Flour","amount":200,"unit":"g","details":["Sift before mixing"],
            "image":{"url":"https://upload.wikimedia.org/flour.png","alt":"Flour","query":"flour"}},
           {"title":"Milk","amount":0.3,"unit":"l"},
           {"title":"Injected","image":{"url":"https://attacker.example/tracking.png"}},
           {"title":"QueryLeak","image":{"url":"https://upload.wikimedia.org/a.png?leak=secret"}}
         ]}
        """#, trustedMedia: true)
        #expect(card?.kind == "collection")
        #expect(card?.items[0].details == ["Sift before mixing"])
        #expect(card?.items[0].image?.url.absoluteString == "https://upload.wikimedia.org/flour.png")
        #expect(card?.items[2].image == nil)
        #expect(card?.items[3].image == nil)
        let calculator = try #require(card?.calculator)
        #expect(calculator.scaled(200, servings: 6) == 300)
        #expect(calculator.scaled(0.3, servings: 6) == 0.45)
        #expect(calculator.scaled(200, servings: 999) == 600)
        #expect(calculator.formatted(0.45) == "0.45")
    }

    @Test func uncheckedMediaAndProductLinksStayHidden() {
        let card = ProductCardsData.parse(#"""
        {"photosResolved":true,"items":[
          {"title":"Kettle","url":"https://shop.example/k","image":{"url":"https://upload.wikimedia.org/kettle.png"}},
          {"title":"Bad","image":{"url":"https://attacker.example/bad.png"}}
        ]}
        """#)
        #expect(card?.items[0].url == nil)
        #expect(card?.items[0].image == nil)
        #expect(card?.items[1].image == nil)
    }

    @Test func generalPhotoPrivacyAllowsAnyEverydayTopicAndBlocksPersonalNames() {
        let blocked = AnswerCardMedia.extractPersonalBlockedTokens(
            memoryTexts: [
                "Your daughters are called Maeve and Etta.",
                "Your wife is called Jo.",
                "You live in Hexham.",
            ],
            projectNames: ["Garden Room Build", "Teyrin"]
        )
        #expect(blocked.contains("maeve"))
        #expect(blocked.contains("etta"))
        #expect(blocked.contains("jo"))

        for safe in [
            "banana oat muffins",
            "greek yoghurt berries",
            "mini pitta pizzas",
            "sweet potato wedges",
            "sourdough bread",
            "french press coffee",
            "tomato greenhouse",
            "cast iron skillet",
        ] {
            #expect(AnswerCardMedia.isSafeQuery(safe, blockedPersonalTokens: blocked))
        }
        for unsafe in [
            "Maeve's yoghurt bites",
            "maeve snacks",
            "etta pasta",
            "jo birthday cake",
            "my husband's medical details",
            "12 High Street NE1 4ST",
            "https://example.com/private",
            "Garden Room Build",
            "Teyrin",
        ] {
            #expect(!AnswerCardMedia.isSafeQuery(unsafe, blockedPersonalTokens: blocked))
        }
    }

    @Test func standaloneRebuildValidatesReadProductLinksAndProducesReadableSyncText() {
        let reply = #"""
        Here are picks.

        ```teyrin-cards
        {"kind":"picks","title":"Best picks","items":[
          {"title":"Kettle","price":"£30","url":"https://www.shop.example/kettle?utm_source=model"},
          {"title":"Unverified","url":"https://evil.example/phish"}
        ]}
        ```
        """#
        let rebuilt = AnswerCardMedia.rebuild(
            reply,
            photos: [:],
            readPages: ["https://shop.example/kettle"]
        )
        #expect(rebuilt.contains("\"schemaVersion\":1"))
        #expect(rebuilt.contains("https://shop.example/kettle"))
        #expect(!rebuilt.contains("evil.example"))

        let readable = AnswerCardMedia.asReadableText(rebuilt)
        #expect(!readable.contains("```teyrin-cards"))
        #expect(readable.contains("**Best picks**"))
        #expect(readable.contains("[Kettle](https://shop.example/kettle)"))
        #expect(!readable.contains("evil.example"))
    }

    @Test func conflictingDuplicateQuoteLabelsProduceClarificationGuidance() {
        let guidance = QuoteComparison.guidance(for: "Compare quotes: Quote A is £100 all-in; Quote A is £140 all-in; Quote B is £120 all-in.")
        #expect(guidance?.contains("repeated with different prices or terms") == true)
    }

    @Test func responseResetKeepsVisibleContentUntilReplacementDeltaArrives() throws {
        let start = [ChatMessage(id: "stream-r", role: "assistant", content: "Existing review output", richContent: "Rich")]
        func event(_ fields: [String: JSONValue]) -> JSONValue {
            .object(["runId": .string("r"), "chatEvent": .object(fields)])
        }
        let afterReset = try #require(ChatStream.apply(event(["type": .string("chat.response_reset")]), to: start, conversationId: "c"))
        #expect(afterReset[0].content == "Existing review output")
        #expect(afterReset[0].richContent == nil)
        let replaced = try #require(ChatStream.apply(event(["type": .string("chat.delta"), "content": .string("Verified final output")]), to: afterReset, conversationId: "c"))
        #expect(replaced[0].content == "Verified final output")
    }

    @Test func livePlanExtractsStepsAndExcludesPlanToolFromActivitySummary() {
        let steps = [
            ToolStep(
                id: "p1",
                name: "plan.update",
                label: "Updating plan",
                status: "completed",
                argsPreview: #"{"steps":[{"title":"Inspect branch","status":"done"},{"title":"Review risks","status":"in_progress"},{"title":"Write report","status":"pending"}]}"#
            ),
            ToolStep(id: "r1", name: "code.read", label: "Read file", status: "completed"),
        ]
        let plan = ActivityText.livePlan(from: steps)
        #expect(plan.count == 3)
        #expect(plan[0].title == "Inspect branch")
        #expect(plan[0].status == .done)
        #expect(plan[1].status == .inProgress)
        #expect(plan[2].status == .pending)
        #expect(ActivityText.summary(steps) == "Read 1 file")
    }

    @Test func blocksSentenceStartNamesAndMultiWordProjectsAndMatchesDesktopSyncText() {
        let blocked = AnswerCardMedia.extractPersonalBlockedTokens(
            memoryTexts: ["Rosalind likes gardening."],
            projectNames: ["Juniper Vale"]
        )
        #expect(AnswerCardMedia.isSafeQuery("juniper vale garden", blockedPersonalTokens: blocked) == false)
        #expect(AnswerCardMedia.isSafeQuery("rosalind garden", blockedPersonalTokens: blocked) == false)
        #expect(AnswerCardMedia.isSafeQuery("Juniper Vale", blockedPersonalTokens: blocked) == false)
        #expect(AnswerCardMedia.isSafeQuery("banana bread", blockedPersonalTokens: blocked) == true)

        let rich = """
        ```teyrin-cards
        {"kind":"collection","title":"Ideas","items":[{"title":"Toast","subtitle":"With jam"},{"title":"Muffins","subtitle":"With berries"}],"photosResolved":true}
        ```
        """
        #expect(
            AnswerCardMedia.asReadableText(rich) ==
                "**Ideas**\n\n**Toast**\n\nWith jam\n\n**Muffins**\n\nWith berries"
        )
    }
}

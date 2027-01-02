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
           {"title":"Injected","image":{"url":"https://attacker.example/tracking.png"}}
         ]}
        """#, trustedMedia: true)
        #expect(card?.kind == "collection")
        #expect(card?.items[0].details == ["Sift before mixing"])
        #expect(card?.items[0].image?.url.absoluteString == "https://upload.wikimedia.org/flour.png")
        #expect(card?.items[2].image == nil)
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
}

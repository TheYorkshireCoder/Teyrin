import Foundation
import Testing
@testable import TeyrinCore

struct QuoteAndPictureTests {
    /// The same question and answers as Android's test.
    @Test func quotesAreWorkedOutExactly() throws {
        let quotes = try #require(QuoteComparison(
            "Three quotes. A is GBP 840 plus 20% VAT. B is GBP 950 including VAT plus GBP 45 delivery. C is GBP 1010 all in. "
                + "Rank by total in a table and tell me the saving over second place. No web."
        ))
        #expect(quotes.ranked.map(\.label) == ["B", "A", "C"])
        #expect(quotes.ranked.map(\.total) == [99_500, 100_800, 101_000])
        #expect(quotes.saving == 1_300)
        #expect(quotes.deliveryVat == .init(label: "B", rate: 20, total: 100_400, winner: "B", saving: 400))
        #expect(quotes.guidance.contains("Winner: B at £995, saving £13 over A (£1,008)"))
        #expect(quotes.guidance.contains("If 20% VAT also applies on top of delivery for B, B becomes £1,004 and B wins by £4."))
    }

    @Test(arguments: [
        "Three quotes. A is £500 ex VAT. B is £590 inc VAT. Which is cheaper?",
        "Two quotes. A is £1.5m. B is £900,000. Rank them.",
        "Two quotes. A is £30 a month for 24 months. B is £600 total. Which is cheaper?",
        "Three quotes. A is £1,000 and quote B is £900 plus 20% VAT. C is £1,150. Rank them.",
        "Two quotes. A is £900 plus £80 fitting. B is £950 including fitting. Compare.",
        "Two quotes. A is £2,000 less £300 trade-in. B is £1,800. Which is cheaper?",
        "Two quotes. A is $1,000. B is £900. Compare totals.",
        "What should I have for dinner tonight?",
    ])
    func anythingUnusualIsLeftToTheModel(_ question: String) { #expect(QuoteComparison(question) == nil) }

    @Test func aMissingChargeIsNotRanked() throws {
        let quotes = try #require(QuoteComparison("Two quotes. A is £500 plus delivery TBC. B is £620 all in. Rank them."))
        #expect(quotes.ranked.map(\.label) == ["B"] && quotes.incomplete.map(\.label) == ["A"] && quotes.saving == nil)
        #expect(quotes.guidance.contains("Incomplete / unranked (flag before ranking): A"))
    }

    @Test func aMadePictureIsNotedForOtherDevicesOnce() throws {
        let picture = GeneratedImageAttachment(
            id: "img 1", prompt: "A ```red``` kite\nover the sea", model: "flux-schnell", mimeType: "image/png",
            width: 1024, height: 768, localFileName: "img_1.png"
        )
        var answer = ChatMessage(id: "a", role: "assistant", content: "Here it is.", generatedImages: [picture])
        let shared = answer.contentToShare
        let blocks = MarkdownBlock.parse(shared)
        guard case .code(let kind, let code) = try #require(blocks.last) else { Issue.record("No note"); return }
        #expect(kind == GeneratedImageAttachment.noteKind)
        let read = try #require(GeneratedImageAttachment(note: code))
        #expect(read.localFileName == "img_1.png" && read.width == 1024 && read.prompt == "A '''red''' kite\nover the sea")

        answer.content = shared
        #expect(answer.contentToShare == shared)
        #expect(AnswerFinish.forModel(shared) == "Here it is.\n\n[A picture was made here.]")
    }

    @Test func aNoteCannotPointOutsideThePictureFolder() {
        #expect(GeneratedImageAttachment(note: #"{"fileName":"../../secrets.png"}"#) == nil)
        #expect(GeneratedImageAttachment(note: "{}") == nil)
        // As Android writes it.
        let android = #"{"id":"x","fileName":"x.jpg","prompt":"A boat","width":1024,"height":1024,"aspectRatio":"1:1","model":"flux-schnell","mimeType":"image/jpeg"}"#
        #expect(GeneratedImageAttachment(note: android)?.prompt == "A boat")
    }
}

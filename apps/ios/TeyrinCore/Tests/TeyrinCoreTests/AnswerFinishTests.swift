import Foundation
import Testing
@testable import TeyrinCore

struct AnswerFinishTests {
    private func weather(_ place: String, _ day: String) -> String {
        "```teyrin-weather\n"
            + #"{"location":"\#(place)","dateLabel":"\#(day)","tempRangeC":"3–7°C","summary":"Dry","hourly":[{"time":"09:00","tempC":3,"rainPct":0,"icon":"cloud"},{"time":"12:00","tempC":6,"rainPct":5,"icon":"cloud"}]}"#
            + "\n```"
    }

    @Test func cardsGoAfterTheOpeningAndReplaceTheModelsOwn() {
        let card = weather("Durham", "Today")
        let answer = AnswerFinish.finish("Yes, go this morning.\n\n\(weather("Madeup", "Today"))\n\nTake a coat.", cards: [card], after: [])
        #expect(answer == "Yes, go this morning.\n\n\(card)\n\nTake a coat.")
        #expect(AnswerFinish.finish("Yes.", cards: [card], after: []) == "Yes.\n\n\(card)")
        #expect(AnswerFinish.finish("", cards: [card], after: []) == card)
        #expect(AnswerFinish.finish("Just words.", cards: [], after: []) == "Just words.")
    }

    @Test func aCardIsNotShownTwiceInAChat() {
        let earlier = [ChatMessage(id: "a", role: "assistant", content: "Dry.\n\n\(weather("Durham, England", "Today · Wed"))")]
        #expect(AnswerFinish.finish("Still dry.", cards: [weather("Durham, United Kingdom", "Today")], after: earlier) == "Still dry.")
        #expect(AnswerFinish.finish("Wet.", cards: [weather("Durham, United Kingdom", "Tomorrow")], after: earlier).contains("Tomorrow"))
        #expect(!AnswerFinish.forModel(earlier[0].content).contains("tempRangeC"))
    }

    @Test func theListOfChatsShowsWordsOnly() {
        #expect(AnswerFinish.preview("\(weather("Durham", "Today"))\n\n## Yes\n\n**Go** early [[cite:c1]].") == "Yes Go early.")
        #expect(AnswerFinish.preview("| Quote | Total |\n|---|---|\n| A | £5 |") == "Quote Total A £5")
        #expect(AnswerFinish.preview("Half a card ```teyrin-weather\n{\"loc") == "Half a card")
    }

    // MARK: Flowing text

    @Test func textFlowsAndCatchesUp() {
        let text = String(repeating: "word ", count: 400)
        var shown = 0, steps = 0
        while shown < text.utf8.count {
            let next = SmoothText.next(after: shown, of: text, seconds: 0.033)
            #expect(next > shown)
            shown = next
            steps += 1
        }
        #expect(SmoothText.next(after: 0, of: text, seconds: 0.033) < 500, "A burst is not dumped at once")
        #expect(steps < 120, "It catches up within a few seconds")
        #expect(SmoothText.start(of: text, shown) == text)
    }

    @Test func lettersMarksAndCardsAreNeverCutInHalf() {
        let text = "👩‍👩‍👧‍👦 é [[cite:c1]] fin\n\n\(weather("Durham", "Today"))\n\nBye"
        var shown = 0
        while shown < text.utf8.count {
            shown = SmoothText.next(after: shown, of: text, seconds: 0.008)
            let part = SmoothText.start(of: text, shown)
            #expect(text.hasPrefix(part))
            #expect(part.components(separatedBy: "[[").count == part.components(separatedBy: "]]").count)
            #expect(!part.contains("```teyrin-") || part.contains("\n```"))
        }
    }

    @Test func anUnfinishedMarkWaitsButAnUnfinishedCardShowsItIsLoading() {
        let mark = "Fine [[cite:c", card = "Fine\n\n```teyrin-chart\n{\"title\":\"Pri"
        #expect(SmoothText.next(after: 7, of: mark + "1", seconds: 0.008) == 5)
        #expect(SmoothText.next(after: 20, of: card, seconds: 0.008) == card.utf8.count)
    }
}

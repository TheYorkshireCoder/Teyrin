import Foundation
import Testing
@testable import TeyrinCore

struct ReplyTests {
    private func event(_ json: String) throws -> JSONValue {
        try JSONDecoder().decode(JSONValue.self, from: Data(#"{"runId":"r","chatEvent":\#(json)}"#.utf8))
    }

    @Test func buildsAReplyFromItsEvents() throws {
        var messages: [ChatMessage] = []
        for json in [
            #"{"type":"chat.thinking_delta","content":"Hmm"}"#,
            #"{"type":"chat.tool_progress","toolProgress":{"id":"1","toolName":"files.read","label":"Reading","status":"running","argsPreview":"{\"path\":\"a\"}"}}"#,
            #"{"type":"chat.tool_progress","toolProgress":{"id":"1","toolName":"files.read","label":"Read a","status":"completed","durationMs":4}}"#,
            #"{"type":"chat.delta","content":"Wrong"}"#, #"{"type":"chat.response_reset"}"#,
            #"{"type":"chat.delta","content":"Right"}"#,
            #"{"type":"chat.completed","usage":{"costUsd":0.01,"model":"m"}}"#,
        ] { messages = ChatStream.apply(try event(json), to: messages, conversationId: "c") ?? messages }
        #expect(messages.count == 1)
        #expect(messages[0].content == "Right")
        #expect(messages[0].thinking == "Hmm")
        #expect(messages[0].toolSteps.map(\.status) == ["completed"])
        #expect(messages[0].toolSteps[0].argsPreview != nil)
        #expect(messages[0].costUsd == 0.01)
    }

    @Test func aSummaryNeverHidesAFailure() {
        func step(_ id: String, _ name: String, _ status: String = "completed", _ path: String? = nil) -> ToolStep {
            ToolStep(id: id, name: name, label: name, status: status, argsPreview: path.map { #"{"path":"\#($0)"}"# })
        }
        #expect(ActivityText.summary([
            step("1", "code.read", "completed", "a"), step("2", "code.read", "completed", "a"),
            step("3", "code.run"), step("4", "code.run", "failed"),
        ]) == "Read 1 file, ran 2 commands (1 failed)")
    }

    @Test func readsMarkdown() {
        let blocks = MarkdownBlock.parse("""
        # Title
        One
        two

        - a
          1. b
        > q
        > r

        | A | B |
        | --- | --- |
        | 1 |
        ***
        ```swift
        # not a heading
        ```
        """)
        #expect(blocks == [
            .heading(level: 1, "Title"), .paragraph("One\ntwo"), .item(depth: 0, marker: "•", "a"),
            .item(depth: 1, marker: "1.", "b"), .quote("q\nr"), .table(header: ["A", "B"], rows: [["1", ""]]), .rule,
            .code(language: "swift", "# not a heading"),
        ])
        #expect(MarkdownBlock.parse("```\nunfinished") == [.code(language: "", "unfinished")])
    }

    @Test func onlyWebLinksOpen() {
        func links(_ text: String) -> [URL] { MarkdownBlock.inline(text).runs.compactMap(\.link) }
        #expect(links("[a](https://teyrin.app)").count == 1)
        #expect(links("[a](tel:999) [b](teyrin-pair://v1) [c](file:///etc)").isEmpty)
        #expect(String(MarkdownBlock.inline("Yes[[cite:1]].").characters) == "Yes.")
    }

    @Test func aReportHoldsOnlyWhatWasChosen() async throws {
        var reporter = ReplyReporter()
        reporter.send = { request in
            let body = try JSONDecoder().decode([String: String].self, from: request.httpBody!)
            #expect(body == ["appVersion": "1.0.0", "note": "n", "platform": "ios", "reason": "wrong", "reply": ""])
            #expect(request.value(forHTTPHeaderField: "Authorization") == nil)
            return HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
        }
        try await reporter.report(.wrong, note: " n ", reply: nil, appVersion: "1.0.0")
        reporter.send = { HTTPURLResponse(url: $0.url!, statusCode: 503, httpVersion: nil, headerFields: nil)! }
        await #expect(throws: PlainError.self) {
            try await reporter.report(.wrong, note: "", reply: nil, appVersion: "1.0.0")
        }
    }
}

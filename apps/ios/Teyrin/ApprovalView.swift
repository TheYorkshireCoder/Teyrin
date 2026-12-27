import LocalAuthentication
import SwiftUI
import TeyrinCore

/// Asks before anything that matters. What is approved is exactly what the
/// computer sent: the answer carries its digest back.
struct ApprovalCard: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var isDeciding = false
    @State private var isShowingAll = false
    let approval: Approval
    var more = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Label("Needs your approval", systemImage: "hand.raised.fill")
                    .labelStyle(CloseLabel())
                    .font(.footnote.weight(.semibold)).foregroundStyle(Color.warning)
                Spacer()
                if more > 0 { Text("\(more) more").font(.footnote).foregroundStyle(Color.muted) }
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(approval.title).font(.headline)
                if !approval.summary.isEmpty { Text(approval.summary).font(.subheadline).foregroundStyle(Color.muted) }
            }
            .exactWords()
            ApprovalFacts(approval: approval)
            if !approval.payloadText.isEmpty {
                Button("Show exactly what will be sent") { isShowingAll = true }
                    .font(.subheadline.weight(.medium)).buttonStyle(LinkButton())
            }
            if store.connection == .connected {
                VStack(spacing: 10) {
                    typeSize.sideBySide(spacing: 10) {
                        Button("Deny") { decide(.deny) }.buttonStyle(QuietButton())
                        Button("Allow once") { decide(.allowOnce) }.buttonStyle(PrimaryButton())
                    }
                    if approval.allowAlwaysPermitted, approval.expectedHeadSha?.isEmpty != false {
                        Button("Allow for this session") { decide(.allowSession) }
                            .font(.subheadline.weight(.medium)).buttonStyle(LinkButton())
                    }
                }
                .disabled(isDeciding)
            } else {
                Text("Reconnect to your computer to answer this.").font(.subheadline).foregroundStyle(Color.muted)
            }
        }
        .padding(18)
        .background(Color.surface, in: .rect(cornerRadius: 26))
        .overlay { RoundedRectangle(cornerRadius: 26).strokeBorder(Color.warning.opacity(0.5)) }
        .sheet(isPresented: $isShowingAll) { ApprovalDetail(approval: approval) }
    }

    private func decide(_ decision: ApprovalDecision) {
        isDeciding = true
        Task {
            defer { isDeciding = false }
            // Saying no never needs a face.
            if decision != .deny, store.asksForFace, store.phase == .paired {
                guard await Owner.isHere(reason: "Approve “\(approval.title)”") else { return }
            }
            await store.decide(approval, decision)
        }
    }
}

private struct ApprovalFacts: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    let approval: Approval

    var body: some View {
        if !facts.isEmpty {
            Group {
                if typeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: 10) {
                        ForEach(facts.indices, id: \.self) { index in
                            VStack(alignment: .leading, spacing: 0) { fact(facts[index]) }
                                .accessibilityElement(children: .combine)
                        }
                    }
                } else {
                    Grid(alignment: .leadingFirstTextBaseline, horizontalSpacing: 14, verticalSpacing: 6) {
                        ForEach(facts.indices, id: \.self) { index in
                            GridRow { fact(facts[index]) }.accessibilityElement(children: .combine)
                        }
                    }
                }
            }
            .font(.subheadline)
            .exactWords()
        }
    }

    @ViewBuilder private func fact(_ field: ApprovalField) -> some View {
        Text(field.label).foregroundStyle(Color.muted)
        Text(field.value).textSelection(.enabled)
    }

    private var facts: [ApprovalField] {
        var facts = approval.fields
        func add(_ label: String, _ value: String?) {
            guard let value, !value.isEmpty, !facts.contains(where: { $0.value == value }) else { return }
            facts.append(ApprovalField(label: label, value: value))
        }
        add("Going to", approval.destination)
        let scope = approval.scope
        let folder = scope?.worktreePath?.split(whereSeparator: { "/\\".contains($0) }).last.map(String.init)
        add(folder == nil ? "Workspace" : "Folder", folder ?? scope?.workspaceId)
        add("Branch", scope?.targetBranch)
        add("Target", scope?.targetOrigin)
        add("Websites", scope?.permittedDomains.joined(separator: ", "))
        add("Commit", approval.expectedHeadSha.map { String($0.prefix(12)) })
        return facts
    }
}

private struct ApprovalDetail: View {
    @Environment(\.dismiss) private var dismiss
    let approval: Approval

    var body: some View {
        NavigationStack {
            ScrollView([.vertical]) {
                VStack(alignment: .leading, spacing: 18) {
                    ApprovalFacts(approval: approval)
                    Text(approval.payloadText)
                        .font(.callout.monospaced())
                        .textSelection(.enabled)
                        .exactWords()
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                        .background(Color.codeBackground, in: .rect(cornerRadius: 12))
                }
                .padding(20)
            }
            .background(Color.canvas)
            .navigationTitle(approval.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .foregroundStyle(Color.ink)
    }
}

private extension View {
    /// What is being approved is never cut short, and a long address never
    /// gains a hyphen at the end of a line: text in no language isn't hyphenated.
    func exactWords() -> some View {
        fixedSize(horizontal: false, vertical: true)
            .typesettingLanguage(.explicit(Locale.Language(identifier: "zxx")))
    }
}

private extension DynamicTypeSize {
    /// Side by side, until the text is too large for that.
    func sideBySide(spacing: CGFloat, @ViewBuilder _ content: () -> some View) -> some View {
        let layout = isAccessibilitySize ? AnyLayout(VStackLayout(spacing: spacing)) : AnyLayout(HStackLayout(spacing: spacing))
        return layout { content() }
    }
}

/// Checks that the person holding the phone is its owner.
enum Owner {
    static func isHere(reason: String) async -> Bool {
        let context = LAContext()
        // With no passcode there is nothing to check against, and anyone could
        // turn the setting off anyway.
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil) else { return true }
        return (try? await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)) ?? false
    }
}

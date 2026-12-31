import SwiftUI
import TeyrinCore

struct ReportView: View {
    @Environment(\.dismiss) private var dismiss
    let reply: String
    @State private var reason = ReportReason.harmful
    @State private var note = ""
    @State private var includesReply = false
    @State private var isSending = false
    @State private var problem: String?
    @State private var isSent = false

    var body: some View {
        NavigationStack {
            Form {
                Section("What's wrong with it?") {
                    Picker("Reason", selection: $reason) { ForEach(ReportReason.allCases) { Text($0.label).tag($0) } }
                        .pickerStyle(.inline).labelsHidden()
                }
                Section {
                    TextField("Anything else we should know (optional)", text: $note, axis: .vertical).lineLimit(2...6)
                    Toggle("Include the reply", isOn: $includesReply)
                } footer: {
                    Text("This goes to Teyrin by email. Your name and your chat aren't included unless you add them.")
                }
                if let problem { Text(problem).foregroundStyle(Color.danger) }
            }
            .scrollContentBackground(.hidden)
            .background(Color.sidebar)
            .navigationTitle("Report this reply")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    if isSending { ProgressView() } else { Button("Send", action: send) }
                }
            }
            .alert("Thank you", isPresented: $isSent) { Button("Done") { dismiss() } } message: {
                Text("Your report has been sent.")
            }
        }
        .onChange(of: note) { note = String(note.prefix(ReplyReporter.maxNote)) }
    }

    private func send() {
        isSending = true
        problem = nil
        Task {
            defer { isSending = false }
            do {
                try await ReplyReporter().report(
                    reason, note: note, reply: includesReply ? reply : nil, appVersion: AppInfo.version
                )
                isSent = true
            } catch { problem = error.localizedDescription }
        }
    }
}

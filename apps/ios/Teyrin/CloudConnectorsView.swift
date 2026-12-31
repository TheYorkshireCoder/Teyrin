import SwiftUI
import TeyrinCore

/// The apps signed in to on the computer, and any added on this phone.
/// Google Workspace stays with the computer until Google CASA Tier 2 clears,
/// and nothing is shared from the computer before its owner says yes there.
struct CloudConnectorsView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var showAddSheet = false
    @State private var selectedKind = "github"
    @State private var displayName = "GitHub"
    @State private var endpointUrl = ""
    @State private var secretToken = ""

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text("Sending, changing and deleting always ask you first and show exactly what will happen.")
                        .font(.footnote)
                        .foregroundStyle(Color.muted)
                }
                computerSection

                if store.cloudPlanName == nil {
                    Section {
                        Text("Apps work here while your computer is off once you have a Teyrin plan.")
                            .font(.subheadline)
                            .foregroundStyle(Color.muted)
                    }
                } else {
                    let own = store.ownConnectors
                    Section(store.computerConnections == nil ? "Working without your computer" : "Added on this phone") {
                        if own.isEmpty {
                            Text(store.phase == .paired ? "Nothing here. Apps are easiest to connect on your computer." : "Nothing connected yet.")
                                .foregroundStyle(Color.muted)
                        } else {
                            ForEach(own) { conn in
                                let isGoogleGated = conn.providerKind == "google_workspace"
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(conn.displayName).font(.headline)
                                            if conn.zdrRequired {
                                                Text("Only used with Teyrin models that keep nothing")
                                                    .font(.caption)
                                                    .foregroundStyle(Color.muted)
                                            }
                                            if let ep = conn.endpointUrl, !ep.isEmpty {
                                                Text(ep)
                                                    .font(.caption2)
                                                    .foregroundStyle(Color.muted)
                                                    .lineLimit(1)
                                            }
                                        }
                                        Spacer()
                                        Toggle("Use \(conn.displayName)", isOn: Binding(
                                            get: { conn.enabled },
                                            set: { enabled in
                                                Task {
                                                    await store.saveCloudConnector(
                                                        connectorId: conn.connectorId,
                                                        providerKind: conn.providerKind,
                                                        displayName: conn.displayName,
                                                        endpointUrl: conn.endpointUrl,
                                                        secret: nil,
                                                        enabled: enabled
                                                    )
                                                }
                                            }
                                        ))
                                        .labelsHidden()
                                        .disabled(isGoogleGated && !conn.enabled)
                                    }
                                    HStack(spacing: 12) {
                                        Button("Test") {
                                            Task { await store.testCloudConnector(conn.connectorId) }
                                        }
                                        .buttonStyle(.bordered)
                                        .disabled(store.cloudConnectorBusy)

                                        Button("Remove", role: .destructive) {
                                            Task { await store.deleteCloudConnector(conn.connectorId) }
                                        }
                                        .font(.caption)
                                        .disabled(store.cloudConnectorBusy)
                                    }
                                }
                                .padding(.vertical, 4)
                            }
                        }
                        Button("Add a connection") {
                            showAddSheet = true
                        }
                        .disabled(store.cloudConnectorBusy)
                    }

                    Section("Only on your computer") {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text("Gmail and Google Calendar")
                                    .font(.subheadline.weight(.medium))
                                Spacer()
                                Text("Not yet on phones")
                                    .font(.caption)
                                    .foregroundStyle(Color.muted)
                            }
                            Text("These work through your computer until Google finishes checking Teyrin. A chat that uses them only ever uses Teyrin models that keep nothing, and stays out of Cloud Sync.")
                                .font(.caption)
                                .foregroundStyle(Color.muted)
                        }
                        .padding(.vertical, 4)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.sidebar)
            .navigationTitle("Connections")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .task {
                await store.refreshComputerConnections()
                await store.refreshCloudConnectors()
            }
            .refreshable { await store.refreshComputerConnections() }
            .sheet(isPresented: $showAddSheet) {
                NavigationStack {
                    Form {
                        Section("Service") {
                            Picker("App", selection: $selectedKind) {
                                ForEach(URLSessionCloudConnectorClient.availableCloudProviders) { item in
                                    Text(item.name).tag(item.kind)
                                }
                            }
                            .onChange(of: selectedKind) { _, next in
                                if let match = URLSessionCloudConnectorClient.availableCloudProviders.first(where: { $0.kind == next }) {
                                    displayName = match.name.components(separatedBy: " (").first ?? match.name
                                }
                            }
                            TextField("Name", text: $displayName)
                            if selectedKind == "remote_mcp" {
                                TextField("Web address of the MCP server", text: $endpointUrl)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                            }
                            SecureField(selectedKind == "remote_mcp" ? "Access token (optional)" : "Access token", text: $secretToken)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                        }
                        Section {
                            Text("Teyrin Cloud keeps this token encrypted and uses it only for this connection. Sending, changing and deleting always ask you first and show exactly what will happen.")
                                .font(.caption)
                                .foregroundStyle(Color.muted)
                            Button("Add") {
                                let slug = displayName
                                    .lowercased()
                                    .replacingOccurrences(of: "[^a-z0-9]+", with: "_", options: .regularExpression)
                                    .trimmingCharacters(in: CharacterSet(charactersIn: "_"))
                                let finalId = slug.isEmpty ? selectedKind : slug
                                let ep = selectedKind == "remote_mcp" ? endpointUrl : nil
                                let sec = secretToken.isEmpty ? nil : secretToken
                                secretToken = ""
                                endpointUrl = ""
                                showAddSheet = false
                                Task {
                                    await store.saveCloudConnector(
                                        connectorId: finalId,
                                        providerKind: selectedKind,
                                        displayName: displayName,
                                        endpointUrl: ep,
                                        secret: sec,
                                        enabled: true
                                    )
                                }
                            }
                            .disabled(
                                displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                                (selectedKind == "remote_mcp" && !endpointUrl.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("https://"))
                            )
                        }
                    }
                    .scrollContentBackground(.hidden)
                    .background(Color.sidebar)
                    .navigationTitle("Add a connection")
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Cancel") { showAddSheet = false }
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder private var computerSection: some View {
        let host = store.hostName.isEmpty ? "your computer" : store.hostName
        if let all = store.computerConnections {
            Section("On \(host)") {
                if all.canShare {
                    HStack {
                        Toggle("Use while \(host) is off", isOn: Binding(
                            get: { all.isShared },
                            set: { isOn in Task { await store.shareComputerConnections(isOn) } }
                        ))
                        .disabled(store.isSharingConnections)
                        if store.isSharingConnections { ProgressView() }
                    }
                }
                if let note = store.connectionSharingNote {
                    Text(store.isSharingConnections ? "If \(host) asks, say yes there." : note)
                        .font(.subheadline)
                        .foregroundStyle(Color.muted)
                }
                if all.connected.isEmpty {
                    Text("Nothing connected yet. On \(host), open Settings, then Connections.").foregroundStyle(Color.muted)
                }
                ForEach(all.connected) { app in
                    if all.isShared, app.whenOff == "on" || app.whenOff == "off" {
                        Toggle(isOn: Binding(
                            get: { app.whenOff == "on" },
                            set: { isOn in Task { await store.shareComputerConnections(isOn, only: app.id) } }
                        )) { label(app.name, app.whenOff == "on" ? "Works while \(host) is off" : "Only while \(host) is on") }
                            .disabled(store.isSharingConnections)
                    } else {
                        label(app.name, "Works while \(host) is on")
                    }
                }
            }
        } else if let note = store.connectionSharingNote {
            Section { Text(note).font(.subheadline).foregroundStyle(Color.muted) }
        }
    }

    private func label(_ name: String, _ note: String) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(name)
            Text(note).font(.caption).foregroundStyle(Color.muted)
        }
    }
}

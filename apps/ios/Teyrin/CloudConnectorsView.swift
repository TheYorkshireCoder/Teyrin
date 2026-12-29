import SwiftUI
import TeyrinCore

/// Opt-In Cloud Connectors management view for iOS.
/// Clearly badges every connector "Via Teyrin Cloud", enforces explicit opt-in,
/// keeps Google Workspace gated/disabled until Google CASA Tier 2 clears, and
/// never auto-uploads desktop tokens.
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
                    Text("Opt-in Cloud Connectors let Teyrin read and act on selected services while your computers are off. Desktop-only credentials are never uploaded automatically, and every write, send, or delete action requires one-tap approval showing the complete request.")
                        .font(.footnote)
                        .foregroundStyle(Color.muted)
                }

                if store.cloudPlanName == nil {
                    Section {
                        Text("Subscribe to or activate a Teyrin plan in Settings to enable opt-in Cloud Connectors.")
                            .font(.subheadline)
                            .foregroundStyle(Color.muted)
                    }
                } else {
                    Section("Enabled via Teyrin Cloud") {
                        if store.cloudConnectors.isEmpty {
                            Text("No cloud connectors added yet.")
                                .foregroundStyle(Color.muted)
                        } else {
                            ForEach(store.cloudConnectors) { conn in
                                let isGoogleGated = conn.providerKind == "google_workspace"
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(conn.displayName).font(.headline)
                                            Text(conn.zdrRequired ? "\(conn.executionBadge) · ZDR models only · Rev \(conn.revision)" : "\(conn.executionBadge) · Rev \(conn.revision)")
                                                .font(.caption)
                                                .foregroundStyle(Color.accentColor)
                                            if let ep = conn.endpointUrl, !ep.isEmpty {
                                                Text(ep)
                                                    .font(.caption2)
                                                    .foregroundStyle(Color.muted)
                                                    .lineLimit(1)
                                            }
                                        }
                                        Spacer()
                                        Toggle("", isOn: Binding(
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
                        Button("Add opt-in Cloud Connector") {
                            showAddSheet = true
                        }
                        .disabled(store.cloudConnectorBusy)
                    }

                    Section("Desktop-only (paused in Cloud)") {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text("Google Workspace (Gmail & Calendar)")
                                    .font(.subheadline.weight(.medium))
                                Spacer()
                                Text("Paused")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(Color.muted)
                            }
                            Text("Google Workspace stays desktop-only until Google CASA Tier 2 verification for Teyrin Cloud completes. Any conversation that uses Google Workspace data is permanently locked to zero-retention Teyrin models and excluded from Cloud Sync.")
                                .font(.caption)
                                .foregroundStyle(Color.muted)
                        }
                        .padding(.vertical, 4)
                    }
                }
            }
            .navigationTitle("Cloud Connectors")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .task { await store.refreshCloudConnectors() }
            .sheet(isPresented: $showAddSheet) {
                NavigationStack {
                    Form {
                        Section("Service") {
                            Picker("Provider", selection: $selectedKind) {
                                ForEach(URLSessionCloudConnectorClient.availableCloudProviders) { item in
                                    Text(item.name).tag(item.kind)
                                }
                            }
                            .onChange(of: selectedKind) { _, next in
                                if let match = URLSessionCloudConnectorClient.availableCloudProviders.first(where: { $0.kind == next }) {
                                    displayName = match.name.components(separatedBy: " (").first ?? match.name
                                }
                            }
                            TextField("Display name", text: $displayName)
                            if selectedKind == "remote_mcp" {
                                TextField("Public HTTPS MCP URL", text: $endpointUrl)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                            }
                            SecureField(selectedKind == "remote_mcp" ? "Bearer token (optional)" : "Access token", text: $secretToken)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                        }
                        Section {
                            Text("Credentials are encrypted at rest on Teyrin Cloud strictly for this connector. Write, send, and delete actions always ask for approval showing full details.")
                                .font(.caption)
                                .foregroundStyle(Color.muted)
                            Button("Enable Via Teyrin Cloud") {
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
                    .navigationTitle("Add Cloud Connector")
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
}

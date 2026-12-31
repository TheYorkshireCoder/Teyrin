import SwiftUI
import TeyrinCore

/// Unified **24/7 Cloud Briefings** and paired computer Automations screen.
/// Cloud Briefings run continuously on Teyrin Cloud even when the user's Mac is off,
/// using strictly read-only operations (weather + selected read-only connectors)
/// and delivering zero-content push alerts when a new briefing is ready.
struct AutomationsView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var editingBriefing: CloudBriefing?
    @State private var isCreatingBriefing = false
    @State private var selectedRun: CloudBriefingRun?
    @State private var runningBriefingId: String?

    var body: some View {
        NavigationStack {
            List {
                cloudBriefingsSection
                recentRunsSection
                if store.phase == .paired || store.phase == .demo {
                    desktopDailyBriefSection
                    if !store.automations.isEmpty {
                        desktopAutomationsSection
                    }
                    if !store.codingRuns.isEmpty {
                        codingRunsSection
                    }
                }
            }
            .listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(Color.sidebar)
            .navigationTitle("Briefings & Automations")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if store.hasPaidTeyrinPlan {
                        Button("New briefing", systemImage: "plus") {
                            isCreatingBriefing = true
                        }
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .refreshable {
                await store.refreshCloudBriefings(silent: false)
                if store.phase == .paired {
                    await store.loadDailyBriefAndRuns()
                }
            }
            .task {
                await store.refreshCloudBriefings(silent: true)
                if store.phase == .paired {
                    await store.loadDailyBriefAndRuns()
                }
            }
            .sheet(isPresented: $isCreatingBriefing) {
                CloudBriefingEditorSheet(existing: nil)
            }
            .sheet(item: $editingBriefing) { briefing in
                CloudBriefingEditorSheet(existing: briefing)
            }
            .sheet(item: $selectedRun) { run in
                CloudBriefingRunReaderSheet(run: run)
            }
        }
        .foregroundStyle(Color.ink)
    }

    // MARK: 24/7 Cloud Briefings

    @ViewBuilder
    private var cloudBriefingsSection: some View {
        Section {
            if !store.hasPaidTeyrinPlan {
                VStack(alignment: .leading, spacing: 6) {
                    Text("24/7 Cloud Briefings run on schedule even when your computer is asleep or turned off.")
                        .font(.subheadline)
                        .foregroundStyle(Color.muted)
                    Text("Included on Teyrin paid plans with read-only weather and connected service summaries.")
                        .font(.caption)
                        .foregroundStyle(Color.muted)
                }
                .padding(.vertical, 4)
            } else if store.cloudBriefings.isEmpty {
                VStack(alignment: .leading, spacing: 10) {
                    Text("No 24/7 Cloud Briefings scheduled yet.")
                        .font(.subheadline)
                        .foregroundStyle(Color.muted)
                    Button("Create your first Cloud Briefing") {
                        isCreatingBriefing = true
                    }
                    .buttonStyle(.borderedProminent)
                }
                .padding(.vertical, 4)
            } else {
                ForEach(store.cloudBriefings) { briefing in
                    CloudBriefingRow(
                        briefing: briefing,
                        isRunningNow: runningBriefingId == briefing.id,
                        onToggleEnabled: { nextEnabled in
                            let kind = CloudBriefingScheduleKind(rawValue: briefing.scheduleKind) ?? .daily
                            let local = briefing.effectiveLocalHourMinute
                            let req = CloudBriefingUpsertRequest(
                                title: briefing.title,
                                scheduleKind: kind,
                                hourUtc: briefing.hourUtc,
                                minuteUtc: briefing.minuteUtc,
                                localHour: local.hour,
                                localMinute: local.minute,
                                dayOfWeek: briefing.dayOfWeek,
                                timezone: briefing.timezone ?? TimeZone.current.identifier,
                                enabled: nextEnabled,
                                includeWeather: briefing.includeWeather,
                                weatherLocation: briefing.weatherLocation,
                                includeConnectorIds: briefing.includeConnectorIds,
                                promptTemplate: briefing.promptTemplate
                            )
                            Task { _ = await store.saveCloudBriefing(id: briefing.id, request: req) }
                        },
                        onRunNow: {
                            runningBriefingId = briefing.id
                            Task {
                                defer { runningBriefingId = nil }
                                if let run = await store.runCloudBriefingNow(id: briefing.id) {
                                    selectedRun = run
                                }
                            }
                        },
                        onEdit: { editingBriefing = briefing }
                    )
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        Button("Delete", role: .destructive) {
                            Task { await store.deleteCloudBriefing(id: briefing.id) }
                        }
                    }
                }
                Button("Add Cloud Briefing", systemImage: "plus.circle") {
                    isCreatingBriefing = true
                }
            }
        } header: {
            Text("24/7 Cloud Briefings")
        } footer: {
            Text("Runs on Teyrin Cloud with strictly read-only tools even when your computer is off. Push notifications never contain private content.")
        }
    }

    @ViewBuilder
    private var recentRunsSection: some View {
        if !store.cloudBriefingRuns.isEmpty {
            Section("Latest Cloud Briefing Runs") {
                ForEach(store.cloudBriefingRuns) { run in
                    Button {
                        selectedRun = run
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(run.title)
                                    .font(.body.weight(.medium))
                                    .foregroundStyle(Color.ink)
                                    .lineLimit(1)
                                Spacer(minLength: 8)
                                Text(run.createdDate.formatted(.dateTime.day().month(.abbreviated).hour().minute()))
                                    .font(.caption)
                                    .foregroundStyle(Color.muted)
                            }
                            if let badge = run.statusBadgeLabel {
                                Label(badge, systemImage: run.isFailed ? "exclamationmark.triangle.fill" : "exclamationmark.circle.fill")
                                    .font(.caption2.weight(.semibold))
                                    .foregroundStyle(run.isFailed ? Color.danger : Color.warning)
                            }
                            Text(VoiceSpeechFormatter.plainTextForSpeech(run.contentMarkdown, maxChars: 140))
                                .font(.footnote)
                                .foregroundStyle(Color.muted)
                                .lineLimit(2)
                        }
                        .padding(.vertical, 2)
                    }
                }
            }
        }
    }

    // MARK: Paired Computer Automations & Chief of Staff

    private var desktopDailyBriefSection: some View {
        Section("Computer Daily Brief") {
            if let briefing = store.chiefOfStaffBriefing {
                let presentation = briefing.formattedPresentation(
                    hasAutomations: !store.automations.isEmpty
                )
                VStack(alignment: .leading, spacing: 4) {
                    Text(presentation.headline).font(.headline)
                    if !presentation.summary.isEmpty {
                        Text(presentation.summary).font(.subheadline).foregroundStyle(Color.muted)
                    }
                }
                if let errorText = presentation.errorMessage {
                    Text(errorText).font(.caption).foregroundStyle(Color.danger)
                }
                if let mutedText = presentation.mutedStatusMessage {
                    Text(mutedText).font(.caption).foregroundStyle(Color.muted)
                }
                ForEach(briefing.sections.prefix(3), id: \.title) { section in
                    if !section.items.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(section.title).font(.caption.weight(.semibold)).foregroundStyle(Color.muted)
                            ForEach(section.items.prefix(3), id: \.self) { item in
                                Text("• \(item)").font(.subheadline)
                            }
                        }
                    }
                }
                ForEach(briefing.proposals.filter { !briefing.dismissedProposalIds.contains($0.id) }) { proposal in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(proposal.objective).font(.subheadline)
                        if proposal.status == "completed", let draft = proposal.resultSummary, !draft.isEmpty {
                            Text("Draft ready — \(draft)").font(.caption).foregroundStyle(Color.muted)
                        }
                        if let reason = proposal.blockedReason, !reason.isEmpty {
                            Text(reason).font(.caption).foregroundStyle(Color.danger)
                        }
                        if proposal.status != "completed" {
                            HStack {
                                Button("Approve") {
                                    Task { await store.approveChiefOfStaffProposal(proposal) }
                                }
                                .buttonStyle(.bordered)
                                .disabled(store.isBriefBusy || (store.phase == .paired && store.connection != .connected))
                                Button("Dismiss") {
                                    Task { await store.dismissChiefOfStaffProposal(proposal.id) }
                                }
                                .foregroundStyle(Color.muted)
                                .disabled(store.isBriefBusy || (store.phase == .paired && store.connection != .connected))
                            }
                        }
                    }
                }
            } else {
                Text("A calm snapshot of today from your paired computer.")
                    .font(.subheadline)
                    .foregroundStyle(Color.muted)
            }
            Button(store.isBriefBusy ? "Preparing…" : "Brief me from computer") {
                Task { await store.runChiefOfStaffBrief() }
            }
            .disabled(store.isBriefBusy || (store.phase == .paired && store.connection != .connected))
        }
    }

    private var desktopAutomationsSection: some View {
        Section("Computer Automations") {
            ForEach(store.automations) { automation in
                Toggle(isOn: Binding(
                    get: { automation.enabled },
                    set: { enabled in Task { await store.setAutomation(automation, enabled: enabled) } }
                )) {
                    Text(automation.name)
                    Text(automation.when)
                }
            }
        }
    }

    private var codingRunsSection: some View {
        Section("Coding runs") {
            ForEach(store.codingRuns) { run in
                HStack(alignment: .top) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(run.title).font(.subheadline).lineLimit(2)
                        Text(run.worktreeMissing ? "Folder removed — safe to discard" : run.status.replacingOccurrences(of: "_", with: " "))
                            .font(.caption)
                            .foregroundStyle(Color.muted)
                    }
                    Spacer()
                    if !run.isActivelyRunning {
                        Button("Discard", role: .destructive) {
                            Task { await store.dismissCodingRun(run.goalRunId) }
                        }
                        .font(.caption)
                    }
                }
            }
        }
    }
}

private struct CloudBriefingRow: View {
    let briefing: CloudBriefing
    let isRunningNow: Bool
    let onToggleEnabled: (Bool) -> Void
    let onRunNow: () -> Void
    let onEdit: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(briefing.title).font(.headline)
                    Text(briefing.scheduleSummary)
                        .font(.footnote)
                        .foregroundStyle(Color.muted)
                    if let pausedNotice = briefing.pausedNoticeText {
                        Label(pausedNotice, systemImage: "pause.circle.fill")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(Color.warning)
                            .fixedSize(horizontal: false, vertical: true)
                    } else if !briefing.enabled {
                        Text("Paused")
                            .font(.caption)
                            .foregroundStyle(Color.muted)
                    }
                    HStack(spacing: 8) {
                        if briefing.includeWeather {
                            Label(briefing.weatherLocation ?? "Weather", systemImage: "cloud.sun")
                                .font(.caption2)
                                .foregroundStyle(Color.muted)
                        }
                        if !briefing.includeConnectorIds.isEmpty {
                            Label("\(briefing.includeConnectorIds.count) connector\(briefing.includeConnectorIds.count == 1 ? "" : "s")", systemImage: "link")
                                .font(.caption2)
                                .foregroundStyle(Color.muted)
                        }
                    }
                }
                Spacer()
                Toggle("", isOn: Binding(get: { briefing.enabled }, set: { onToggleEnabled($0) }))
                    .labelsHidden()
            }

            HStack(spacing: 12) {
                Button {
                    onRunNow()
                } label: {
                    if isRunningNow {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.small)
                            Text("Running…")
                        }
                    } else {
                        Label("Run now", systemImage: "play.fill")
                    }
                }
                .font(.footnote.weight(.semibold))
                .buttonStyle(.borderedProminent)
                .disabled(isRunningNow)

                Button("Edit", action: onEdit)
                    .font(.footnote.weight(.medium))
                    .buttonStyle(.bordered)
            }
        }
        .padding(.vertical, 4)
    }
}

private struct CloudBriefingEditorSheet: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let existing: CloudBriefing?
    @State private var title: String
    @State private var scheduleKind: CloudBriefingScheduleKind
    @State private var localTime: Date
    @State private var dayOfWeek: Int
    @State private var enabled: Bool
    @State private var includeWeather: Bool
    @State private var weatherLocation: String
    @State private var selectedConnectorIds: Set<String>
    @State private var promptTemplate: String
    @State private var isSaving = false

    private static let weekdayLabels = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

    init(existing: CloudBriefing?) {
        self.existing = existing
        _title = State(initialValue: existing?.title ?? "Morning Briefing")
        _scheduleKind = State(initialValue: existing.flatMap { CloudBriefingScheduleKind(rawValue: $0.scheduleKind) } ?? .daily)
        let local = existing?.effectiveLocalHourMinute ?? (hour: 8, minute: 0)
        var comps = Calendar.current.dateComponents([.year, .month, .day], from: .now)
        comps.hour = local.hour
        comps.minute = local.minute
        _localTime = State(initialValue: Calendar.current.date(from: comps) ?? .now)
        _dayOfWeek = State(initialValue: existing?.dayOfWeek ?? 1)
        _enabled = State(initialValue: existing?.enabled ?? true)
        _includeWeather = State(initialValue: existing?.includeWeather ?? true)
        _weatherLocation = State(initialValue: existing?.weatherLocation ?? "")
        _selectedConnectorIds = State(initialValue: Set(existing?.includeConnectorIds ?? []))
        _promptTemplate = State(initialValue: existing?.promptTemplate ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Details") {
                    TextField("Briefing title", text: $title)
                    Toggle("Enabled", isOn: $enabled)
                }

                Section("Schedule") {
                    Picker("Frequency", selection: $scheduleKind) {
                        ForEach(CloudBriefingScheduleKind.allCases) { kind in
                            Text(kind.label).tag(kind)
                        }
                    }
                    DatePicker("Time (\(TimeZone.current.abbreviation() ?? "Local"))", selection: $localTime, displayedComponents: .hourAndMinute)
                    if scheduleKind == .weekly {
                        Picker("Day of week", selection: $dayOfWeek) {
                            ForEach(0..<7, id: \.self) { idx in
                                Text(Self.weekdayLabels[idx]).tag(idx)
                            }
                        }
                    }
                }

                Section("Weather") {
                    Toggle("Include weather forecast", isOn: $includeWeather)
                    if includeWeather {
                        TextField("Town or city (e.g. York, UK)", text: $weatherLocation)
                    }
                }

                let eligibleConnectors = store.cloudConnectors.filter {
                    $0.enabled && $0.providerKind != "google_workspace"
                }
                if !eligibleConnectors.isEmpty {
                    Section {
                        ForEach(eligibleConnectors) { connector in
                            Toggle(isOn: Binding(
                                get: { selectedConnectorIds.contains(connector.connectorId) },
                                set: { on in
                                    if on { selectedConnectorIds.insert(connector.connectorId) }
                                    else { selectedConnectorIds.remove(connector.connectorId) }
                                }
                            )) {
                                Text(connector.displayName)
                                Text("Read-only updates only")
                            }
                        }
                    } header: {
                        Text("Read-only connectors")
                    } footer: {
                        Text("Cloud Briefings only ever read calendars, mail summaries, issues, or pages — they never send messages or modify data.")
                    }
                }

                Section {
                    TextField("e.g. Highlight urgent deadlines and rain windows", text: $promptTemplate, axis: .vertical)
                        .lineLimit(2...5)
                } header: {
                    Text("Focus instructions (optional)")
                } footer: {
                    Text("Saves immediately on your phone — no computer confirmation required.")
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.sidebar)
            .navigationTitle(existing == nil ? "New Cloud Briefing" : "Edit Cloud Briefing")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(isSaving ? "Saving…" : "Save") {
                        save()
                    }
                    .disabled(isSaving || title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }

    private func save() {
        let comps = Calendar.current.dateComponents([.hour, .minute], from: localTime)
        let localHour = comps.hour ?? 8
        let localMinute = comps.minute ?? 0
        let utc = BriefingScheduleFormatter.localToUtcHourMinute(
            hour: localHour,
            minute: localMinute
        )
        let req = CloudBriefingUpsertRequest(
            title: title,
            scheduleKind: scheduleKind,
            hourUtc: utc.hourUtc,
            minuteUtc: utc.minuteUtc,
            localHour: localHour,
            localMinute: localMinute,
            dayOfWeek: scheduleKind == .weekly ? dayOfWeek : nil,
            timezone: TimeZone.current.identifier,
            enabled: enabled,
            includeWeather: includeWeather,
            weatherLocation: includeWeather ? weatherLocation : nil,
            includeConnectorIds: Array(selectedConnectorIds).sorted(),
            promptTemplate: promptTemplate
        )
        isSaving = true
        Task {
            defer { isSaving = false }
            if await store.saveCloudBriefing(id: existing?.id, request: req) != nil {
                dismiss()
            }
        }
    }
}

private struct CloudBriefingRunReaderSheet: View {
    let run: CloudBriefingRun
    @Environment(\.dismiss) private var dismiss
    @State private var isShowingExport = false

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(run.createdDate.formatted(date: .long, time: .shortened))
                        .font(.caption)
                        .foregroundStyle(Color.muted)
                    if run.isPartial {
                        Label(
                            "Partial briefing — one or more connected sources could not be read during this run.",
                            systemImage: "exclamationmark.circle.fill"
                        )
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(Color.warning)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.sunken, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    } else if run.isFailed {
                        Label(
                            "Briefing failed — none of the selected sources could be reached during this run.",
                            systemImage: "exclamationmark.triangle.fill"
                        )
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(Color.danger)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Color.sunken, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }
                    MarkdownView(text: run.contentMarkdown)
                }
                .padding(20)
                .frame(maxWidth: 720, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .background(Color.canvas)
            .navigationTitle(run.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button("Export", systemImage: "square.and.arrow.up") {
                        isShowingExport = true
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .sheet(isPresented: $isShowingExport) {
                ArtifactViewerSheet(
                    artifact: DetectedArtifact(
                        id: run.runId,
                        title: run.title,
                        markdown: run.contentMarkdown,
                        kind: .document
                    )
                )
            }
        }
    }
}

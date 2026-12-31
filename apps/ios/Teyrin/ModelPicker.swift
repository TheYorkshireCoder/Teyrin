import SwiftUI
import TeyrinCore

/// Every model on offer, folded by service, with a search and favourites.
struct ModelPicker: View {
    @Environment(AppStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    @State private var shownInFull: Set<String> = []
    /// Hundreds of models from one service are drawn a page at a time.
    private let firstFromProvider = 40

    var body: some View {
        let list = ModelChoiceList(
            models: store.models, query: search,
            favourites: store.favouriteModels, openProviders: store.openModelProviders
        )
        List {
            if !list.auto.isEmpty {
                Section { ForEach(list.auto) { row($0) } } footer: {
                    Text("Auto lets Teyrin choose a model for each message.")
                }
            }
            if !list.favourites.isEmpty {
                Section("Favourites") { ForEach(list.favourites) { row($0, detail: $0.provider) } }
            }
            ForEach(list.groups) { group in
                Section {
                    heading(group, canFold: search.allSatisfy(\.isWhitespace) && list.groups.count > 1)
                    if group.isOpen { models(in: group) }
                }
            }
        }
        .listSectionSpacing(.compact)
        .scrollContentBackground(.hidden)
        .background(Color.sidebar)
        .overlay { if list.isEmpty { ContentUnavailableView.search(text: search) } }
        .searchable(text: $search, placement: .navigationBarDrawer(displayMode: .always), prompt: "Search models")
        .autocorrectionDisabled()
        .navigationTitle("Model")
        .navigationBarTitleDisplayMode(.inline)
    }

    @ViewBuilder private func heading(_ group: ModelGroup, canFold: Bool) -> some View {
        let title = HStack {
            Text(group.provider).font(.body.weight(.semibold)).foregroundStyle(Color.ink)
            Spacer()
            Text(group.models.count == 1 ? "1 model" : "\(group.models.count) models")
                .font(.subheadline)
                .foregroundStyle(Color.muted)
            if canFold {
                Image(systemName: "chevron.down")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Color.muted)
                    .rotationEffect(.degrees(group.isOpen ? 180 : 0))
            }
        }
        .contentShape(.rect)
        if canFold {
            Button { withAnimation { store.toggleModelProvider(group.provider) } } label: { title }
                .buttonStyle(.plain)
                .accessibilityValue(group.isOpen ? "Open" : "Closed")
        } else {
            title.accessibilityElement(children: .combine)
        }
    }

    @ViewBuilder private func models(in group: ModelGroup) -> some View {
        let isFree = group.provider == ModelGroup.free
        if isFree {
            Text("No charge, but there are daily limits. The companies behind OpenRouter’s free models may keep or train on what you type, so avoid anything private.")
                .font(.footnote)
                .foregroundStyle(Color.muted)
        }
        let shown = shownInFull.contains(group.provider) ? group.models : Array(group.models.prefix(firstFromProvider))
        ForEach(shown) { row($0, detail: isFree ? $0.provider : nil) }
        if shown.count < group.models.count {
            Button("Show \(group.models.count - shown.count) more") { shownInFull.insert(group.provider) }
        }
    }

    private func row(_ model: ModelOption, detail: String? = nil) -> some View {
        let isSelected = store.selectedModel == model.value
        let isFavourite = store.favouriteModels.contains(model.value)
        let note = [detail, model.local ? "On your computer" : nil].compactMap(\.self).joined(separator: " · ")
        return HStack(spacing: 12) {
            Button {
                store.selectedModel = model.value
                dismiss()
            } label: {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(model.label).foregroundStyle(Color.ink)
                        if !note.isEmpty { Text(note).font(.footnote).foregroundStyle(Color.muted) }
                    }
                    Spacer(minLength: 8)
                    if isSelected { Image(systemName: "checkmark").foregroundStyle(Color.accentColor) }
                }
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(isSelected ? .isSelected : [])
            if !model.isAuto {
                Button {
                    store.toggleFavouriteModel(model.value)
                } label: {
                    Image(systemName: isFavourite ? "star.fill" : "star")
                        .foregroundStyle(isFavourite ? Color.accentColor : Color.muted)
                        .frame(minWidth: 32, minHeight: 32)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isFavourite ? "Remove \(model.label) from favourites" : "Add \(model.label) to favourites")
            }
        }
    }
}

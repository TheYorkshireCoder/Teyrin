import Charts
import SwiftUI
import TeyrinCore

private struct CardFrame<Content: View>: View {
    var title: String?
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let title { Text(title).font(.headline).accessibilityAddTraits(.isHeader) }
            content
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(Color.surface, in: .rect(cornerRadius: 16))
        .overlay { RoundedRectangle(cornerRadius: 16).strokeBorder(Color.line) }
    }
}

struct AnswerChartView: View {
    let card: ChartCardData

    /// The same six, in the same order, as on the computer.
    private static let colours = [
        Color(light: 0x0E8FB8, dark: 0x2F9FC8), Color(light: 0xF47230, dark: 0xE76624),
        Color(light: 0x6A4CE2, dark: 0x9887EF), Color(light: 0xF2A600, dark: 0xD28E05),
        Color(light: 0xEE7FAC, dark: 0xE24D8B), Color(light: 0x008A17, dark: 0x0AAC23),
    ]
    @ScaledMetric(relativeTo: .caption2) private var letterWidth = 6.5

    private struct Point: Identifiable {
        let id: String
        let series: Int
        /// Goes up at each gap, so a line is not drawn across it.
        let run: Int
        let label: Int
        let value: Double
    }

    private var points: [Point] {
        card.series.enumerated().flatMap { order, series in
            var run = 0
            return series.values.enumerated().compactMap { index, value -> Point? in
                guard let value else {
                    run += 1
                    return nil
                }
                return Point(id: "\(order)-\(index)", series: order, run: run, label: index, value: value)
            }
        }
    }

    var body: some View {
        CardFrame(title: card.title) {
            if card.series.count > 1 {
                FlowLayout(spacing: 14, lineSpacing: 6) {
                    ForEach(card.series.indices, id: \.self) { index in
                        HStack(spacing: 6) {
                            Circle().fill(Self.colours[index]).frame(width: 10, height: 10)
                            Text(card.series[index].name).font(.footnote)
                        }
                    }
                }
                .accessibilityHidden(true)
            }
            GeometryReader { space in chart(width: space.size.width) }.frame(height: 200)
            if let footer = card.footer {
                Text(footer).font(.footnote).foregroundStyle(Color.muted)
            }
        }
    }

    private func chart(width: Double) -> some View {
        let widest = Double(card.labels.map(\.count).max() ?? 1) * letterWidth
        let step = ChartCardData.labelStep(count: card.labels.count, widestLabel: widest, width: width - 48)
        let shownLabels = stride(from: 0, to: card.labels.count, by: step).map(String.init)
        return Chart(points) { point in
            // Labels can repeat, so each place is known by its number.
            let place = PlottableValue.value("Label", String(point.label))
            let value = PlottableValue.value("Value", point.value)
            if card.isLine {
                LineMark(x: place, y: value, series: .value("Line", "\(point.series)-\(point.run)"))
                    .foregroundStyle(Self.colours[point.series])
                PointMark(x: place, y: value)
                    .symbolSize(card.labels.count > 20 ? 8 : 28)
                    .foregroundStyle(Self.colours[point.series])
                    .accessibilityLabel(spoken(point))
                    .accessibilityValue(card.text(point.value))
            } else {
                BarMark(x: place, y: value)
                    .position(by: .value("Series", String(point.series)))
                    .cornerRadius(3)
                    .foregroundStyle(Self.colours[point.series])
                    .accessibilityLabel(spoken(point))
                    .accessibilityValue(card.text(point.value))
            }
        }
        .chartXScale(domain: card.labels.indices.map(String.init))
        .chartYScale(domain: .automatic(includesZero: !card.isLine))
        .chartXAxis {
            AxisMarks(values: shownLabels) { mark in
                AxisValueLabel(collisionResolution: .greedy) {
                    if let text = mark.as(String.self), let index = Int(text) {
                        Text(card.labels[index]).font(.caption2).foregroundStyle(Color.muted).lineLimit(1).fixedSize()
                    }
                }
            }
        }
        .chartYAxis {
            AxisMarks(position: .leading, values: .automatic(desiredCount: 5)) { mark in
                AxisGridLine().foregroundStyle(Color.line)
                AxisValueLabel {
                    if let value = mark.as(Double.self) {
                        Text(card.text(value, compact: true)).font(.caption2).foregroundStyle(Color.muted)
                    }
                }
            }
        }
    }

    private func spoken(_ point: Point) -> String {
        card.series.count > 1 ? "\(card.series[point.series].name), \(card.labels[point.label])" : card.labels[point.label]
    }
}

struct ProductCardsView: View {
    let card: ProductCardsData

    var body: some View {
        if let link = card.link, card.items.count > 1 {
            // Parts that make one set-up share a card, with what joins them between.
            CardFrame(title: card.title) {
                ForEach(card.items.indices, id: \.self) { index in
                    if index > 0 {
                        Divider()
                        Label([link, card.linkNote].compactMap(\.self).joined(separator: " · "), systemImage: "arrow.up.arrow.down")
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(Color.success)
                        Divider()
                    }
                    ProductFacts(item: card.items[index])
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 10) {
                if let title = card.title { Text(title).font(.headline).accessibilityAddTraits(.isHeader) }
                ForEach(card.items.indices, id: \.self) { index in
                    CardFrame { ProductFacts(item: card.items[index]) }
                }
                if let link = card.link {
                    Text([link, card.linkNote].compactMap(\.self).joined(separator: " · "))
                        .font(.footnote)
                        .foregroundStyle(Color.muted)
                }
            }
        }
    }
}

private struct ProductFacts: View {
    let item: ProductCardsData.Item

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let badge = item.badge { pill(badge, ink: tone.ink, paper: tone.paper) }
            Text(item.title).font(.headline)
            if let subtitle = item.subtitle { Text(subtitle).font(.subheadline).foregroundStyle(Color.muted) }
            if let price = item.price { Text(price).font(.title2.bold()) }
            if let note = item.priceNote { Text(note).font(.footnote.weight(.semibold)) }
        }
        if !item.chips.isEmpty {
            FlowLayout(spacing: 6, lineSpacing: 6) {
                ForEach(item.chips.indices, id: \.self) { pill(item.chips[$0], ink: .ink, paper: .sunken) }
            }
        }
        if !item.points.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                ForEach(item.points.indices, id: \.self) { index in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text("•").foregroundStyle(Color.muted).accessibilityHidden(true)
                        Text(item.points[index])
                    }
                    .font(.subheadline)
                }
            }
        }
        if let url = item.url, let shop = item.shop {
            Link(destination: url) {
                Text("View at \(shop)")
                    .font(.subheadline.weight(.medium))
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Color.line) }
                    .contentShape(.rect)
            }
        }
    }

    private var tone: (ink: Color, paper: Color) {
        switch item.tone {
        case "amber": (.warning, .warningPaper)
        case "red": (.danger, .dangerPaper)
        case "muted": (.muted, .sunken)
        default: (.success, .successPaper)
        }
    }

    private func pill(_ text: String, ink: Color, paper: Color) -> some View {
        Text(text)
            .font(.caption.weight(.medium))
            .foregroundStyle(ink)
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(paper, in: .capsule)
    }
}

struct PlacesCardView: View {
    let card: PlacesCardData
    @Environment(\.openURL) private var openURL

    var body: some View {
        CardFrame(title: card.title) {
            ForEach(card.places.indices, id: \.self) { index in
                let place = card.places[index]
                Button {
                    if let url = place.mapsURL { openURL(url) }
                } label: {
                    HStack(spacing: 12) {
                        Text("\(index + 1)")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(Color.onAccent)
                            .frame(width: 28, height: 28)
                            .background(Color.accentColor, in: .circle)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(place.name).fontWeight(.semibold)
                            if let description = place.description {
                                Text(description).font(.footnote).foregroundStyle(Color.muted)
                            }
                        }
                        .multilineTextAlignment(.leading)
                        Spacer(minLength: 8)
                        Text("Map").font(.subheadline.weight(.medium)).foregroundStyle(Color.accentColor)
                    }
                    .frame(minHeight: 44)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityHint("Opens in Maps")
            }
        }
    }
}

/// Lays things out along a line and starts another when it is full.
struct FlowLayout: Layout {
    var spacing: CGFloat
    var lineSpacing: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let frames = arrange(subviews, width: proposal.width ?? .infinity)
        return CGSize(width: frames.map(\.maxX).max() ?? 0, height: frames.map(\.maxY).max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (view, frame) in zip(subviews, arrange(subviews, width: bounds.width)) {
            view.place(
                at: CGPoint(x: bounds.minX + frame.minX, y: bounds.minY + frame.minY), proposal: ProposedViewSize(frame.size)
            )
        }
    }

    private func arrange(_ subviews: Subviews, width: CGFloat) -> [CGRect] {
        var x: CGFloat = 0, y: CGFloat = 0, lineHeight: CGFloat = 0
        return subviews.map { view in
            let size = view.sizeThatFits(ProposedViewSize(width: width.isFinite ? width : nil, height: nil))
            if x > 0, x + size.width > width {
                x = 0
                y += lineHeight + lineSpacing
                lineHeight = 0
            }
            defer {
                x += size.width + spacing
                lineHeight = max(lineHeight, size.height)
            }
            return CGRect(origin: CGPoint(x: x, y: y), size: size)
        }
    }
}

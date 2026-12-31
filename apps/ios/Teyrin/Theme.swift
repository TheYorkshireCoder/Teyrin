import SwiftUI

enum Theme: String, CaseIterable, Identifiable {
    case system, light, dark

    var id: String { rawValue }
    var label: String { rawValue.capitalized }
    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}

/// The desktop app's colours. `scripts/check-visual-tokens.mjs` fails if the light ones differ from it.
extension Color {
    static let canvas = Color(light: 0xFFFFFF, dark: 0x0E0F10)
    /// Behind lists of white cards, as behind the desktop's list of chats.
    static let sidebar = Color(light: 0xF7F7F8, dark: 0x0E0F10)
    static let surface = Color(light: 0xFFFFFF, dark: 0x18191B)
    static let sunken = Color(light: 0xF4F4F6, dark: 0x232528)
    static let ink = Color(light: 0x111318, dark: 0xF2F2F0)
    static let muted = Color(light: 0x4B5563, dark: 0xA2A4A8)
    static let line = Color(light: 0xE5E7EB, dark: 0x2B2D31)
    static let warning = Color(light: 0x8A5A08, dark: 0xEBC277)
    static let danger = Color(light: 0xA83232, dark: 0xF2908C)
    static let success = Color(light: 0x1D6B42, dark: 0x75D29C)
    static let warningPaper = Color(light: 0xFDF4E3, dark: 0x302715)
    static let dangerPaper = Color(light: 0xFBECEC, dark: 0x351C1C)
    static let successPaper = Color(light: 0xE7F5ED, dark: 0x182C21)
    static let codeBackground = Color(light: 0xF6F7F9, dark: 0x17181A)
    static let onAccent = Color(light: 0xFFFFFF, dark: 0x04202C)

    init(light: UInt32, dark: UInt32) {
        self.init(uiColor: UIColor { traits in
            let hex = traits.userInterfaceStyle == .dark ? dark : light
            return UIColor(
                red: CGFloat(hex >> 16 & 0xFF) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255,
                blue: CGFloat(hex & 0xFF) / 255, alpha: 1
            )
        })
    }
}

struct PrimaryButton: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.semibold))
            .frame(maxWidth: .infinity, minHeight: 50)
            .foregroundStyle(Color.onAccent)
            .background(Color.accentColor, in: .rect(cornerRadius: 14))
            .opacity(isEnabled ? (configuration.isPressed ? 0.8 : 1) : 0.4)
    }
}

struct QuietButton: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.body.weight(.medium))
            .frame(maxWidth: .infinity, minHeight: 48)
            .foregroundStyle(Color.ink)
            .background(Color.surface, in: .rect(cornerRadius: 14))
            .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Color.line) }
            .opacity(configuration.isPressed ? 0.7 : 1)
    }
}

/// Words that act as a link.
struct LinkButton: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(Color.accentColor)
            .frame(minHeight: 44)
            .contentShape(.rect)
            .opacity(configuration.isPressed ? 0.6 : 1)
    }
}

/// An icon beside words. A list spreads its own labels far apart.
struct CloseLabel: LabelStyle {
    func makeBody(configuration: Configuration) -> some View {
        HStack(spacing: 6) {
            configuration.icon
            configuration.title
        }
    }
}

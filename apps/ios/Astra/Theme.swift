import SwiftUI

// Mindify AI Frontier in SwiftUI: the tokens (generated, Tokens.swift) and the few primitives these screens need.

extension EnvironmentValues {
    @Entry var astra = AstraColors.darkFrontier
}

/// Gives everything inside the colours of the system's light or dark appearance.
struct AstraTheme<Content: View>: View {
    @Environment(\.colorScheme) private var scheme
    @ViewBuilder let content: Content

    var body: some View {
        let colors = scheme == .dark ? AstraColors.darkFrontier : .lightFrontier
        content
            .environment(\.astra, colors)
            .foregroundStyle(colors.ink)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(colors.surface)
    }
}

extension View {
    /// A type style. Sizes follow the person's text size.
    func text(_ style: AstraTextStyle) -> some View {
        // Both families set their lines at 1.2 to 1.3 of the size; the token's line height is the rest.
        let extra = max(0, style.lineHeight - style.size * 1.2)
        return font(.custom(style.font.rawValue, size: style.size, relativeTo: style.size >= 20 ? .title : .body))
            .tracking(style.tracking * style.size)
            .lineSpacing(extra)
    }
}

/// The capitals voice. VoiceOver reads the words as written, not letter by letter.
struct Capitals: View {
    let words: String
    let style: AstraTextStyle

    init(_ words: String, _ style: AstraTextStyle) {
        self.words = words
        self.style = style
    }

    var body: some View {
        Text(words.uppercased()).text(style).accessibilityLabel(words)
    }
}

/// Status: always a dot and words.
struct SpecStatus: View {
    let words: String
    let color: Color
    var dot: Color?

    var body: some View {
        HStack(spacing: 8) {
            Circle().fill(dot ?? color).frame(width: 6, height: 6)
            Capitals(words, .spec).lineLimit(1)
        }
        .foregroundStyle(color)
    }
}

struct StatusLine: View {
    let words: String
    let color: Color

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Circle().fill(color).frame(width: 6, height: 6).alignmentGuide(.firstTextBaseline) { $0.height + 2 }
            Text(words).text(.bodySm)
        }
        .foregroundStyle(color)
        .accessibilityElement(children: .combine)
    }
}

struct AstraButton: ButtonStyle {
    var primary = true
    @Environment(\.astra) private var colors

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .padding(.horizontal, 24)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: 52)
            .foregroundStyle(primary ? colors.onInvert : colors.ink)
            .background(ground(pressed: configuration.isPressed))
            .overlay { if !primary { Rectangle().strokeBorder(colors.ink, lineWidth: 2) } }
            .contentShape(Rectangle())
    }

    private func ground(pressed: Bool) -> Color {
        if primary { return pressed ? colors.inkMuted : colors.invert }
        return pressed ? colors.surfaceRaised : .clear
    }
}

struct Field: View {
    let label: String
    @Binding var value: String
    var keyboard = UIKeyboardType.default
    @FocusState private var focused: Bool
    @Environment(\.astra) private var colors

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Capitals(label, .kicker).foregroundStyle(colors.inkMuted).accessibilityHidden(true)
            TextField("", text: $value)
                .focused($focused)
                .text(.body)
                .keyboardType(keyboard)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .padding(.horizontal, 12)
                .frame(minHeight: 48)
                .background(colors.surfaceRaised, in: .rect(cornerRadius: 2))
                .overlay { RoundedRectangle(cornerRadius: 2).strokeBorder(colors.lineStrong, lineWidth: 1) }
                // The text field itself ends inside the padding; the whole box is the target.
                .contentShape(Rectangle())
                .onTapGesture { focused = true }
                .accessibilityLabel(label)
        }
    }
}

extension AstraTextStyle {
    /// Commands, branches and changed lines: the mono face at a size a phone can read.
    static let code = AstraTextStyle(font: .geistMono500, size: 13, lineHeight: 18, tracking: 0)
}

/// A box for more than one line of text, with the same edge as a field.
struct Editor: View {
    let label: String
    @Binding var value: String
    var lines = 3...8
    @FocusState private var focused: Bool
    @Environment(\.astra) private var colors

    var body: some View {
        TextField("", text: $value, axis: .vertical)
            .focused($focused)
            .lineLimit(lines)
            .text(.body)
            .padding(12)
            .frame(minHeight: 48)
            .background(colors.surfaceRaised, in: .rect(cornerRadius: 2))
            .overlay { RoundedRectangle(cornerRadius: 2).strokeBorder(colors.lineStrong, lineWidth: 1) }
            .contentShape(Rectangle())
            .onTapGesture { focused = true }
            .accessibilityLabel(label)
    }
}

struct Hairline: View {
    var color: Color?
    @Environment(\.astra) private var colors

    var body: some View {
        Rectangle().fill(color ?? colors.line).frame(height: 1)
    }
}

/// The Astra mark, in its own view box: 88 by 92 from (4, 3).
struct LogoMark: Shape {
    func path(in rect: CGRect) -> Path {
        let scale = rect.height / 92
        func at(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + (x - 4) * scale, y: rect.minY + (y - 3) * scale)
        }
        var path = Path()
        path.move(to: at(56, 6))
        path.addLine(to: at(88, 92))
        path.addLine(to: at(70, 92))
        path.addLine(to: at(52.5, 45))
        path.addCurve(to: at(8, 92), control1: at(47, 64), control2: at(34, 80))
        path.addCurve(to: at(56, 6), control1: at(30, 76), control2: at(43, 50))
        path.closeSubpath()
        return path
    }
}

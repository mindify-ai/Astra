import SwiftUI

struct RootView: View {
    let model: AstraModel

    var body: some View {
        AstraTheme {
            switch model.screen {
            case .starting:
                VStack { BrandBar { EmptyView() }; Spacer() }
            case .signIn(let working, let problem):
                SignInScreen(model: model, working: working, problem: problem)
            case .code(let signIn):
                CodeScreen(model: model, signIn: signIn)
            case .missions(let session, let view):
                MissionsScreen(session: session, view: view, signOut: model.signOut)
            }
        }
    }
}

struct BrandBar<Trailing: View>: View {
    @ViewBuilder let trailing: Trailing

    var body: some View {
        HStack {
            HStack(spacing: 12) {
                LogoMark().frame(width: 19, height: 20)
                Capitals("Astra", .label)
            }
            .accessibilityElement(children: .combine)
            Spacer()
            trailing
        }
        .frame(minHeight: 44)
        .padding(.horizontal, 16)
    }
}

/// A screen with something to say at the top and something to do at the bottom, within reach of a thumb.
struct Welcome<Actions: View>: View {
    let headline: String
    let message: String
    @ViewBuilder let actions: Actions
    @Environment(\.astra) private var colors

    var body: some View {
        VStack(spacing: 0) {
            BrandBar { EmptyView() }
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    Capitals(headline, .displaySm).accessibilityAddTraits(.isHeader)
                    Text(message).text(.lead).foregroundStyle(colors.inkMuted)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 16)
                .padding(.vertical, 24)
            }
            .defaultScrollAnchor(.bottom)
            Hairline()
            VStack(alignment: .leading, spacing: 12) { actions }
                .padding(16)
        }
    }
}

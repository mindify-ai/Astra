import AstraCore
import SwiftUI

struct SignInScreen: View {
    let model: AstraModel
    let working: Bool
    let problem: Problem?

    @State private var server = defaultServer()
    @State private var editing = false
    @State private var name = ""
    @Environment(\.astra) private var colors

    var body: some View {
        Welcome(
            headline: "Your agents, wherever you are.",
            message: "See what your agents are doing and what they need from you, from your phone."
        ) {
            if let problem {
                StatusLine(words: problem.words, color: colors.danger)
            }
            if working {
                StatusLine(words: "Signing in", color: colors.signal)
                Button { model.cancelSignIn() } label: { Capitals("Cancel", .label) }
                    .buttonStyle(AstraButton(primary: false))
            } else {
                choices
            }
        }
    }

    @ViewBuilder private var choices: some View {
        if editing {
            Field(label: "Sync server", value: $server, keyboard: .URL)
            #if DEBUG
                // Only a server started for development accepts this, and only debug builds show it.
                Field(label: "Developer name", value: $name)
                Button { model.developerSignIn(server: server, name: name) } label: { Capitals("Dev sign-in", .label) }
                    .buttonStyle(AstraButton(primary: false))
            #endif
        }
        Button { model.signIn(server: server) } label: { Capitals("Continue with Astra", .label) }
            .buttonStyle(AstraButton())
        Button { model.signInWithCode(server: server) } label: { Capitals("Use a GitHub code", .label) }
            .buttonStyle(AstraButton(primary: false))
        if !editing {
            Button { editing = true } label: {
                Capitals("Use another server", .label).frame(minHeight: 44)
            }
            .buttonStyle(.plain)
            .foregroundStyle(colors.inkMuted)
        }
    }
}

struct CodeScreen: View {
    let model: AstraModel
    let signIn: CodeSignIn
    @Environment(\.astra) private var colors
    @Environment(\.openURL) private var openURL

    var body: some View {
        Welcome(
            headline: "Type this code on GitHub.",
            message: "Come back here once GitHub says the device is connected."
        ) {
            Capitals("Your code", .kicker).foregroundStyle(colors.inkMuted)
            Text(signIn.userCode).text(.metricSm).textSelection(.enabled)
            StatusLine(words: "Waiting for GitHub", color: colors.signal)
            Button {
                if let url = URL(string: signIn.url) { openURL(url) }
            } label: {
                Capitals("Open GitHub", .label)
            }
            .buttonStyle(AstraButton())
            Button { model.cancelSignIn() } label: { Capitals("Cancel", .label) }
                .buttonStyle(AstraButton(primary: false))
        }
    }
}

import AstraCore
import SwiftUI

struct ControlChat: View {
    let model: AstraModel
    let view: WorkspaceView
    @Binding var draft: String
    @Binding var fresh: Bool
    var typing: FocusState<Bool>.Binding
    @State private var sending = false
    @State private var failed = false
    @Environment(\.astra) private var colors

    private var messages: [ControlMessage] { fresh ? [] : view.conversation }
    private var ready: Bool {
        view.canAsk && !sending && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        VStack(spacing: 0) {
            ScrollViewReader { scroll in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 16) {
                        if messages.isEmpty {
                            welcome
                        } else {
                            ForEach(messages, id: \.id) { message in
                                if message.fromMe {
                                    Text(message.body).text(.body).textSelection(.enabled)
                                        .padding(12).background(colors.signalSoft, in: .rect(cornerRadius: 16))
                                        .padding(.leading, 32).frame(maxWidth: .infinity, alignment: .trailing)
                                        .accessibilityLabel("You, \(message.body)")
                                } else {
                                    VStack(alignment: .leading, spacing: 8) {
                                        SpecStatus(words: "Commander", color: colors.signal)
                                        Text(message.body).text(.body).textSelection(.enabled)
                                    }
                                }
                            }
                            if let notice = view.controlNotice {
                                StatusLine(words: notice.words, color: colors.warning)
                            } else if messages.last?.fromMe == true {
                                Text(view.connection == .offline ? "Queued until you’re online" : "Waiting for Commander…")
                                    .text(.bodySm).foregroundStyle(colors.inkMuted)
                            }
                        }
                        Color.clear.frame(height: 1).id("bottom")
                    }.padding(16)
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: messages.last?.id, initial: true) {
                    if !messages.isEmpty { scroll.scrollTo("bottom", anchor: .bottom) }
                }
            }
            if failed {
                StatusLine(words: "Couldn’t save your question. Try again.", color: colors.danger)
            }
            if !view.canAsk {
                StatusLine(words: "Open Astra on your own computer to ask Commander.", color: colors.warning)
                    .padding(.horizontal, 16)
            }
            HStack(alignment: .bottom, spacing: 8) {
                TextField("Ask Commander", text: $draft, axis: .vertical)
                    .text(.body).lineLimit(1...5).focused(typing)
                    .frame(minHeight: 44).padding(.leading, 12)
                    .accessibilityLabel("Ask Commander")
                Button(action: send) {
                    Image(systemName: "arrow.up").font(.headline)
                        .frame(width: 44, height: 44)
                        .foregroundStyle(ready ? colors.onInvert : colors.inkMuted)
                        .background(ready ? colors.invert : colors.surfaceAlt, in: .circle)
                }
                .buttonStyle(.plain).disabled(!ready).accessibilityLabel("Send question")
            }
            .padding(6).background(colors.surfaceRaised, in: .rect(cornerRadius: 26))
            .overlay { RoundedRectangle(cornerRadius: 26).strokeBorder(colors.line) }
            .padding(12)
        }
    }

    private var welcome: some View {
        VStack(alignment: .leading, spacing: 12) {
            LogoMark().fill(colors.signal).frame(width: 30, height: 32).padding(.top, 24)
            Text("What’s happening?").text(.displaySm)
            Text(view.hasRepository ? "Ask Commander about progress, blockers or next steps." :
                "Open a project in Astra on your computer to see your missions here.")
                .text(.body).foregroundStyle(colors.inkMuted)
            ForEach(["What needs my attention?", "Summarize active missions"], id: \.self) { prompt in
                Button { draft = prompt; typing.wrappedValue = true } label: {
                    HStack {
                        Text(prompt).text(.body)
                        Spacer()
                        Image(systemName: "arrow.up.left").foregroundStyle(colors.inkMuted)
                    }
                    .padding(.horizontal, 14).frame(minHeight: 48)
                    .background(colors.surfaceRaised, in: .rect(cornerRadius: 12))
                }.buttonStyle(.plain)
            }
            if !view.active.isEmpty {
                Capitals("Active missions", .kicker).foregroundStyle(colors.inkMuted).padding(.top, 18)
                ForEach(view.active.prefix(3), id: \.id) { mission in
                    Button { model.openMission(mission.id) } label: { MissionItem(mission: mission) }
                        .buttonStyle(.plain)
                }
            }
        }
    }

    private func send() {
        guard ready else { return }
        let question = draft
        let newChat = fresh
        sending = true
        failed = false
        Task {
            if await model.askCommander(question, newChat: newChat) {
                if draft == question { draft = "" }
                fresh = false
            } else {
                failed = true
            }
            sending = false
        }
    }
}

import AstraCore
import SwiftUI

/// One mission: what its agents said and did, what they ask, and what they made. Everything the person does here
/// happens on their computer.
struct MissionScreen: View {
    let model: AstraModel
    let mission: MissionView

    @State private var draft = ""
    @State private var showing: ResultRow?
    @State private var merging: ResultRow?
    @Environment(\.astra) private var colors

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            BackBar(back: "Missions", action: model.closeMission) { EmptyView() }
            // A long thread opens at its end; a short one still starts at the top.
            GeometryReader { area in
                ScrollViewReader { scroll in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            head
                            if mission.earlier > 0 {
                                Text("\(mission.earlier) earlier messages are on your computer.")
                                    .text(.bodySm)
                                    .foregroundStyle(colors.inkMuted)
                                    .padding(.vertical, 12)
                            }
                            ForEach(mission.messages, id: \.id) { MessageItem(message: $0) }
                            ForEach(mission.results, id: \.id) { result in
                                ResultItem(
                                    result: result, base: mission.baseBranch, mayMerge: mission.mayMerge,
                                    show: { showing = result }, merge: { merging = result })
                            }
                            Color.clear.frame(height: 1).id(Self.end)
                        }
                        .padding(.horizontal, 16)
                        .frame(minHeight: area.size.height, alignment: .top)
                    }
                    .defaultScrollAnchor(.bottom)
                    .scrollDismissesKeyboard(.interactively)
                    .onChange(of: mission.messages.last?.id) {
                        withAnimation { scroll.scrollTo(Self.end, anchor: .bottom) }
                    }
                }
            }
            Hairline()
            dock
        }
        .sheet(item: $showing) { result in
            AstraTheme { ChangesScreen(model: model, result: result) }
        }
        .confirmationDialog(
            "Merge \(merging?.name ?? "the result")?", isPresented: merges, titleVisibility: .visible,
            presenting: merging
        ) { result in
            Button("Merge into \(mission.baseBranch)") { model.merge(result.id) }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("Your computer merges the branch in its copy of the repository.")
        }
    }

    private static let end = "end"

    private var merges: Binding<Bool> {
        Binding { merging != nil } set: { if !$0 { merging = nil } }
    }

    private var tone: Color {
        switch mission.tone {
        case .idle: colors.inkMuted
        case .working: colors.signal
        case .needsYou: colors.warning
        case .success: colors.success
        }
    }

    private var head: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(mission.title).text(.title).accessibilityAddTraits(.isHeader)
            SpecStatus(
                words: "\(mission.number) · \(mission.line.words)", color: tone,
                dot: mission.tone == .idle ? colors.lineStrong : nil)
            Text([mission.repository, mission.branch, mission.computer].compactMap { $0 }.joined(separator: " · "))
                .text(.code)
                .foregroundStyle(colors.inkMuted)
            ForEach(mission.agents, id: \.id) { agent in
                let name = agent.name.isEmpty ? agent.role.word : "\(agent.role.word) · \(agent.name)"
                SpecStatus(
                    words: "\(name) · \(agent.status.words)",
                    color: agent.status == .needsYou ? colors.warning : colors.inkMuted,
                    dot: dot(agent.status))
            }
        }
        .padding(.top, 8)
        .padding(.bottom, 16)
    }

    private func dot(_ status: AgentStatus) -> Color {
        switch status {
        case .working: colors.signal
        case .needsYou: colors.warning
        case .done: colors.success
        case .idle, .queued, .offline: colors.lineStrong
        }
    }

    /// What waits for the person, held over the keyboard: the computer's last word, a question, the message box.
    private var dock: some View {
        VStack(alignment: .leading, spacing: 12) {
            if model.unsaved {
                StatusLine(words: "That couldn't be saved on this iPhone. Free some space and try again.", color: colors.danger)
            }
            if let notice = mission.notice {
                StatusLine(words: notice.words, color: notice == .noAnswer ? colors.warning : colors.danger)
            }
            if let approval = mission.waiting.first {
                ApprovalItem(approval: approval, waiting: mission.waiting.count) { allow in
                    model.decide(approval.id, allow: allow)
                }
                Hairline(color: colors.lineSubtle)
            }
            if mission.maySend {
                HStack(alignment: .bottom, spacing: 8) {
                    Editor(label: "Message", value: $draft, lines: 1...5)
                    Button(action: send) {
                        Image(systemName: "arrow.up").font(.body.weight(.semibold))
                            .frame(width: 48, height: 48)
                            .foregroundStyle(colors.onInvert)
                            .background(colors.invert)
                    }
                    .buttonStyle(.plain)
                    .disabled(words.isEmpty)
                    .opacity(words.isEmpty ? 0.5 : 1)
                    .accessibilityLabel("Send")
                }
            } else {
                Text("You can watch this mission.").text(.bodySm).foregroundStyle(colors.inkMuted)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private var words: String {
        draft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func send() {
        guard !words.isEmpty else { return }
        model.send(words, to: mission.id)
        draft = ""
    }
}

extension ResultRow: @retroactive Identifiable {}

private struct MessageItem: View {
    let message: ThreadMessage
    @Environment(\.astra) private var colors

    /// The last things the agent did; the rest stay on the computer.
    private static let shown = 4

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline) {
                    Capitals(message.who.words, .kicker)
                        .foregroundStyle(message.who == .you ? colors.signal : colors.inkMuted)
                    Spacer()
                    if message.at > 0 {
                        Text(Date(timeIntervalSince1970: TimeInterval(message.at)), style: .time)
                            .text(.spec)
                            .foregroundStyle(colors.inkMuted)
                    }
                }
                if !message.body.isEmpty {
                    Text(Self.styled(message.body)).text(.body).textSelection(.enabled)
                }
                if !message.steps.isEmpty {
                    VStack(alignment: .leading, spacing: 2) {
                        if message.steps.count > Self.shown {
                            Text("\(message.steps.count - Self.shown) earlier steps").text(.code)
                        }
                        ForEach(Array(message.steps.suffix(Self.shown).enumerated()), id: \.offset) { step in
                            Text("\(step.element.verb) \(step.element.target)")
                                .text(.code).lineLimit(1).truncationMode(.middle)
                        }
                    }
                    .foregroundStyle(colors.inkMuted)
                }
                if let approval = message.approval, approval.state != .pending {
                    SpecStatus(
                        words: approval.state.words,
                        color: approval.state == .approved ? colors.success : colors.danger)
                }
            }
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            Hairline(color: colors.lineSubtle)
        }
    }

    /// Bold, italics, code and links as the agent wrote them; lines and lists stay as they are.
    private static func styled(_ words: String) -> AttributedString {
        let inline = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        return (try? AttributedString(markdown: words, options: inline)) ?? AttributedString(words)
    }
}

/// An agent's question. Approve comes first and both are as wide, as iOS asks.
private struct ApprovalItem: View {
    let approval: ApprovalRow
    let waiting: Int
    let decide: (Bool) -> Void
    @Environment(\.astra) private var colors

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            StatusLine(
                words: "\(approval.role?.word ?? "An agent") needs you" + (waiting > 1 ? " · 1 of \(waiting)" : ""),
                color: colors.warning)
            Text(approval.prompt).text(.body).lineLimit(6)
            if let command = approval.command {
                Text(command).text(.code)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(colors.surfaceSunken)
                    .textSelection(.enabled)
            }
            if approval.mayDecide {
                HStack(spacing: 8) {
                    Button { decide(true) } label: { Capitals("Approve", .label) }
                        .buttonStyle(AstraButton())
                    Button { decide(false) } label: { Capitals("Deny", .label) }
                        .buttonStyle(AstraButton(primary: false))
                }
            } else {
                Text("Only the mission's owner can answer this.").text(.bodySm).foregroundStyle(colors.inkMuted)
            }
        }
    }
}

private struct ResultItem: View {
    let result: ResultRow
    let base: String
    let mayMerge: Bool
    let show: () -> Void
    let merge: () -> Void
    @Environment(\.astra) private var colors

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline) {
                    Capitals(result.name, .label)
                    Spacer()
                    if result.reviewerPick {
                        Capitals("Reviewer's pick", .spec).foregroundStyle(colors.signal)
                    }
                }
                Text(result.size).text(.code)
                Text(result.branch).text(.code).foregroundStyle(colors.inkMuted).lineLimit(1).truncationMode(.middle)
                if let checks = result.checks.words {
                    SpecStatus(words: checks, color: checksColor)
                }
            }
            .accessibilityElement(children: .combine)
            HStack(spacing: 8) {
                Button(action: show) { Capitals("View changes", .label) }
                    .buttonStyle(AstraButton(primary: false))
                    .accessibilityLabel("View changes of \(result.name)")
                if mayMerge {
                    Button(action: merge) { Capitals("Merge", .label) }
                        .buttonStyle(AstraButton())
                        .accessibilityLabel("Merge \(result.name)")
                }
            }
        }
        .padding(16)
        .overlay { Rectangle().strokeBorder(colors.line, lineWidth: 1) }
        .padding(.vertical, 12)
    }

    private var checksColor: Color {
        switch result.checks {
        case .passed: colors.success
        case .failed: colors.danger
        case .pending, .notRun: colors.inkMuted
        }
    }
}

/// What a result changed, file by file.
private struct ChangesScreen: View {
    let model: AstraModel
    let result: ResultRow

    @State private var files: [DiffFile]?
    @Environment(\.astra) private var colors
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            BrandBar {
                Button { dismiss() } label: { Capitals("Close", .label).frame(minHeight: 44) }
                    .buttonStyle(.plain)
                    .foregroundStyle(colors.inkMuted)
            }
            .padding(.top, 12)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    VStack(alignment: .leading, spacing: 4) {
                        Capitals(result.name, .displaySm).accessibilityAddTraits(.isHeader)
                        Text(result.size).text(.code).foregroundStyle(colors.inkMuted)
                    }
                    .padding(.bottom, 16)
                    if let files {
                        if files.isEmpty {
                            Text("Nothing changed.").text(.body).foregroundStyle(colors.inkMuted)
                        }
                        ForEach(files, id: \.path) { FileChanges(file: $0) }
                    } else {
                        StatusLine(words: "Reading the changes", color: colors.signal)
                    }
                }
                .padding(16)
            }
        }
        .task { files = await model.changes(of: result.id) }
    }
}

private struct FileChanges: View {
    let file: DiffFile
    @Environment(\.astra) private var colors

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline) {
                Text(file.path).text(.code).lineLimit(2).truncationMode(.head)
                Spacer()
                Text("+\(file.additions) −\(file.deletions)").text(.code).foregroundStyle(colors.inkMuted)
            }
            .padding(.vertical, 8)
            .accessibilityElement(children: .combine)
            Hairline()
            ForEach(Array(file.lines.enumerated()), id: \.offset) { line in
                Text(mark(line.element.kind) + line.element.text)
                    .text(.code)
                    .foregroundStyle(color(line.element.kind))
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if file.more > 0 {
                Text("\(file.more) more lines on your computer.")
                    .text(.bodySm)
                    .foregroundStyle(colors.inkMuted)
                    .padding(.top, 4)
            }
        }
        .padding(.bottom, 24)
    }

    private func mark(_ kind: DiffKind) -> String {
        switch kind {
        case .context: "  "
        case .added: "+ "
        case .removed: "− "
        }
    }

    private func color(_ kind: DiffKind) -> Color {
        switch kind {
        case .context: colors.inkMuted
        case .added: colors.success
        case .removed: colors.danger
        }
    }
}

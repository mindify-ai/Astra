import AstraCore
import SwiftUI

/// Starts a mission on one of the person's computers, which picks the agents for it.
struct NewMissionScreen: View {
    let model: AstraModel

    @State private var options: StartOptions?
    @State private var goal = ""
    @State private var repository = ""
    @State private var computer = ""
    @State private var starting = false
    @State private var failed = false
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
                VStack(alignment: .leading, spacing: 16) {
                    Capitals("New mission", .displaySm).accessibilityAddTraits(.isHeader)
                    if let options {
                        if options.computers.isEmpty {
                            StatusLine(words: "No agent is connected", color: colors.warning)
                            Text("Open Astra on your computer and connect an agent there. Then you can start missions from here.")
                                .text(.body)
                                .foregroundStyle(colors.inkMuted)
                        } else {
                            form(options)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
            if let options, !options.computers.isEmpty {
                Hairline()
                VStack(alignment: .leading, spacing: 12) {
                    if failed {
                        StatusLine(words: "The mission couldn't be started. Try again.", color: colors.danger)
                    }
                    Button(action: start) { Capitals("Start mission", .label) }
                        .buttonStyle(AstraButton())
                        .disabled(!ready)
                        .opacity(ready ? 1 : 0.5)
                }
                .padding(16)
            }
        }
        .task {
            guard let found = await model.startOptions() else { return }
            options = found
            repository = found.repositories.first?.id ?? ""
            computer = found.computers.first?.id ?? ""
        }
    }

    private var ready: Bool {
        !starting && !repository.isEmpty && !computer.isEmpty
            && !goal.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    @ViewBuilder private func form(_ options: StartOptions) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Capitals("What should the agents do?", .kicker).foregroundStyle(colors.inkMuted).accessibilityHidden(true)
            Editor(label: "Goal", value: $goal)
        }
        Choice(
            label: "Repository", selected: $repository,
            choices: options.repositories.map { Pick(id: $0.id, name: $0.name) })
        Choice(
            label: "Computer", selected: $computer,
            choices: options.computers.map { Pick(id: $0.id, name: $0.name.isEmpty ? "Your computer" : $0.name) })
        Text("Your computer picks the agents and the branch. You approve what they ask and merge the result from here.")
            .text(.bodySm)
            .foregroundStyle(colors.inkMuted)
    }

    private func start() {
        starting = true
        failed = false
        Task {
            if await model.startMission(goal: goal, repository: repository, computer: computer) {
                dismiss()
            } else {
                failed = true
                starting = false
            }
        }
    }
}

private struct Pick: Identifiable {
    let id: String
    let name: String
}

/// One of a few, picked from the system's menu. With a single choice there is nothing to pick.
private struct Choice: View {
    let label: String
    @Binding var selected: String
    let choices: [Pick]
    @Environment(\.astra) private var colors

    private var name: String {
        choices.first { $0.id == selected }?.name ?? ""
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Capitals(label, .kicker).foregroundStyle(colors.inkMuted).accessibilityHidden(true)
            if choices.count > 1 {
                Menu {
                    Picker(label, selection: $selected) {
                        ForEach(choices) { Text($0.name).tag($0.id) }
                    }
                } label: {
                    HStack {
                        Text(name).text(.body).lineLimit(1)
                        Spacer()
                        Image(systemName: "chevron.up.chevron.down").font(.footnote)
                    }
                    .padding(.horizontal, 12)
                    .frame(minHeight: 48)
                    .foregroundStyle(colors.ink)
                    .background(colors.surfaceRaised, in: .rect(cornerRadius: 2))
                    .overlay { RoundedRectangle(cornerRadius: 2).strokeBorder(colors.lineStrong, lineWidth: 1) }
                }
                .accessibilityLabel("\(label): \(name)")
            } else {
                Text(name).text(.body).accessibilityLabel("\(label): \(name)")
            }
        }
    }
}

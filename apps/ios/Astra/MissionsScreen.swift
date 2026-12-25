import AstraCore
import SwiftUI

enum MissionList: String, CaseIterable {
    case active = "Active"
    case done = "Done"
    case archived = "Archived"

    var empty: String {
        switch self {
        case .active: "No mission is running. Start one here or on your computer."
        case .done: "Missions show here once they are finished or merged."
        case .archived: "Missions you archive are kept here."
        }
    }
}

struct MissionsScreen: View {
    let model: AstraModel
    let session: Session
    let view: WorkspaceView

    @State private var list = MissionList.active
    @State private var showsAccount = false
    @State private var startsMission = false
    @Environment(\.astra) private var colors

    private var missions: [MissionRow] {
        switch list {
        case .active: view.active
        case .done: view.done
        case .archived: view.archived
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            BrandBar {
                if view.connection == .offline {
                    Capitals("Offline", .spec).foregroundStyle(colors.inkMuted)
                }
                Button { showsAccount = true } label: {
                    Capitals("Account", .label).frame(minHeight: 44)
                }
                .buttonStyle(.plain)
                .foregroundStyle(colors.inkMuted)
                if view.hasRepository {
                    Button { startsMission = true } label: {
                        Image(systemName: "plus").font(.title3.weight(.medium))
                            .frame(minWidth: 44, minHeight: 44, alignment: .trailing)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("New mission")
                }
            }
            notice
            if view.hasRepository { missionLists } else { waiting }
        }
        .sheet(isPresented: $showsAccount) {
            AstraTheme { AccountScreen(session: session, signOut: model.signOut) }
        }
        .sheet(isPresented: $startsMission) {
            AstraTheme { NewMissionScreen(model: model) }
        }
    }

    /// What stands between this phone and its missions, when the person can do something about it.
    @ViewBuilder private var notice: some View {
        let words: String? =
            switch view.connection {
            case .membersOnly: "Sync is paused. This server syncs for Astra Members."
            case .signedOut: "Your sign-in ran out. Sign out under Account, then sign in again."
            case .connecting, .online, .offline: nil
            }
        if let words {
            StatusLine(words: words, color: colors.warning).padding(.horizontal, 16).padding(.bottom, 12)
        }
    }

    private var waiting: some View {
        VStack(alignment: .leading, spacing: 4) {
            StatusLine(words: "Waiting for a project", color: colors.signal)
            Text("Open one in Astra on your computer, signed in to the same account. It shows up here by itself.")
                .text(.body)
                .foregroundStyle(colors.inkMuted)
            Spacer()
        }
        .padding(16)
    }

    private var missionLists: some View {
        VStack(alignment: .leading, spacing: 16) {
            Capitals("Missions", .displaySm).accessibilityAddTraits(.isHeader)
            Segmented(selected: $list)
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    Hairline()
                    ForEach(missions, id: \.id) { mission in
                        Button { model.openMission(mission.id) } label: { MissionItem(mission: mission) }
                            .buttonStyle(.plain)
                    }
                    if missions.isEmpty {
                        Text(list.empty).text(.body).foregroundStyle(colors.inkMuted).padding(.vertical, 24)
                    }
                }
                .animation(.default, value: missions.map(\.id))
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
    }
}

private struct Segmented: View {
    @Binding var selected: MissionList
    @Environment(\.astra) private var colors

    var body: some View {
        HStack(spacing: 0) {
            ForEach(MissionList.allCases, id: \.self) { list in
                let on = list == selected
                Button { selected = list } label: {
                    Capitals(list.rawValue, .label)
                        .lineLimit(1)
                        .minimumScaleFactor(0.7)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .foregroundStyle(on ? colors.onInvert : colors.ink)
                .background(on ? colors.invert : .clear)
                .accessibilityAddTraits(on ? .isSelected : [])
            }
        }
        .clipShape(.rect(cornerRadius: 2))
        .overlay { RoundedRectangle(cornerRadius: 2).strokeBorder(colors.lineStrong, lineWidth: 1) }
    }
}

private struct MissionItem: View {
    let mission: MissionRow
    @Environment(\.astra) private var colors

    private var tone: Color {
        switch mission.tone {
        case .idle: colors.inkMuted
        case .working: colors.signal
        case .needsYou: colors.warning
        case .success: colors.success
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VStack(alignment: .leading, spacing: 2) {
                Text(mission.title).text(.body).lineLimit(1)
                SpecStatus(
                    words: "\(mission.number) · \(mission.line.words)", color: tone,
                    dot: mission.tone == .idle ? colors.lineStrong : nil)
                if let repository = mission.repository {
                    Capitals(repository, .spec).foregroundStyle(colors.inkMuted).lineLimit(1)
                }
            }
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 64, alignment: .leading)
            .contentShape(Rectangle())
            .accessibilityElement(children: .combine)
            Hairline(color: colors.lineSubtle)
        }
    }
}

private struct AccountScreen: View {
    let session: Session
    let signOut: () -> Void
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
                    Capitals("Account", .displaySm).accessibilityAddTraits(.isHeader)
                    entry("Signed in as", session.personName)
                    entry("Sync server", session.server)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
            }
            Hairline()
            VStack(alignment: .leading, spacing: 12) {
                Text("Signing out removes the missions from this iPhone. They stay on your computer and the sync server.")
                    .text(.bodySm)
                    .foregroundStyle(colors.inkMuted)
                Button {
                    dismiss()
                    signOut()
                } label: {
                    Capitals("Sign out", .label)
                }
                .buttonStyle(AstraButton(primary: false))
            }
            .padding(16)
        }
    }

    private func entry(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Capitals(label, .kicker).foregroundStyle(colors.inkMuted)
            Text(value).text(.body)
        }
        .accessibilityElement(children: .combine)
    }
}

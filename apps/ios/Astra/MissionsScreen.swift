import AstraCore
import SwiftUI

enum MissionList: String, CaseIterable {
    case active = "Active"
    case needs = "Needs you"
    case done = "Done"
    case archived = "Archived"

    var symbol: String {
        switch self {
        case .active: "bolt"
        case .needs: "bell"
        case .done: "checkmark.circle"
        case .archived: "archivebox"
        }
    }

    var empty: String {
        switch self {
        case .active: "No mission is running. Start one here or on your computer."
        case .needs: "You’re caught up. No missions need your attention."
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

    private var needs: [MissionRow] { view.active.filter { $0.tone == .needsYou } }

    private var missions: [MissionRow] {
        switch list {
        case .active: view.active
        case .needs: needs
        case .done: view.done
        case .archived: view.archived
        }
    }

    @State private var home = true
    @State private var menu = false
    @State private var draft = ""
    @State private var fresh = false
    @FocusState private var typing: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        if let mission = model.mission {
            MissionScreen(model: model, mission: mission)
        } else {
            ZStack(alignment: .leading) {
                VStack(alignment: .leading, spacing: 0) {
                    header
                    notice
                    if home {
                        ControlChat(model: model, view: view, draft: $draft, fresh: $fresh, typing: $typing)
                    } else if view.hasRepository {
                        missionLists
                    } else {
                        waiting
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                .disabled(menu)
                .accessibilityHidden(menu)
                if menu {
                    colors.scrim.ignoresSafeArea().onTapGesture { toggleMenu() }
                        .accessibilityHidden(true).transition(.opacity)
                    sidebar.transition(.move(edge: .leading))
                }
            }
            .sheet(isPresented: $showsAccount) {
                AstraTheme { AccountScreen(session: session, signOut: model.signOut) }
            }
            .sheet(isPresented: $startsMission) {
                AstraTheme { NewMissionScreen(model: model) }
            }
        }
    }

    private func toggleMenu() {
        typing = false
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { menu.toggle() }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Button(action: toggleMenu) {
                Image(systemName: "sidebar.left").frame(width: 44, height: 48).contentShape(Rectangle())
            }
            .accessibilityLabel("Open sidebar")
            Text(home ? "Mission Control" : "Missions").text(.lead).accessibilityAddTraits(.isHeader)
            Spacer()
            if view.connection == .offline {
                Capitals("Offline", .spec).foregroundStyle(colors.inkMuted)
            }
            if home && !view.conversation.isEmpty {
                Button { fresh.toggle() } label: {
                    Image(systemName: fresh ? "clock.arrow.circlepath" : "square.and.pencil")
                        .frame(width: 44, height: 48).contentShape(Rectangle())
                }
                .accessibilityLabel(fresh ? "Resume chat" : "New chat")
            } else if view.hasRepository {
                Button { startsMission = true } label: {
                    Image(systemName: "plus").frame(width: 44, height: 48).contentShape(Rectangle())
                }
                .accessibilityLabel("New mission")
            }
        }
        .buttonStyle(.plain)
        .padding(.horizontal, 8)
    }

    private var sidebar: some View {
        VStack(spacing: 0) {
            BrandBar {
                Button(action: toggleMenu) {
                    Image(systemName: "xmark").frame(width: 44, height: 44).contentShape(Rectangle())
                }.accessibilityLabel("Close sidebar")
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 4) {
                    destination("Mission Control", "bubble.left.and.bubble.right", selected: home) { home = true }
                    if view.hasRepository {
                        destination("New mission", "plus") { startsMission = true }
                    }
                    section("Missions")
                    ForEach(MissionList.allCases, id: \.self) { tab in
                        destination(tab.rawValue, tab.symbol, selected: !home && list == tab, count: tab == .needs ? needs.count : nil) {
                            list = tab
                            home = false
                        }
                    }
                    section("Open in browser")
                    ForEach(webTools(), id: \.path) { tool in
                        if let url = URL(string: session.server + tool.path) {
                            Link(destination: url) {
                                HStack {
                                    Text(tool.title).text(.body)
                                    Spacer()
                                    Image(systemName: "arrow.up.right").font(.footnote).foregroundStyle(colors.inkMuted)
                                }.padding(.horizontal, 12).frame(minHeight: 44).contentShape(Rectangle())
                            }
                        }
                    }
                }.padding(.horizontal, 12)
            }
            Hairline()
            destination("Account", "person.crop.circle") { showsAccount = true }.padding(12)
        }
        .buttonStyle(.plain)
        .frame(maxWidth: 320, maxHeight: .infinity)
        .background(colors.surface.ignoresSafeArea())
        .accessibilityAction(.escape) { toggleMenu() }
    }

    private func section(_ title: String) -> some View {
        Capitals(title, .kicker).foregroundStyle(colors.inkMuted)
            .padding(.leading, 12).padding(.top, 20).padding(.bottom, 4)
    }

    private func destination(_ title: String, _ icon: String, selected: Bool = false, count: Int? = nil,
                             action: @escaping () -> Void) -> some View {
        Button {
            toggleMenu()
            action()
        } label: {
            HStack(spacing: 12) {
                Image(systemName: icon).frame(width: 22)
                Text(title).text(.body)
                Spacer()
                if let count { Text("\(count)").text(.spec) }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 46)
            .foregroundStyle(selected ? colors.signal : colors.ink)
            .background(selected ? colors.signalSoft : .clear, in: .rect(cornerRadius: 10))
            .contentShape(Rectangle())
        }
        .accessibilityLabel(title)
        .accessibilityAddTraits(selected ? .isSelected : [])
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

struct MissionItem: View {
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

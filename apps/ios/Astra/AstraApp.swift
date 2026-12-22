import SwiftUI

@main
struct AstraApp: App {
    @State private var model = AstraModel()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView(model: model)
                .task { await model.start() }
                .onChange(of: phase) { old, new in
                    // Not `inactive`: that is only the app switcher or a call passing by.
                    if new == .active, old != .active { model.becameActive() }
                    if new == .background { model.wentToBackground() }
                }
        }
    }
}

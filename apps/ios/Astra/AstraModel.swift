import AstraCore
import AuthenticationServices
import Network
import Observation
import UIKit

/// What the app is showing.
enum Screen {
    case starting
    case signIn(working: Bool = false, problem: Problem? = nil)
    /// Waiting for the person to type this code on GitHub.
    case code(CodeSignIn)
    case missions(Session, WorkspaceView)
}

enum Problem {
    case badServer, network, denied, expired, notOffered, server, storage
}

/// The app's state. Everything slow happens in the core, off the main thread.
@MainActor
@Observable
final class AstraModel {
    private(set) var screen = Screen.starting

    @ObservationIgnored private var core: Astra?
    @ObservationIgnored private var open: Open?
    @ObservationIgnored private var signingIn: Task<Void, Never>?
    @ObservationIgnored private let browser = BrowserSession()
    @ObservationIgnored private let network = NWPathMonitor()
    @ObservationIgnored private var slept = false
    @ObservationIgnored private let sessions = SessionStore()

    private struct Open {
        let session: Session
        let workspace: Workspace
        let views: Task<Void, Never>
    }

    func start() async {
        guard core == nil else { return }
        network.pathUpdateHandler = { [weak self] path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in self?.open?.workspace.networkAvailable() }
        }
        network.start(queue: .global(qos: .utility))
        await attempt {
            self.core = try await Task.detached { try Astra(dataDir: Self.dataDirectory()) }.value
            if let session = self.sessions.read().flatMap(decodeSession(text:)) {
                try await self.open(session)
            } else {
                self.screen = .signIn()
            }
        }
    }

    /// Private to the app and left out of backups: the server has it all.
    nonisolated private static func dataDirectory() throws -> String {
        var directory = URL.applicationSupportDirectory.appending(path: "Astra")
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            var values = URLResourceValues()
            values.isExcludedFromBackup = true
            try directory.setResourceValues(values)
        } catch {
            throw AstraError.Storage(detail: error.localizedDescription)
        }
        return directory.path(percentEncoded: false)
    }

    // MARK: Signing in

    func signIn(server: String) {
        begin { core in
            let signIn = try core.beginSignIn(server: server)
            guard let callback = try await self.browser.open(signIn) else {
                self.screen = .signIn()
                return
            }
            try await self.keepAndOpen(core.finishSignIn(signIn: signIn, callback: callback.absoluteString))
        }
    }

    func signInWithCode(server: String) {
        begin { core in
            var signIn = try await core.beginCodeSignIn(server: server)
            self.screen = .code(signIn)
            while true {
                try await Task.sleep(for: .seconds(signIn.intervalSeconds))
                let progress: CodeProgress
                do {
                    progress = try await core.checkCodeSignIn(signIn: signIn)
                } catch AstraError.Network {
                    // iOS suspends the app while the browser is in front, which ends the request.
                    continue
                }
                try Task.checkCancellation()
                switch progress {
                case .waiting: break
                case .slowDown(let interval): signIn.intervalSeconds = interval
                case .signedIn(let session):
                    try await self.keepAndOpen(session)
                    return
                }
            }
        }
    }

    func developerSignIn(server: String, name: String) {
        begin { core in try await self.keepAndOpen(core.developerSignIn(server: server, name: name)) }
    }

    func cancelSignIn() {
        signingIn?.cancel()
        browser.cancel()
        screen = .signIn()
    }

    private func begin(_ work: @escaping @MainActor (Astra) async throws -> Void) {
        guard let core else { return }
        signingIn?.cancel()
        screen = .signIn(working: true)
        signingIn = Task { await attempt { try await work(core) } }
    }

    private func attempt(_ work: @MainActor () async throws -> Void) async {
        do {
            try await work()
        } catch is CancellationError {
            // Whoever cancelled it chose what to show.
        } catch {
            if !Task.isCancelled { screen = .signIn(problem: Problem(error)) }
        }
    }

    private func keepAndOpen(_ session: Session) async throws {
        try Task.checkCancellation()
        sessions.write(encodeSession(session: session))
        try await open(session)
    }

    // MARK: The workspace

    private func open(_ session: Session) async throws {
        guard let core else { return }
        let (changes, changed) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        let workspace = try await core.open(session: session, listener: Listener(changed: changed))
        screen = .missions(session, await Self.view(of: workspace))
        let views = Task { [weak self] in
            for await _ in changes {
                let view = await Self.view(of: workspace)
                if Task.isCancelled { return }
                self?.screen = .missions(session, view)
            }
        }
        open = Open(session: session, workspace: workspace, views: views)
    }

    nonisolated private static func view(of workspace: Workspace) async -> WorkspaceView {
        await Task.detached(priority: .userInitiated) { workspace.view() }.value
    }

    func wentToBackground() {
        slept = true
    }

    func becameActive() {
        guard slept else { return }
        slept = false
        open?.workspace.cameToFront()
    }

    /// Signs out and removes the workspace from this iPhone. The server keeps its copy.
    func signOut() {
        guard let core, let closing = open else { return }
        open = nil
        closing.views.cancel()
        sessions.delete()
        screen = .starting
        Task {
            await attempt {
                try await Task.detached {
                    closing.workspace.stop()
                    try core.forget(session: closing.session)
                }.value
                self.screen = .signIn()
            }
        }
    }
}

private final class Listener: WorkspaceListener {
    private let changed: AsyncStream<Void>.Continuation

    init(changed: AsyncStream<Void>.Continuation) {
        self.changed = changed
    }

    func workspaceChanged() {
        changed.yield()
    }
}

/// The system's sign-in browser. Only this app hears its callback, whoever else claims the scheme.
@MainActor
private final class BrowserSession: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?

    /// The address the browser came back with, or nil when the person closed it.
    func open(_ signIn: BrowserSignIn) async throws -> URL? {
        guard let url = URL(string: signIn.url) else { throw AstraError.BadServer }
        defer { session = nil }
        return try await withCheckedThrowingContinuation { done in
            let session = ASWebAuthenticationSession(
                url: url, callback: .customScheme(signIn.callbackScheme)
            ) { callback, error in
                if let callback {
                    done.resume(returning: callback)
                } else if (error as? ASWebAuthenticationSessionError)?.code == .canceledLogin {
                    done.resume(returning: nil)
                } else {
                    done.resume(throwing: error ?? AstraError.Expired)
                }
            }
            session.presentationContextProvider = self
            self.session = session
            session.start()
        }
    }

    func cancel() {
        session?.cancel()
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        return scenes.first { $0.activationState == .foregroundActive }?.keyWindow ?? ASPresentationAnchor()
    }
}

extension Problem {
    init(_ error: Error) {
        self =
            switch error as? AstraError {
            case .BadServer: .badServer
            case .Network: .network
            case .Denied: .denied
            case .Expired: .expired
            case .NotOffered: .notOffered
            case .Storage: .storage
            case .Server, nil: .server
            }
    }
}

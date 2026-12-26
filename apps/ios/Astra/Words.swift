import AstraCore

extension MissionLine {
    /// The words under a mission's title, the same as every other Astra client's.
    var words: String {
        switch self {
        case .agentNeedsYou(let role): "\(role.word) needs you"
        case .pickResult: "Pick a result"
        case .status(let status):
            switch status {
            case .draft: "Draft"
            case .working: "Working"
            case .needsYou: "Needs you"
            case .done: "Done"
            case .merged: "Merged"
            }
        }
    }
}

extension Role {
    var word: String {
        switch self {
        case .planner: "Planner"
        case .builder: "Builder"
        case .tester: "Tester"
        case .reviewer: "Reviewer"
        case .writer: "Writer"
        }
    }
}

extension Problem {
    /// What went wrong, and what to do about it.
    var words: String {
        switch self {
        case .badServer: "That isn't a server address. It looks like sync.example.com."
        case .network: "The sync server can't be reached. Check your connection and try again."
        case .denied: "The sign-in was refused. Try again if you didn't mean to."
        case .expired: "The sign-in expired. Start again."
        case .notOffered: "This server doesn't offer that way to sign in. Try the other one."
        case .server: "The sync server answered with an error. Try again in a moment."
        case .storage: "Astra can't store its data on this iPhone. Free some space and try again."
        }
    }
}

extension Who {
    /// Who wrote a message, as the thread names them.
    var words: String {
        switch self {
        case .you: "You"
        case .person(let name): name.isEmpty ? "Someone" : name
        case .agent(let role, let name): name.isEmpty ? role.word : "\(role.word) · \(name)"
        case .astra: "Astra"
        }
    }
}

extension AgentStatus {
    var words: String {
        switch self {
        case .idle: "Idle"
        case .queued: "Queued"
        case .working: "Working"
        case .needsYou: "Needs you"
        case .done: "Done"
        case .offline: "Offline"
        }
    }
}

extension ApprovalState {
    var words: String {
        switch self {
        case .pending: "Waiting for an answer"
        case .approved: "Approved"
        case .denied: "Denied"
        }
    }
}

extension Checks {
    /// Nil when the mission has no checks: there is nothing to say.
    var words: String? {
        switch self {
        case .passed: "Checks passed"
        case .failed: "Checks failed"
        case .pending: "Checks running"
        case .notRun: nil
        }
    }
}

extension Notice {
    var words: String {
        switch self {
        case .noAnswer:
            "Your computer hasn't answered yet. It carries on as soon as Astra is open and online there."
        case .refused(let detail):
            detail.isEmpty ? "Your computer couldn't do that." : "Your computer couldn't do that: \(detail)"
        }
    }
}

extension ResultRow {
    /// `Result A` when builders raced, else just `Result`.
    var name: String {
        label.isEmpty ? "Result" : "Result \(label)"
    }

    /// `2 files · +38 −6`.
    var size: String {
        "\(files) \(files == 1 ? "file" : "files") · +\(additions) −\(deletions)"
    }
}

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
    fileprivate var word: String {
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

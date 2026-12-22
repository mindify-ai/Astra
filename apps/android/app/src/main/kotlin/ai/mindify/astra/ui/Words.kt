package ai.mindify.astra.ui

import ai.mindify.astra.Problem
import ai.mindify.astra.core.MissionLine
import ai.mindify.astra.core.MissionStatus
import ai.mindify.astra.core.Role

/** The words under a mission's title, the same as every other Astra client's. */
fun MissionLine.words(): String = when (this) {
    is MissionLine.AgentNeedsYou -> "${role.word()} needs you"
    is MissionLine.PickResult -> "Pick a result"
    is MissionLine.Status -> when (status) {
        MissionStatus.DRAFT -> "Draft"
        MissionStatus.WORKING -> "Working"
        MissionStatus.NEEDS_YOU -> "Needs you"
        MissionStatus.DONE -> "Done"
        MissionStatus.MERGED -> "Merged"
    }
}

private fun Role.word() = when (this) {
    Role.PLANNER -> "Planner"
    Role.BUILDER -> "Builder"
    Role.TESTER -> "Tester"
    Role.REVIEWER -> "Reviewer"
    Role.WRITER -> "Writer"
}

/** What went wrong, and what to do about it. */
fun Problem.words(): String = when (this) {
    Problem.BadServer -> "That isn't a server address. It looks like sync.example.com."
    Problem.Network -> "The sync server can't be reached. Check your connection and try again."
    Problem.Denied -> "The sign-in was refused. Try again if you didn't mean to."
    Problem.Expired -> "The sign-in expired. Start again."
    Problem.NotOffered -> "This server doesn't offer that way to sign in. Try the other one."
    Problem.Server -> "The sync server answered with an error. Try again in a moment."
    Problem.Storage -> "Astra can't store its data on this phone. Free some space and try again."
    Problem.NoBrowser -> "There is no browser to sign in with. Install one, or use a GitHub code."
}

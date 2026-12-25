package ai.mindify.astra.ui

import ai.mindify.astra.Problem
import ai.mindify.astra.core.AgentStatus
import ai.mindify.astra.core.ApprovalState
import ai.mindify.astra.core.Checks
import ai.mindify.astra.core.MissionLine
import ai.mindify.astra.core.MissionStatus
import ai.mindify.astra.core.Notice
import ai.mindify.astra.core.ResultRow
import ai.mindify.astra.core.Role
import ai.mindify.astra.core.Who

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

fun Role.word() = when (this) {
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

/** Who wrote a message, as the thread names them. */
fun Who.words(): String = when (this) {
    is Who.You -> "You"
    is Who.Person -> name.ifEmpty { "Someone" }
    is Who.Agent -> if (name.isEmpty()) role.word() else "${role.word()} · $name"
    is Who.Astra -> "Astra"
}

fun AgentStatus.words(): String = when (this) {
    AgentStatus.IDLE -> "Idle"
    AgentStatus.QUEUED -> "Queued"
    AgentStatus.WORKING -> "Working"
    AgentStatus.NEEDS_YOU -> "Needs you"
    AgentStatus.DONE -> "Done"
    AgentStatus.OFFLINE -> "Offline"
}

fun ApprovalState.words(): String = when (this) {
    ApprovalState.PENDING -> "Waiting for an answer"
    ApprovalState.APPROVED -> "Approved"
    ApprovalState.DENIED -> "Denied"
}

/** Null when the mission has no checks: there is nothing to say. */
fun Checks.words(): String? = when (this) {
    Checks.PASSED -> "Checks passed"
    Checks.FAILED -> "Checks failed"
    Checks.PENDING -> "Checks running"
    Checks.NOT_RUN -> null
}

fun Notice.words(): String = when (this) {
    is Notice.NoAnswer ->
        "Your computer hasn't answered yet. It carries on as soon as Astra is open and online there."
    is Notice.Refused ->
        if (detail.isEmpty()) "Your computer couldn't do that." else "Your computer couldn't do that: $detail"
}

/** `Result A` when builders raced, else just `Result`. */
fun ResultRow.name(): String = if (label.isEmpty()) "Result" else "Result $label"

/** `2 files · +38 −6`. */
fun ResultRow.size(): String = "$files ${if (files == 1u) "file" else "files"} · +$additions −$deletions"

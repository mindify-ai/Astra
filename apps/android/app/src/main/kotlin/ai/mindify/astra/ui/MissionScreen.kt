package ai.mindify.astra.ui

import ai.mindify.astra.AstraModel
import ai.mindify.astra.core.AgentStatus
import ai.mindify.astra.core.ApprovalRow
import ai.mindify.astra.core.ApprovalState
import ai.mindify.astra.core.Checks
import ai.mindify.astra.core.DiffFile
import ai.mindify.astra.core.DiffKind
import ai.mindify.astra.core.MissionView
import ai.mindify.astra.core.Notice
import ai.mindify.astra.core.ResultRow
import ai.mindify.astra.core.ThreadMessage
import ai.mindify.astra.core.Tone
import ai.mindify.astra.core.Who
import android.text.format.DateFormat
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.text.BasicText
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import java.util.Date

/**
 * One mission: what its agents said and did, what they ask, and what they made. Everything the person does here
 * happens on their computer.
 */
@Composable
fun MissionScreen(model: AstraModel, mission: MissionView, unsaved: Boolean) {
    val colors = LocalColors.current
    var showing by remember { mutableStateOf<ResultRow?>(null) }
    var merging by remember { mutableStateOf<ResultRow?>(null) }
    val shown = showing
    if (shown != null) {
        BackHandler { showing = null }
        ChangesScreen(model, shown, onClose = { showing = null })
        return
    }
    BackHandler(onBack = model::closeMission)
    Column(Modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().height(64.dp).padding(horizontal = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) { TextButton("Back", model::closeMission) }
        val list = rememberLazyListState()
        val rows = 1 + (if (mission.earlier > 0u) 1 else 0) + mission.messages.size + mission.results.size
        // What was just said or made is what the person came for.
        LaunchedEffect(mission.messages.lastOrNull()?.id, mission.results.size) { list.scrollToItem(rows - 1) }
        LazyColumn(Modifier.weight(1f), list, PaddingValues(horizontal = 16.dp)) {
            item(key = "head") { Head(mission) }
            if (mission.earlier > 0u) {
                item(key = "earlier") {
                    Text(
                        "${mission.earlier} earlier messages are on your computer.",
                        AstraTextStyle.BodySm,
                        Modifier.padding(vertical = 12.dp),
                        colors.inkMuted,
                    )
                }
            }
            items(mission.messages, key = { "message ${it.id}" }) { MessageItem(it) }
            items(mission.results, key = { "result ${it.id}" }) { result ->
                ResultItem(result, mission.mayMerge, onShow = { showing = result }, onMerge = { merging = result })
            }
        }
        Hairline()
        Dock(model, mission, unsaved)
    }
    merging?.let { result ->
        Dialog(onDismissRequest = { merging = null }) {
            Column(
                Modifier.fillMaxWidth().background(colors.surfaceOverlay).border(1.dp, colors.line).padding(24.dp),
                Arrangement.spacedBy(12.dp),
            ) {
                Text("Merge ${result.name()}?", AstraTextStyle.Title, Modifier.semantics { heading() })
                Text(
                    "Your computer merges the branch in its copy of the repository.",
                    AstraTextStyle.Body,
                    color = colors.inkMuted,
                )
                Button(
                    "Merge into ${mission.baseBranch}",
                    {
                        model.merge(result.id)
                        merging = null
                    },
                    Modifier.fillMaxWidth(),
                )
                Button("Cancel", { merging = null }, Modifier.fillMaxWidth(), primary = false)
            }
        }
    }
}

@Composable
private fun Head(mission: MissionView) {
    val colors = LocalColors.current
    val tone = mission.tone.color()
    Column(Modifier.padding(top = 8.dp, bottom = 16.dp), Arrangement.spacedBy(8.dp)) {
        Text(mission.title, AstraTextStyle.Title, Modifier.semantics { heading() })
        SpecStatus(
            "${mission.number} · ${mission.line.words()}",
            tone,
            if (mission.tone == Tone.IDLE) colors.lineStrong else tone,
        )
        Code(
            listOfNotNull(mission.repository, mission.branch, mission.computer).joinToString(" · "),
            color = colors.inkMuted,
        )
        for (agent in mission.agents) {
            val name = if (agent.name.isEmpty()) agent.role.word() else "${agent.role.word()} · ${agent.name}"
            SpecStatus(
                "$name · ${agent.status.words()}",
                if (agent.status == AgentStatus.NEEDS_YOU) colors.warning else colors.inkMuted,
                when (agent.status) {
                    AgentStatus.WORKING -> colors.signal
                    AgentStatus.NEEDS_YOU -> colors.warning
                    AgentStatus.DONE -> colors.success
                    AgentStatus.IDLE, AgentStatus.QUEUED, AgentStatus.OFFLINE -> colors.lineStrong
                },
            )
        }
    }
}

/** The last things an agent did; the rest stay on the computer. */
private const val STEPS = 4

@Composable
private fun MessageItem(message: ThreadMessage) {
    val colors = LocalColors.current
    val context = LocalContext.current
    Column {
        Column(
            Modifier.fillMaxWidth().padding(vertical = 12.dp).semantics(mergeDescendants = true) {},
            Arrangement.spacedBy(6.dp),
        ) {
            Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween) {
                Capitals(
                    message.who.words(),
                    AstraTextStyle.Kicker,
                    color = if (message.who is Who.You) colors.signal else colors.inkMuted,
                )
                if (message.at > 0) {
                    val time = remember(message.at) { DateFormat.getTimeFormat(context).format(Date(message.at * 1000)) }
                    Text(time, AstraTextStyle.Spec, color = colors.inkMuted)
                }
            }
            if (message.body.isNotEmpty()) {
                BasicText(remember(message.body) { styled(message.body) }, style = AstraTextStyle.Body.style(colors.ink))
            }
            if (message.steps.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    if (message.steps.size > STEPS) {
                        Code("${message.steps.size - STEPS} earlier steps", color = colors.inkMuted)
                    }
                    for (step in message.steps.takeLast(STEPS)) {
                        Code("${step.verb} ${step.target}", color = colors.inkMuted, maxLines = 1)
                    }
                }
            }
            message.approval?.takeIf { it.state != ApprovalState.PENDING }?.let {
                SpecStatus(it.state.words(), if (it.state == ApprovalState.APPROVED) colors.success else colors.danger)
            }
        }
        Hairline(color = colors.lineSubtle)
    }
}

/** Bold and code as the agent wrote them; everything else stays as it is. */
private fun styled(words: String): AnnotatedString = buildAnnotatedString {
    var at = 0
    while (at < words.length) {
        val mark = when {
            words.startsWith("**", at) -> "**"
            words[at] == '`' -> "`"
            else -> null
        }
        val end = if (mark == null) -1 else words.indexOf(mark, at + mark.length)
        val inner = if (mark == null || end < 0) "" else words.substring(at + mark.length, end)
        if (mark == null || inner.isEmpty() || '\n' in inner) {
            append(words[at])
            at += 1
            continue
        }
        withStyle(if (mark == "`") codeSpan else SpanStyle(fontWeight = FontWeight.W600)) { append(inner) }
        at = end + mark.length
    }
}

/** What waits for the person, held over the keyboard: the computer's last word, a question, the message box. */
@Composable
private fun Dock(model: AstraModel, mission: MissionView, unsaved: Boolean) {
    val colors = LocalColors.current
    var draft by rememberSaveable(mission.id) { mutableStateOf("") }
    val words = draft.trim()
    Column(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), Arrangement.spacedBy(12.dp)) {
        if (unsaved) {
            Status("That couldn't be saved on this phone. Free some space and try again.", colors.danger)
        }
        mission.notice?.let { Status(it.words(), if (it is Notice.NoAnswer) colors.warning else colors.danger) }
        mission.waiting.firstOrNull()?.let { approval ->
            ApprovalItem(approval, mission.waiting.size) { allow -> model.decide(approval.id, allow) }
            Hairline(color = colors.lineSubtle)
        }
        if (mission.maySend) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Bottom) {
                Editor("Message", draft, { draft = it }, Modifier.weight(1f), minLines = 1, maxLines = 5)
                SendButton(enabled = words.isNotEmpty()) {
                    model.send(words, mission.id)
                    draft = ""
                }
            }
        } else {
            Text("You can watch this mission.", AstraTextStyle.BodySm, color = colors.inkMuted)
        }
    }
}

@Composable
private fun SendButton(enabled: Boolean, onClick: () -> Unit) {
    val colors = LocalColors.current
    Box(
        Modifier
            .size(48.dp)
            .background(if (enabled) colors.invert else colors.lineStrong)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = "Send" },
        Alignment.Center,
    ) {
        Canvas(Modifier.size(16.dp)) {
            val stroke = 2.dp.toPx()
            val top = Offset(size.width / 2, 0f)
            drawLine(colors.onInvert, Offset(size.width / 2, size.height), top, stroke)
            drawLine(colors.onInvert, top, Offset(0f, size.height / 2), stroke)
            drawLine(colors.onInvert, top, Offset(size.width, size.height / 2), stroke)
        }
    }
}

/** An agent's question. Deny, then Approve at the trailing edge, as Android asks. */
@Composable
private fun ApprovalItem(approval: ApprovalRow, waiting: Int, decide: (Boolean) -> Unit) {
    val colors = LocalColors.current
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Status(
            "${approval.role?.word() ?: "An agent"} needs you" + if (waiting > 1) " · 1 of $waiting" else "",
            colors.warning,
        )
        Text(approval.prompt, AstraTextStyle.Body, maxLines = 6)
        approval.command?.let {
            Code(it, Modifier.fillMaxWidth().background(colors.surfaceSunken).padding(8.dp))
        }
        if (approval.mayDecide) {
            Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp, Alignment.End)) {
                Button("Deny", { decide(false) }, primary = false)
                Button("Approve", { decide(true) })
            }
        } else {
            Text("Only the mission's owner can answer this.", AstraTextStyle.BodySm, color = colors.inkMuted)
        }
    }
}

@Composable
private fun ResultItem(result: ResultRow, mayMerge: Boolean, onShow: () -> Unit, onMerge: () -> Unit) {
    val colors = LocalColors.current
    Column(
        Modifier.padding(vertical = 12.dp).fillMaxWidth().border(1.dp, colors.line).padding(16.dp),
        Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.semantics(mergeDescendants = true) {}, Arrangement.spacedBy(4.dp)) {
            Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween) {
                Capitals(result.name(), AstraTextStyle.Label)
                if (result.reviewerPick) Capitals("Reviewer's pick", AstraTextStyle.Spec, color = colors.signal)
            }
            Code(result.size())
            Code(result.branch, color = colors.inkMuted, maxLines = 1)
            result.checks.words()?.let {
                SpecStatus(
                    it,
                    when (result.checks) {
                        Checks.PASSED -> colors.success
                        Checks.FAILED -> colors.danger
                        Checks.PENDING, Checks.NOT_RUN -> colors.inkMuted
                    },
                )
            }
        }
        Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(8.dp, Alignment.End)) {
            Button("View changes", onShow, primary = false, description = "View changes of ${result.name()}")
            if (mayMerge) Button("Merge", onMerge, description = "Merge ${result.name()}")
        }
    }
}

/** What a result changed, file by file. */
@Composable
private fun ChangesScreen(model: AstraModel, result: ResultRow, onClose: () -> Unit) {
    val colors = LocalColors.current
    val files by produceState<List<DiffFile>?>(null, result.id) { value = model.changes(result.id) }
    Column(Modifier.fillMaxSize()) {
        BrandBar { TextButton("Close", onClose) }
        LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(16.dp)) {
            item {
                Column(Modifier.padding(bottom = 16.dp), Arrangement.spacedBy(4.dp)) {
                    Capitals(result.name(), AstraTextStyle.DisplaySm, Modifier.semantics { heading() })
                    Code(result.size(), color = colors.inkMuted)
                }
            }
            val found = files
            if (found == null) {
                item { Status("Reading the changes", colors.signal) }
            } else if (found.isEmpty()) {
                item { Text("Nothing changed.", AstraTextStyle.Body, color = colors.inkMuted) }
            } else {
                for (file in found) {
                    item {
                        Column {
                            Row(
                                Modifier.fillMaxWidth().padding(vertical = 8.dp).semantics(mergeDescendants = true) {},
                                Arrangement.spacedBy(12.dp),
                            ) {
                                Code(file.path, Modifier.weight(1f), maxLines = 2)
                                Code("+${file.additions} −${file.deletions}", color = colors.inkMuted)
                            }
                            Hairline()
                        }
                    }
                    items(file.lines) { line ->
                        Code(
                            when (line.kind) {
                                DiffKind.CONTEXT -> "  "
                                DiffKind.ADDED -> "+ "
                                DiffKind.REMOVED -> "− "
                            } + line.text,
                            Modifier.fillMaxWidth(),
                            line.kind.color(colors),
                        )
                    }
                    item {
                        if (file.more > 0u) {
                            Text(
                                "${file.more} more lines on your computer.",
                                AstraTextStyle.BodySm,
                                Modifier.padding(top = 4.dp),
                                colors.inkMuted,
                            )
                        }
                        Spacer(Modifier.height(24.dp))
                    }
                }
            }
        }
    }
}

private fun DiffKind.color(colors: AstraColors): Color = when (this) {
    DiffKind.CONTEXT -> colors.inkMuted
    DiffKind.ADDED -> colors.success
    DiffKind.REMOVED -> colors.danger
}

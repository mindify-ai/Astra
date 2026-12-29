package ai.mindify.astra.ui

import ai.mindify.astra.AstraModel
import ai.mindify.astra.core.WorkspaceView
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

@Composable
fun ControlChat(
    model: AstraModel,
    view: WorkspaceView,
    draft: String,
    change: (String) -> Unit,
    fresh: Boolean,
    resume: () -> Unit,
) {
    val colors = LocalColors.current
    val scope = rememberCoroutineScope()
    val field = remember { FocusRequester() }
    var sending by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val ready = view.canAsk && draft.isNotBlank() && !sending
    val messages = if (fresh) emptyList() else view.conversation
    val list = rememberLazyListState()
    LaunchedEffect(messages.lastOrNull()?.id) { list.scrollToItem(messages.size) }
    Column(Modifier.fillMaxSize()) {
        LazyColumn(
            Modifier.weight(1f).fillMaxWidth(),
            state = list,
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
        ) {
            if (messages.isEmpty()) {
                item {
                    Column(Modifier.padding(top = 24.dp), Arrangement.spacedBy(12.dp)) {
                        LogoMark()
                        Text("What’s happening?", AstraTextStyle.DisplaySm)
                        Text(
                            if (view.hasRepository) "Ask Commander about progress, blockers or next steps."
                            else "Open a project in Astra on your computer to see your missions here.",
                            AstraTextStyle.Body,
                            color = colors.inkMuted,
                        )
                        for (prompt in listOf("What needs my attention?", "Summarize active missions")) {
                            Row(
                                Modifier.fillMaxWidth().heightIn(min = 48.dp)
                                    .background(colors.surfaceRaised, RoundedCornerShape(12.dp))
                                    .clickable(role = Role.Button) { change(prompt); field.requestFocus() }
                                    .padding(horizontal = 14.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(prompt, AstraTextStyle.Body, Modifier.weight(1f))
                                Text("↖", AstraTextStyle.Body, color = colors.inkMuted)
                            }
                        }
                    }
                }
                if (view.active.isNotEmpty()) {
                    item { Capitals("Active missions", AstraTextStyle.Kicker, Modifier.padding(top = 18.dp), colors.inkMuted) }
                    items(view.active.take(3), key = { it.id }) { MissionItem(it, Modifier, model::openMission) }
                }
            } else {
                items(messages, key = { it.id }) { message ->
                    if (message.fromMe) {
                        Box(Modifier.fillMaxWidth().padding(start = 32.dp), Alignment.CenterEnd) {
                            SelectionContainer {
                                Text(
                                    message.body,
                                    AstraTextStyle.Body,
                                    Modifier.background(colors.signalSoft, RoundedCornerShape(16.dp)).padding(12.dp),
                                )
                            }
                        }
                    } else {
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            SpecStatus("Commander", colors.signal)
                            SelectionContainer { Text(message.body, AstraTextStyle.Body) }
                        }
                    }
                }
                item {
                    val notice = view.controlNotice
                    if (notice != null) Status(notice.words(), colors.warning)
                    else if (messages.last().fromMe) {
                        Text(
                            if (view.connection == ai.mindify.astra.core.Connection.OFFLINE) "Queued until you’re online"
                            else "Waiting for Commander…",
                            AstraTextStyle.BodySm,
                            color = colors.inkMuted,
                        )
                    }
                }
            }
        }
        if (failed) Status("Couldn’t save your question. Try again.", colors.danger, Modifier.padding(horizontal = 16.dp))
        if (!view.canAsk) {
            Status("Open Astra on your own computer to ask Commander.", colors.warning, Modifier.padding(horizontal = 16.dp))
        }
        val shape = RoundedCornerShape(28.dp)
        Row(
            Modifier.fillMaxWidth().padding(12.dp).background(colors.surfaceRaised, shape)
                .border(1.dp, colors.line, shape).padding(6.dp),
            verticalAlignment = Alignment.Bottom,
        ) {
            BasicTextField(
                draft,
                change,
                Modifier.weight(1f).focusRequester(field).semantics { contentDescription = "Ask Commander" },
                readOnly = sending,
                maxLines = 5,
                textStyle = AstraTextStyle.Body.style(colors.ink),
                cursorBrush = SolidColor(colors.signal),
                decorationBox = { inner ->
                    Box(Modifier.heightIn(min = 48.dp).padding(horizontal = 12.dp), Alignment.CenterStart) {
                        if (draft.isEmpty()) Text("Ask Commander", AstraTextStyle.Body, color = colors.inkMuted)
                        inner()
                    }
                },
            )
            Box(
                Modifier.size(48.dp).background(if (ready) colors.invert else colors.surfaceAlt, CircleShape)
                    .semantics { contentDescription = "Send question" }
                    .clickable(enabled = ready, role = Role.Button) {
                        sending = true
                        failed = false
                        scope.launch {
                            if (model.askCommander(draft, fresh)) {
                                change("")
                                resume()
                            } else {
                                failed = true
                            }
                            sending = false
                        }
                    },
                Alignment.Center,
            ) { Text("↑", AstraTextStyle.Lead, color = if (ready) colors.onInvert else colors.inkMuted) }
        }
    }
}

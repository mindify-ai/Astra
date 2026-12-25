package ai.mindify.astra.ui

import ai.mindify.astra.AstraModel
import ai.mindify.astra.core.StartOptions
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

/** Starts a mission on one of the person's computers, which picks the agents for it. */
@Composable
fun NewMissionScreen(model: AstraModel, onClose: () -> Unit) {
    val colors = LocalColors.current
    val scope = rememberCoroutineScope()
    val options by produceState<StartOptions?>(null) { value = model.startOptions() }
    var goal by rememberSaveable { mutableStateOf("") }
    var picked by rememberSaveable { mutableStateOf<String?>(null) }
    var runsOn by rememberSaveable { mutableStateOf<String?>(null) }
    var starting by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }

    val found = options
    val repository = picked ?: found?.repositories?.firstOrNull()?.id
    val computer = runsOn ?: found?.computers?.firstOrNull()?.id
    Column(Modifier.fillMaxSize()) {
        BrandBar { TextButton("Close", onClose) }
        Column(
            Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 16.dp),
            Arrangement.spacedBy(16.dp),
        ) {
            Capitals("New mission", AstraTextStyle.DisplaySm, Modifier.padding(top = 8.dp).semantics { heading() })
            if (found != null && found.computers.isEmpty()) {
                Status("No agent is connected", colors.warning)
                Text(
                    "Open Astra on your computer and connect an agent there. Then you can start missions from here.",
                    AstraTextStyle.Body,
                    color = colors.inkMuted,
                )
            } else if (found != null) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        "WHAT SHOULD THE AGENTS DO?",
                        AstraTextStyle.Kicker,
                        Modifier.clearAndSetSemantics {},
                        colors.inkMuted,
                    )
                    Editor("Goal", goal, { goal = it })
                }
                Choice("Repository", repository, found.repositories.map { it.id to it.name }) { picked = it }
                Choice(
                    "Computer",
                    computer,
                    found.computers.map { it.id to it.name.ifEmpty { "Your computer" } },
                ) { runsOn = it }
                Text(
                    "Your computer picks the agents and the branch. " +
                        "You approve what they ask and merge the result from here.",
                    AstraTextStyle.BodySm,
                    Modifier.padding(bottom = 16.dp),
                    colors.inkMuted,
                )
            }
        }
        if (found != null && found.computers.isNotEmpty()) {
            Hairline()
            Column(Modifier.padding(16.dp), Arrangement.spacedBy(12.dp)) {
                if (failed) Status("The mission couldn't be started. Try again.", colors.danger)
                Button(
                    "Start mission",
                    {
                        starting = true
                        failed = false
                        scope.launch {
                            if (model.startMission(goal, repository.orEmpty(), computer.orEmpty())) {
                                onClose()
                            } else {
                                failed = true
                                starting = false
                            }
                        }
                    },
                    Modifier.fillMaxWidth(),
                    enabled = !starting && repository != null && computer != null && goal.isNotBlank(),
                )
            }
        }
    }
}

/** One of a few. With a single choice there is nothing to pick. */
@Composable
private fun Choice(label: String, selected: String?, choices: List<Pair<String, String>>, onSelect: (String) -> Unit) {
    val colors = LocalColors.current
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(label.uppercase(), AstraTextStyle.Kicker, Modifier.clearAndSetSemantics {}, colors.inkMuted)
        if (choices.size == 1) {
            val name = choices.first().second
            Text(name, AstraTextStyle.Body, Modifier.semantics { contentDescription = "$label: $name" })
            return@Column
        }
        Column(Modifier.selectableGroup()) {
            for ((id, name) in choices) {
                val on = id == selected
                Row(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .selectable(on, role = Role.RadioButton, onClick = { onSelect(id) }),
                    Arrangement.spacedBy(12.dp),
                    Alignment.CenterVertically,
                ) {
                    Box(Modifier.size(8.dp).background(if (on) colors.signal else colors.lineStrong, CircleShape))
                    Text(name, AstraTextStyle.Body, color = if (on) colors.ink else colors.inkMuted, maxLines = 1)
                }
            }
        }
    }
}

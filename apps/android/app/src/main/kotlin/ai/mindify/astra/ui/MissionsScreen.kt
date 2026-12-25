package ai.mindify.astra.ui

import ai.mindify.astra.AstraModel
import ai.mindify.astra.Screen
import ai.mindify.astra.core.Connection
import ai.mindify.astra.core.MissionRow
import ai.mindify.astra.core.Tone
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

enum class MissionTab(val label: String, val empty: String) {
    Active("Active", "No mission is running. Start one here or on your computer."),
    Done("Done", "Missions show here once they are finished or merged."),
    Archived("Archived", "Missions you archive are kept here."),
}

@Composable
fun MissionsScreen(screen: Screen.Missions, model: AstraModel) {
    val colors = LocalColors.current
    var tab by rememberSaveable { mutableStateOf(MissionTab.Active) }
    var account by rememberSaveable { mutableStateOf(false) }
    var starting by rememberSaveable { mutableStateOf(false) }
    val view = screen.view
    if (account) {
        BackHandler { account = false }
        AccountScreen(screen, onBack = { account = false }, model::signOut)
        return
    }
    if (starting) {
        BackHandler { starting = false }
        NewMissionScreen(model, onClose = { starting = false })
        return
    }
    Column(Modifier.fillMaxSize()) {
        BrandBar {
            Row(horizontalArrangement = Arrangement.spacedBy(16.dp), verticalAlignment = Alignment.CenterVertically) {
                if (view.connection == Connection.OFFLINE) {
                    Capitals("Offline", AstraTextStyle.Spec, color = colors.inkMuted)
                }
                TextButton("Account", { account = true })
            }
        }
        Notice(view.connection)
        if (!view.hasRepository) {
            Column(Modifier.padding(16.dp), Arrangement.spacedBy(4.dp)) {
                Status("Waiting for a project", colors.signal)
                Text(
                    "Open one in Astra on your computer, signed in to the same account. It shows up here by itself.",
                    AstraTextStyle.Body,
                    color = colors.inkMuted,
                )
            }
            return@Column
        }
        Row(
            Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 16.dp),
            Arrangement.SpaceBetween,
            Alignment.CenterVertically,
        ) {
            Capitals("Missions", AstraTextStyle.DisplaySm, Modifier.semantics { heading() })
            TextButton("New mission", { starting = true })
        }
        Tabs(tab) { tab = it }
        val missions = when (tab) {
            MissionTab.Active -> view.active
            MissionTab.Done -> view.done
            MissionTab.Archived -> view.archived
        }
        LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(horizontal = 16.dp)) {
            items(missions, key = { it.id }) { MissionItem(it, Modifier.animateItem(), model::openMission) }
            if (missions.isEmpty()) {
                item {
                    Text(tab.empty, AstraTextStyle.Body, Modifier.padding(vertical = 24.dp), colors.inkMuted)
                }
            }
        }
    }
}

/** What stands between this phone and its missions, when the person can do something about it. */
@Composable
private fun Notice(connection: Connection) {
    val words = when (connection) {
        Connection.MEMBERS_ONLY -> "Sync is paused. This server syncs for Astra Members."
        Connection.SIGNED_OUT -> "Your sign-in ran out. Sign out under Account, then sign in again."
        else -> return
    }
    Status(words, LocalColors.current.warning, Modifier.padding(start = 16.dp, end = 16.dp, bottom = 12.dp))
}

@Composable
private fun Tabs(selected: MissionTab, onSelect: (MissionTab) -> Unit) {
    val colors = LocalColors.current
    Column {
        Row(Modifier.fillMaxWidth().selectableGroup()) {
            for (tab in MissionTab.entries) {
                val on = tab == selected
                Box(
                    Modifier
                        .weight(1f)
                        .heightIn(min = 48.dp)
                        .selectable(on, role = Role.Tab, onClick = { onSelect(tab) }),
                    Alignment.Center,
                ) {
                    Capitals(tab.label, AstraTextStyle.Label, color = if (on) colors.ink else colors.inkMuted)
                    if (on) {
                        Box(Modifier.align(Alignment.BottomCenter).fillMaxWidth().height(2.dp).background(colors.signal))
                    }
                }
            }
        }
        Hairline()
    }
}

@Composable
private fun MissionItem(mission: MissionRow, modifier: Modifier, onOpen: (String) -> Unit) {
    val colors = LocalColors.current
    val tone = mission.tone.color()
    val dot = if (mission.tone == Tone.IDLE) colors.lineStrong else tone
    Column(modifier) {
        Column(
            Modifier
                .fillMaxWidth()
                .heightIn(min = 64.dp)
                .clickable(role = Role.Button) { onOpen(mission.id) }
                .padding(vertical = 8.dp),
            Arrangement.spacedBy(2.dp, Alignment.CenterVertically),
        ) {
            Text(mission.title, AstraTextStyle.Body, maxLines = 1)
            SpecStatus("${mission.number} · ${mission.line.words()}", tone, dot)
            mission.repository?.let { Capitals(it, AstraTextStyle.Spec, color = colors.inkMuted, maxLines = 1) }
        }
        Hairline(color = colors.lineSubtle)
    }
}

@Composable
fun Tone.color(): Color = when (this) {
    Tone.IDLE -> LocalColors.current.inkMuted
    Tone.WORKING -> LocalColors.current.signal
    Tone.NEEDS_YOU -> LocalColors.current.warning
    Tone.SUCCESS -> LocalColors.current.success
}

@Composable
private fun AccountScreen(screen: Screen.Missions, onBack: () -> Unit, onSignOut: () -> Unit) {
    val colors = LocalColors.current
    Column(Modifier.fillMaxSize()) {
        BrandBar { TextButton("Close", onBack) }
        Column(Modifier.weight(1f).padding(horizontal = 16.dp), Arrangement.spacedBy(16.dp)) {
            Capitals("Account", AstraTextStyle.DisplaySm, Modifier.padding(top = 8.dp).semantics { heading() })
            Entry("Signed in as", screen.personName)
            Entry("Sync server", screen.server)
        }
        Hairline()
        Column(Modifier.padding(16.dp), Arrangement.spacedBy(12.dp)) {
            Text(
                "Signing out removes the missions from this phone. They stay on your computer and the sync server.",
                AstraTextStyle.BodySm,
                color = colors.inkMuted,
            )
            Button("Sign out", onSignOut, Modifier.fillMaxWidth(), primary = false)
        }
    }
}

@Composable
private fun Entry(label: String, value: String) {
    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Capitals(label, AstraTextStyle.Kicker, color = LocalColors.current.inkMuted)
        Text(value, AstraTextStyle.Body)
    }
}

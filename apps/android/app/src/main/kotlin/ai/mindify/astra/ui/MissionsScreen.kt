package ai.mindify.astra.ui

import ai.mindify.astra.AstraModel
import ai.mindify.astra.Screen
import ai.mindify.astra.core.Connection
import ai.mindify.astra.core.MissionRow
import ai.mindify.astra.core.Tone
import ai.mindify.astra.core.webTools
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.paneTitle
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp

enum class MissionTab(val label: String, val empty: String) {
    Active("Active", "No mission is running. Start one here or on your computer."),
    Needs("Needs you", "You’re caught up. No missions need your attention."),
    Done("Done", "Missions show here once they are finished or merged."),
    Archived("Archived", "Missions you archive are kept here."),
}

@Composable
fun MissionsScreen(screen: Screen.Missions, model: AstraModel, browse: (String) -> Boolean) {
    val colors = LocalColors.current
    var tab by rememberSaveable { mutableStateOf(MissionTab.Active) }
    var account by rememberSaveable { mutableStateOf(false) }
    var starting by rememberSaveable { mutableStateOf(false) }
    val view = screen.view
    var home by rememberSaveable { mutableStateOf(true) }
    var menu by remember { mutableStateOf(false) }
    var draft by rememberSaveable { mutableStateOf("") }
    var fresh by rememberSaveable { mutableStateOf(false) }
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
    val focus = LocalFocusManager.current
    val needs = view.active.filter { it.tone == Tone.NEEDS_YOU }
    BackHandler(!home || menu) {
        if (menu) menu = false else home = true
    }
    Box(Modifier.fillMaxSize()) {
        Column(if (menu) Modifier.fillMaxSize().clearAndSetSemantics {} else Modifier.fillMaxSize()) {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(
                    Modifier.size(48.dp).clickable(role = Role.Button) {
                        focus.clearFocus()
                        menu = true
                    }.semantics { contentDescription = "Open sidebar" },
                    Alignment.Center,
                ) {
                    Canvas(Modifier.size(22.dp)) {
                        for (y in listOf(0.2f, 0.5f, 0.8f)) {
                            drawLine(colors.ink, Offset(0f, y * size.height), Offset(size.width, y * size.height), 2.dp.toPx())
                        }
                    }
                }
                Text(
                    if (home) "Mission Control" else "Missions",
                    AstraTextStyle.Lead,
                    Modifier.weight(1f).semantics { heading() },
                )
                if (view.connection == Connection.OFFLINE) Capitals("Offline", AstraTextStyle.Spec, color = colors.inkMuted)
                if (home && view.conversation.isNotEmpty()) {
                    TextButton(if (fresh) "Resume chat" else "New chat", { fresh = !fresh })
                } else if (view.hasRepository) {
                    TextButton("New mission", { starting = true })
                }
            }
            Notice(view.connection)
            if (home) {
                ControlChat(model, view, draft, { draft = it }, fresh, { fresh = false })
            } else if (!view.hasRepository) {
                Column(Modifier.padding(16.dp), Arrangement.spacedBy(4.dp)) {
                    Status("Waiting for a project", colors.signal)
                    Text(
                        "Open a project in Astra on your computer using the same account.",
                        AstraTextStyle.Body,
                        color = colors.inkMuted,
                    )
                }
            } else {
                Tabs(tab) { tab = it }
                val missions = when (tab) {
                    MissionTab.Active -> view.active
                    MissionTab.Needs -> needs
                    MissionTab.Done -> view.done
                    MissionTab.Archived -> view.archived
                }
                LazyColumn(Modifier.weight(1f), contentPadding = PaddingValues(horizontal = 16.dp)) {
                    items(missions, key = { it.id }) { MissionItem(it, Modifier.animateItem(), model::openMission) }
                    if (missions.isEmpty()) {
                        item { Text(tab.empty, AstraTextStyle.Body, Modifier.padding(vertical = 24.dp), colors.inkMuted) }
                    }
                }
            }
        }
        if (menu) {
            Box(Modifier.fillMaxSize().background(colors.scrim).clickable { menu = false }.clearAndSetSemantics {})
            Column(
                Modifier.widthIn(max = 320.dp).fillMaxWidth(0.92f).fillMaxHeight().background(colors.surface)
                    .semantics { paneTitle = "Sidebar" },
            ) {
                BrandBar { TextButton("Close", { menu = false }) }
                Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 12.dp)) {
                    Destination("Mission Control", home) { menu = false; home = true }
                    if (view.hasRepository) Destination("New mission") { menu = false; starting = true }
                    MenuSection("Missions")
                    for (entry in MissionTab.entries) {
                        Destination(entry.label, !home && tab == entry, if (entry == MissionTab.Needs) needs.size.toString() else "") {
                            menu = false
                            home = false
                            tab = entry
                        }
                    }
                    MenuSection("Open in browser")
                    val tools = remember { webTools() }
                    var noBrowser by remember { mutableStateOf(false) }
                    if (noBrowser) Status("No browser available.", colors.warning)
                    for (tool in tools) {
                        Destination(tool.title, suffix = "↗") {
                            noBrowser = !browse(screen.server.trimEnd('/') + tool.path)
                            if (!noBrowser) menu = false
                        }
                    }
                }
                Hairline()
                Box(Modifier.padding(12.dp)) {
                    Destination("Account") { menu = false; account = true }
                }
            }
        }
    }
}

@Composable
private fun MenuSection(title: String) {
    Capitals(title, AstraTextStyle.Kicker, Modifier.padding(start = 12.dp, top = 20.dp, bottom = 4.dp), LocalColors.current.inkMuted)
}

@Composable
private fun Destination(title: String, selected: Boolean = false, suffix: String = "", onClick: () -> Unit) {
    val colors = LocalColors.current
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp)
            .background(if (selected) colors.signalSoft else Color.Transparent, RoundedCornerShape(10.dp))
            .selectable(selected, role = Role.Button, onClick = onClick)
            .semantics { contentDescription = title }
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(title, AstraTextStyle.Body, Modifier.weight(1f), if (selected) colors.signal else colors.ink)
        if (suffix.isNotEmpty()) Text(suffix, AstraTextStyle.BodySm, color = colors.inkMuted)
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
fun MissionItem(mission: MissionRow, modifier: Modifier, onOpen: (String) -> Unit) {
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

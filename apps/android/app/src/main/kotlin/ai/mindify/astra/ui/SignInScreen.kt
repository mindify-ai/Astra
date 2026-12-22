package ai.mindify.astra.ui

import ai.mindify.astra.BuildConfig
import ai.mindify.astra.Problem
import ai.mindify.astra.core.CodeSignIn
import ai.mindify.astra.hostedServer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardType

@Composable
fun SignInScreen(
    working: Boolean,
    problem: Problem?,
    onBrowser: (String) -> Unit,
    onCode: (String) -> Unit,
    onDeveloper: (String, String) -> Unit,
    onCancel: () -> Unit,
) {
    var server by rememberSaveable { mutableStateOf(hostedServer) }
    var editing by rememberSaveable { mutableStateOf(false) }
    var name by rememberSaveable { mutableStateOf("") }
    val colors = LocalColors.current
    val wide = Modifier.fillMaxWidth()
    Welcome(
        "Your agents, wherever you are.",
        "See what your agents are doing and what they need from you, from your phone.",
    ) {
        problem?.let {
            Status(it.words(), colors.danger, Modifier.semantics { liveRegion = LiveRegionMode.Polite })
        }
        if (working) {
            Status("Signing in", colors.signal)
            Button("Cancel", onCancel, wide, primary = false)
            return@Welcome
        }
        if (editing) {
            Field("Sync server", server, { server = it }, keyboard = KeyboardOptions(keyboardType = KeyboardType.Uri))
        }
        // Only a server started for development accepts this, and only debug builds show it.
        if (BuildConfig.DEBUG && editing) {
            Field("Developer name", name, { name = it })
            Button("Dev sign-in", { onDeveloper(server, name) }, wide, primary = false)
        }
        Button("Continue with Astra", { onBrowser(server) }, wide)
        Button("Use a GitHub code", { onCode(server) }, wide, primary = false)
        if (!editing) TextButton("Use another server", { editing = true })
    }
}

@Composable
fun CodeScreen(signIn: CodeSignIn, browse: (String) -> Boolean, onCancel: () -> Unit) {
    val colors = LocalColors.current
    Welcome("Type this code on GitHub.", "Come back here once GitHub says the device is connected.") {
        Capitals("Your code", AstraTextStyle.Kicker, color = colors.inkMuted)
        SelectionContainer { Text(signIn.userCode, AstraTextStyle.MetricSm) }
        Status("Waiting for GitHub", colors.signal)
        Button("Open GitHub", { browse(signIn.url) }, Modifier.fillMaxWidth())
        Button("Cancel", onCancel, Modifier.fillMaxWidth(), primary = false)
    }
}

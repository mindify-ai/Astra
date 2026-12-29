package ai.mindify.astra.ui

import ai.mindify.astra.AstraModel
import ai.mindify.astra.Screen
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle

@Composable
fun AstraApp(model: AstraModel, browse: (String) -> Boolean) = AstraTheme {
    val screen by model.screen.collectAsStateWithLifecycle()
    Box(Modifier.fillMaxSize().background(LocalColors.current.surface).safeDrawingPadding()) {
        when (val now = screen) {
            is Screen.Starting -> BrandBar()
            is Screen.SignIn -> SignInScreen(
                working = now.working,
                problem = now.problem,
                onBrowser = { model.signIn(it, browse) },
                onCode = model::signInWithCode,
                onDeveloper = model::developerSignIn,
                onCancel = model::cancelSignIn,
            )
            is Screen.Code -> CodeScreen(now.signIn, browse, model::cancelSignIn)
            is Screen.Missions -> {
                val kept = rememberSaveableStateHolder()
                // The list keeps its tab while a mission is open over it.
                val mission = now.mission
                if (mission != null) {
                    MissionScreen(model, mission, now.unsaved)
                } else {
                    kept.SaveableStateProvider("missions") { MissionsScreen(now, model, browse) }
                }
            }
        }
    }
}

@Composable
fun BrandBar(trailing: @Composable () -> Unit = {}) {
    Row(
        Modifier.fillMaxWidth().height(64.dp).padding(horizontal = 16.dp),
        Arrangement.SpaceBetween,
        Alignment.CenterVertically,
    ) {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
            LogoMark()
            Capitals("Astra", AstraTextStyle.Label)
        }
        trailing()
    }
}

private val logo = PathParser()
    .parsePathString("M56 6L88 92L70 92L52.5 45C47 64 34 80 8 92C30 76 43 50 56 6Z")
    .toPath()

@Composable
fun LogoMark() {
    val ink = LocalColors.current.ink
    Canvas(Modifier.size(20.dp)) {
        // The mark's own view box: 88 by 92 from (4, 3).
        val factor = size.height / 92f
        scale(factor, factor, pivot = Offset.Zero) {
            translate(-4f, -3f) { drawPath(logo, ink) }
        }
    }
}

/** A screen with something to say at the top and something to do at the bottom, within reach of a thumb. */
@Composable
fun Welcome(headline: String, body: String, actions: @Composable () -> Unit) {
    // It scrolls when the keyboard or large text leaves too little room.
    BoxWithConstraints(Modifier.fillMaxSize()) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).heightIn(min = maxHeight),
            Arrangement.SpaceBetween,
        ) {
            BrandBar()
            Column {
                Column(
                    Modifier.padding(horizontal = 16.dp).padding(bottom = 24.dp),
                    Arrangement.spacedBy(12.dp),
                ) {
                    Capitals(headline, AstraTextStyle.DisplaySm)
                    Text(body, AstraTextStyle.Lead, color = LocalColors.current.inkMuted)
                }
                Hairline()
                Column(Modifier.fillMaxWidth().padding(16.dp), Arrangement.spacedBy(12.dp)) { actions() }
            }
        }
    }
}

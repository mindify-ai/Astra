package ai.mindify.astra

import android.graphics.Bitmap
import androidx.compose.ui.graphics.asAndroidBitmap
import androidx.compose.ui.test.ExperimentalTestApi
import androidx.compose.ui.test.captureToImage
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isRoot
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import org.junit.Assert.assertNotEquals
import org.junit.Rule
import org.junit.Test

/**
 * The whole app against a real relay, with `demo_computer` as the person's computer. The relay's address comes from
 * the runner argument `relay` (from the emulator, the host is 10.0.2.2).
 */
@OptIn(ExperimentalTestApi::class)
class LiveMissionsTest {
    @get:Rule
    val app = createAndroidComposeRule<MainActivity>()

    private val relay = InstrumentationRegistry.getArguments().getString("relay", "http://10.0.2.2:8787")

    @Test
    fun signsInFollowsMissionsAndSignsOut() {
        app.waitUntilAtLeastOneExists(hasContentDescription("Continue with Astra"), WAIT)
        shot("1-sign-in")
        tap("Use another server")
        app.onNodeWithContentDescription("Sync server").performTextReplacement("not a server")
        tap("Continue with Astra")
        app.waitUntilAtLeastOneExists(hasText("That isn't a server address", substring = true), WAIT)

        app.onNodeWithContentDescription("Sync server").performTextReplacement(relay)
        app.onNodeWithContentDescription("Developer name").performTextReplacement("Lin")
        tap("Dev sign-in")
        app.waitUntilAtLeastOneExists(LIVE, WAIT)
        shot("2-missions")

        // The computer renames this mission every two seconds: its new names arrive by themselves.
        val first = liveTitle()
        app.waitUntil(WAIT) { liveTitle() != first }
        assertNotEquals(first, liveTitle())

        // Closed and opened again, the missions are there without signing in.
        app.activityRule.scenario.recreate()
        app.waitUntilAtLeastOneExists(LIVE, WAIT)

        tap("Done")
        app.waitUntilAtLeastOneExists(hasText("Refresh the onboarding docs"), WAIT)
        tap("Account")
        app.waitUntilAtLeastOneExists(hasText("Lin"), WAIT)
        shot("3-account")
        tap("Sign out")
        app.waitUntilAtLeastOneExists(hasContentDescription("Continue with Astra"), WAIT)
    }

    private fun tap(name: String) = app.onNodeWithContentDescription(name).performClick()

    private fun liveTitle(): String =
        app.onNode(LIVE).fetchSemanticsNode().config[androidx.compose.ui.semantics.SemanticsProperties.Text]
            .joinToString { it.text }

    private fun shot(name: String) {
        app.waitForIdle()
        val folder = checkNotNull(app.activity.getExternalFilesDir("shots"))
        File(folder, "$name.png").outputStream().use {
            app.onNode(isRoot()).captureToImage().asAndroidBitmap().compress(Bitmap.CompressFormat.PNG, 100, it)
        }
    }

    private companion object {
        const val WAIT = 30_000L
        val LIVE = hasText("Add rate limiting to the gateway, step", substring = true)
    }
}

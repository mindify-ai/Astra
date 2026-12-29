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
    fun signsInWorksOnTheComputerAndSignsOut() {
        app.waitUntilAtLeastOneExists(hasContentDescription("Continue with Astra"), WAIT)
        shot("1-sign-in")
        tap("Use another server")
        app.onNodeWithContentDescription("Sync server").performTextReplacement("not a server")
        tap("Continue with Astra")
        app.waitUntilAtLeastOneExists(hasText("That isn't a server address", substring = true), WAIT)

        app.onNodeWithContentDescription("Sync server").performTextReplacement(relay)
        app.onNodeWithContentDescription("Developer name").performTextReplacement("Lin")
        tap("Dev sign-in")
        see("Mission Control")
        app.waitUntilAtLeastOneExists(hasContentDescription("Ask Commander"), WAIT)
        shot("2-control")
        tap("Open sidebar")
        shot("2-sidebar")
        tap("Active")
        app.waitUntilAtLeastOneExists(LIVE, WAIT)
        shot("2-missions")

        // The computer renames this mission every two seconds: its new names arrive by themselves.
        val first = liveTitle()
        app.waitUntil(WAIT) { liveTitle() != first }
        assertNotEquals(first, liveTitle())

        // Closed and opened again, the missions are there without signing in.
        app.activityRule.scenario.recreate()
        app.waitUntilAtLeastOneExists(LIVE, WAIT)

        // One mission: what was said in it, and the question its tester asked. Answered here, decided there.
        app.onNode(LIVE).performClick()
        see("Use the Redis store we already have")
        see("pnpm db:migrate")
        shot("3-mission")
        tap("Approve")
        app.waitUntilDoesNotExist(hasContentDescription("Approve"), WAIT)
        tap("Back")

        // A new mission, started here and run by the computer's agent in its own repository.
        tap("New mission")
        app.waitUntilAtLeastOneExists(hasContentDescription("Goal"), WAIT)
        app.onNodeWithContentDescription("Goal").performTextReplacement("Add a greeting file")
        see("demo/app")
        shot("4-new-mission")
        tap("Start mission")
        see("Wrote hello.txt", LONG)
        // The result, not the mission's line above the thread: the list has scrolled on when the keyboard is up.
        see("1 file")
        shot("5-result")
        tap("View changes of Result A")
        see("Hello from Astra")
        shot("6-changes")
        tap("Close")

        // A word to the agents, which have stopped: the builder picks the work up and answers.
        app.waitUntilAtLeastOneExists(hasContentDescription("Message"), WAIT)
        app.onNodeWithContentDescription("Message").performTextReplacement("Thank you")
        tap("Send")
        see("You're welcome", LONG)

        // Merged on the computer, from here.
        tap("Merge Result A")
        app.waitUntilAtLeastOneExists(hasContentDescription("Merge into main"), WAIT)
        tap("Merge into main")
        see("Merged", LONG)
        shot("7-merged")
        tap("Back")

        tap("Done")
        see("Refresh the onboarding docs")
        see("Add a greeting file")
        tap("Open sidebar")
        tap("Account")
        app.waitUntilAtLeastOneExists(hasText("Lin"), WAIT)
        shot("8-account")
        tap("Sign out")
        app.waitUntilAtLeastOneExists(hasContentDescription("Continue with Astra"), WAIT)
    }

    private fun tap(name: String) {
        app.waitUntilAtLeastOneExists(hasContentDescription(name), WAIT)
        app.onNodeWithContentDescription(name).performClick()
    }

    /** Whatever says these words: a line of text, or a row that reads several as one. */
    private fun see(words: String, within: Long = WAIT) {
        val said = hasText(words, substring = true) or hasContentDescription(words, substring = true)
        app.waitUntilAtLeastOneExists(said, within)
    }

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
        const val LONG = 90_000L
        val LIVE = hasText("Add rate limiting to the gateway, step", substring = true)
    }
}

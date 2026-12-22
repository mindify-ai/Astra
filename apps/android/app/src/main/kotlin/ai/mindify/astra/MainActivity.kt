package ai.mindify.astra

import ai.mindify.astra.ui.AstraApp
import android.content.ActivityNotFoundException
import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.net.toUri

class MainActivity : ComponentActivity() {
    private val model get() = (application as AstraApplication).model

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        // A recreated activity still carries the intent it was first opened with.
        if (savedInstanceState == null) receive(intent)
        setContent { AstraApp(model, ::browse) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        receive(intent)
    }

    override fun onStart() {
        super.onStart()
        model.cameToFront()
    }

    /** The browser, back from a sign-in. */
    private fun receive(intent: Intent) {
        if (intent.action == Intent.ACTION_VIEW) intent.dataString?.let(model::finishSignIn)
    }

    /** False when this phone has no browser to open [url] in. */
    private fun browse(url: String): Boolean = try {
        CustomTabsIntent.Builder().build().launchUrl(this, url.toUri())
        true
    } catch (_: ActivityNotFoundException) {
        false
    }
}

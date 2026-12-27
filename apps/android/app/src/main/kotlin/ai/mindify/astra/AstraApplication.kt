package ai.mindify.astra

import android.app.Application
import android.net.ConnectivityManager
import android.net.Network
import android.util.Log
import com.posthog.PostHog
import com.posthog.android.PostHogAndroid
import com.posthog.android.PostHogAndroidConfig

class AstraApplication : Application() {
    lateinit var model: AstraModel
        private set

    override fun onCreate() {
        super.onCreate()
        initPostHog()
        model = AstraModel(this)
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(
            object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) = model.networkAvailable()
            },
        )
    }

    // Set up once, as early as possible; later code reaches the client through the static `PostHog` object.
    private fun initPostHog() {
        val token = BuildConfig.POSTHOG_PROJECT_TOKEN?.trim()
        if (token.isNullOrBlank()) {
            if (BuildConfig.DEBUG) {
                Log.e(
                    "PostHog",
                    "POSTHOG_PROJECT_TOKEN variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once POSTHOG_PROJECT_TOKEN is configured",
                )
            }
            return
        }
        val config = PostHogAndroidConfig(
            projectToken = token,
            host = BuildConfig.POSTHOG_HOST,
        ).apply {
            debug = BuildConfig.DEBUG
            errorTrackingConfig.autoCapture = true
            // Logs: only lines written through PostHog.logger are exported, never Logcat or the app's own logging.
            logs.serviceName = "astra-android"
            logs.environment = if (BuildConfig.DEBUG) "development" else "production"
            logs.serviceVersion = BuildConfig.VERSION_NAME
        }
        PostHogAndroid.setup(this, config)
        PostHog.logger.info("app started", mapOf("version" to BuildConfig.VERSION_NAME))
    }
}

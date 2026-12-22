package ai.mindify.astra

import android.app.Application
import android.net.ConnectivityManager
import android.net.Network

class AstraApplication : Application() {
    lateinit var model: AstraModel
        private set

    override fun onCreate() {
        super.onCreate()
        model = AstraModel(this)
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(
            object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) = model.networkAvailable()
            },
        )
    }
}

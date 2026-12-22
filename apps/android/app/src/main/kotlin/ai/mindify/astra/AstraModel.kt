package ai.mindify.astra

import ai.mindify.astra.core.Astra
import ai.mindify.astra.core.AstraException
import ai.mindify.astra.core.BrowserSignIn
import ai.mindify.astra.core.CodeProgress
import ai.mindify.astra.core.CodeSignIn
import ai.mindify.astra.core.Session
import ai.mindify.astra.core.Workspace
import ai.mindify.astra.core.WorkspaceListener
import ai.mindify.astra.core.WorkspaceView
import ai.mindify.astra.core.decodeSession
import ai.mindify.astra.core.defaultServer
import ai.mindify.astra.core.encodeSession
import android.app.Application
import java.io.File
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject

/** What the app is showing. */
sealed interface Screen {
    data object Starting : Screen

    data class SignIn(val working: Boolean = false, val problem: Problem? = null) : Screen

    /** Waiting for the person to type this code on GitHub. */
    data class Code(val signIn: CodeSignIn) : Screen

    data class Missions(val personName: String, val server: String, val view: WorkspaceView) : Screen
}

enum class Problem { BadServer, Network, Denied, Expired, NotOffered, Server, Storage, NoBrowser }

/**
 * The app's state, kept for as long as the process lives so turning the phone or leaving the screen never closes
 * the workspace. Everything slow happens in the core, off the main thread.
 */
class AstraModel(application: Application) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val home = File(application.noBackupFilesDir, "astra")
    private val secrets = SecureStore(File(application.noBackupFilesDir, "secrets"))
    private val core = scope.async(Dispatchers.IO) { Astra(home.path) }

    private val _screen = MutableStateFlow<Screen>(Screen.Starting)
    val screen: StateFlow<Screen> = _screen.asStateFlow()

    private var open: Open? = null
    private var signingIn: Job? = null

    private class Open(val session: Session, val workspace: Workspace, val views: Job)

    init {
        signingIn = scope.launch {
            val session = withContext(Dispatchers.IO) { secrets.read(SESSION)?.let(::decodeSession) }
            if (session == null) {
                _screen.value = Screen.SignIn()
            } else {
                attempt { open(session) }
            }
        }
    }

    // ── Signing in ──────────────────────────────────────────────────────────

    /** Opens the browser's sign-in page through [browse]; it comes back to [finishSignIn]. */
    fun signIn(server: String, browse: (String) -> Boolean) = start {
        val signIn = core.await().beginSignIn(server)
        // On disk, because Android may end this process while the browser is in front.
        withContext(Dispatchers.IO) { secrets.write(PENDING, signIn.toJson()) }
        _screen.value = Screen.SignIn(problem = if (browse(signIn.url)) null else Problem.NoBrowser)
    }

    fun finishSignIn(callback: String) {
        // Not before the start-up above has settled: this can be what started the process.
        val starting = signingIn
        signingIn = scope.launch {
            starting?.join()
            val pending = withContext(Dispatchers.IO) {
                secrets.read(PENDING)?.let(::browserSignIn).also { secrets.delete(PENDING) }
            }
            if (pending == null || open != null) return@launch
            _screen.value = Screen.SignIn(working = true)
            attempt { keepAndOpen(core.await().finishSignIn(pending, callback)) }
        }
    }

    fun signInWithCode(server: String) = start {
        var signIn = core.await().beginCodeSignIn(server)
        _screen.value = Screen.Code(signIn)
        while (true) {
            delay(signIn.intervalSeconds.toLong() * 1000)
            val progress = try {
                core.await().checkCodeSignIn(signIn)
            } catch (_: AstraException.Network) {
                // Android cuts an app in the background off the network; the browser is in front now.
                continue
            }
            when (progress) {
                is CodeProgress.Waiting -> {}
                is CodeProgress.SlowDown -> signIn = signIn.copy(intervalSeconds = progress.intervalSeconds)
                is CodeProgress.SignedIn -> {
                    keepAndOpen(progress.session)
                    return@start
                }
            }
        }
    }

    fun developerSignIn(server: String, name: String) = start {
        keepAndOpen(core.await().developerSignIn(server, name))
    }

    fun cancelSignIn() {
        signingIn?.cancel()
        _screen.value = Screen.SignIn()
    }

    private fun start(work: suspend CoroutineScope.() -> Unit) {
        signingIn?.cancel()
        _screen.value = Screen.SignIn(working = true)
        signingIn = scope.launch { attempt { work() } }
    }

    private suspend fun attempt(work: suspend () -> Unit) {
        try {
            work()
        } catch (e: AstraException) {
            _screen.value = Screen.SignIn(problem = e.problem())
        }
    }

    private suspend fun keepAndOpen(session: Session) {
        withContext(Dispatchers.IO) { secrets.write(SESSION, encodeSession(session)) }
        open(session)
    }

    // ── The workspace ───────────────────────────────────────────────────────

    private suspend fun open(session: Session) {
        val changed = Channel<Unit>(Channel.CONFLATED)
        val workspace = core.await().open(
            session,
            object : WorkspaceListener {
                override fun workspaceChanged() {
                    changed.trySend(Unit)
                }
            },
        )
        val read = suspend {
            Screen.Missions(session.personName, session.server, withContext(Dispatchers.Default) { workspace.view() })
        }
        _screen.value = read()
        val views = scope.launch {
            for (change in changed) _screen.value = read()
        }
        open = Open(session, workspace, views)
    }

    fun cameToFront() {
        open?.workspace?.cameToFront()
    }

    fun networkAvailable() {
        scope.launch { open?.workspace?.networkAvailable() }
    }

    /** Signs out and removes the workspace from this phone. The server keeps its copy. */
    fun signOut() {
        val closing = open ?: return
        open = null
        closing.views.cancel()
        _screen.value = Screen.Starting
        signingIn = scope.launch {
            withContext(Dispatchers.IO) {
                secrets.delete(SESSION)
                closing.workspace.stop()
                closing.workspace.destroy()
            }
            attempt {
                val astra = core.await()
                withContext(Dispatchers.IO) { astra.forget(closing.session) }
                _screen.value = Screen.SignIn()
            }
        }
    }

    private companion object {
        const val SESSION = "session"
        const val PENDING = "sign-in"
    }
}

/** The server the sign-in screen starts with. */
val hostedServer: String by lazy { defaultServer() }

private fun AstraException.problem() = when (this) {
    is AstraException.BadServer -> Problem.BadServer
    is AstraException.Network -> Problem.Network
    is AstraException.Denied -> Problem.Denied
    is AstraException.Expired -> Problem.Expired
    is AstraException.NotOffered -> Problem.NotOffered
    is AstraException.Server -> Problem.Server
    is AstraException.Storage -> Problem.Storage
}

private fun BrowserSignIn.toJson(): String = JSONObject()
    .put("url", url)
    .put("callbackScheme", callbackScheme)
    .put("server", server)
    .put("verifier", verifier)
    .toString()

private fun browserSignIn(json: String): BrowserSignIn = JSONObject(json).run {
    BrowserSignIn(getString("url"), getString("callbackScheme"), getString("server"), getString("verifier"))
}

package ai.mindify.astra

import ai.mindify.astra.core.Astra
import ai.mindify.astra.core.AstraException
import ai.mindify.astra.core.BrowserSignIn
import ai.mindify.astra.core.CodeProgress
import ai.mindify.astra.core.CodeSignIn
import ai.mindify.astra.core.DiffFile
import ai.mindify.astra.core.MissionView
import ai.mindify.astra.core.Session
import ai.mindify.astra.core.StartOptions
import ai.mindify.astra.core.Workspace
import ai.mindify.astra.core.WorkspaceListener
import ai.mindify.astra.core.WorkspaceView
import ai.mindify.astra.core.decodeSession
import ai.mindify.astra.core.defaultServer
import ai.mindify.astra.core.encodeSession
import android.app.Application
import com.posthog.PostHog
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

    /** The missions, and over them the one that is open. [unsaved]: the last thing done here could not be kept. */
    data class Missions(
        val personName: String,
        val server: String,
        val view: WorkspaceView,
        val mission: MissionView? = null,
        val unsaved: Boolean = false,
    ) : Screen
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

    // Read and written on the main thread only.
    private var missionId: String? = null
    private var unsaved = false

    private class Open(val session: Session, val workspace: Workspace, val changed: Channel<Unit>) {
        var views: Job? = null
    }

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
    fun signIn(server: String, browse: (String) -> Boolean) = start("browser") {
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
            attempt("browser") { keepAndOpen(core.await().finishSignIn(pending, callback), "browser") }
        }
    }

    fun signInWithCode(server: String) = start("code") {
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
                    keepAndOpen(progress.session, "code")
                    return@start
                }
            }
        }
    }

    fun developerSignIn(server: String, name: String) = start("developer") {
        keepAndOpen(core.await().developerSignIn(server, name), "developer")
    }

    fun cancelSignIn() {
        signingIn?.cancel()
        _screen.value = Screen.SignIn()
    }

    private fun start(method: String, work: suspend CoroutineScope.() -> Unit) {
        signingIn?.cancel()
        _screen.value = Screen.SignIn(working = true)
        PostHog.capture("sign_in_started", properties = mapOf("method" to method))
        signingIn = scope.launch { attempt(method) { work() } }
    }

    /** [method] is set while signing in, so a failure is recorded; a restore of a stored session leaves it null. */
    private suspend fun attempt(method: String? = null, work: suspend () -> Unit) {
        try {
            work()
        } catch (e: AstraException) {
            if (method != null) {
                PostHog.capture(
                    "sign_in_failed",
                    properties = mapOf("method" to method, "problem" to e.problem().name),
                )
                PostHog.logger.warn(
                    "sign-in failed",
                    mapOf("method" to method, "problem" to e.problem().name),
                )
            }
            _screen.value = Screen.SignIn(problem = e.problem())
        }
    }

    private suspend fun keepAndOpen(session: Session, method: String) {
        withContext(Dispatchers.IO) { secrets.write(SESSION, encodeSession(session)) }
        // Signed in: attribute everything from here on to the person's stable id; the name is a person property.
        PostHog.identify(session.personId, userProperties = mapOf("name" to session.personName))
        PostHog.capture("signed_in", properties = mapOf("method" to method))
        PostHog.logger.info("sign-in succeeded", mapOf("method" to method))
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
        val opened = Open(session, workspace, changed)
        open = opened
        show(opened)
        opened.views = scope.launch {
            for (change in changed) show(opened)
        }
    }

    /** Reads the missions and the open one, and shows them. Only ever one at a time: the views loop calls it. */
    private suspend fun show(opened: Open) {
        while (open === opened) {
            val id = missionId
            val (view, mission) = withContext(Dispatchers.Default) {
                opened.workspace.view() to id?.let { opened.workspace.mission(it) }
            }
            if (open !== opened) return
            // The person went somewhere else while this was read.
            if (missionId != id) continue
            if (mission == null) missionId = null
            _screen.value = Screen.Missions(opened.session.personName, opened.session.server, view, mission, unsaved)
            return
        }
    }

    // ── One mission ─────────────────────────────────────────────────────────

    fun openMission(id: String) {
        missionId = id
        unsaved = false
        open?.changed?.trySend(Unit)
    }

    fun closeMission() {
        missionId = null
        unsaved = false
        (_screen.value as? Screen.Missions)?.let { _screen.value = it.copy(mission = null, unsaved = false) }
    }

    suspend fun askCommander(question: String, newChat: Boolean): Boolean {
        val opened = open ?: return false
        return withContext(Dispatchers.IO) {
            try {
                opened.workspace.askCommander(question, newChat)
                true
            } catch (_: AstraException) {
                false
            }
        }
    }

    fun send(words: String, mission: String) =
        act("mission_message_sent", mapOf("message_length" to words.length)) { it.sendMessage(mission, words) }

    fun decide(approval: String, allow: Boolean) =
        act("approval_decided", mapOf("allowed" to allow)) { it.decide(approval, allow) }

    fun merge(result: String) = act("mission_result_merged") { it.merge(result) }

    /** Writes what the person did to the workspace; their computer acts on it when the write reaches it. */
    private fun act(event: String, properties: Map<String, Any> = emptyMap(), work: (Workspace) -> Unit) {
        val opened = open ?: return
        unsaved = false
        scope.launch {
            val saved = withContext(Dispatchers.IO) {
                try {
                    work(opened.workspace)
                    true
                } catch (_: AstraException) {
                    false
                }
            }
            unsaved = !saved
            if (saved) PostHog.capture(event, properties = properties)
            opened.changed.trySend(Unit)
        }
    }

    suspend fun changes(result: String): List<DiffFile> {
        val opened = open ?: return emptyList()
        return withContext(Dispatchers.Default) { opened.workspace.resultDiff(result) }
    }

    /** Where a new mission can run, or null when the workspace is closed. */
    suspend fun startOptions(): StartOptions? {
        val opened = open ?: return null
        return withContext(Dispatchers.Default) { opened.workspace.startOptions() }
    }

    /** Starts a mission on a computer and opens it. False when it could not be written. */
    suspend fun startMission(goal: String, repository: String, computer: String): Boolean {
        val opened = open ?: return false
        val id = withContext(Dispatchers.IO) {
            try {
                opened.workspace.startMission(goal, repository, computer)
            } catch (_: AstraException) {
                null
            }
        } ?: return false
        PostHog.capture("mission_started", properties = mapOf("goal_length" to goal.length))
        openMission(id)
        return true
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
        missionId = null
        unsaved = false
        closing.views?.cancel()
        PostHog.capture("signed_out")
        PostHog.reset()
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
    // Only starting a mission says this, and its screen has its own words for it.
    is AstraException.CannotStart -> Problem.Server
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

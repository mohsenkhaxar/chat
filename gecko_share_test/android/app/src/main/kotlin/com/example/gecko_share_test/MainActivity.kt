package com.example.gecko_share_test

import android.app.PictureInPictureParams
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.util.Log
import android.util.Rational
import android.view.View
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.MethodChannel
import io.flutter.plugin.common.StandardMessageCodec
import io.flutter.plugin.platform.PlatformView
import io.flutter.plugin.platform.PlatformViewFactory
import java.security.SecureRandom
import org.json.JSONObject
import org.mozilla.geckoview.ExperimentalGeckoViewApi
import org.mozilla.geckoview.GeckoPreferenceController
import org.mozilla.geckoview.GeckoResult
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoSession
import org.mozilla.geckoview.GeckoSession.PermissionDelegate.ContentPermission
import org.mozilla.geckoview.GeckoView
import org.mozilla.geckoview.WebExtension
import org.mozilla.geckoview.WebRequestError

private const val TAG = "GeckoShare"
private const val HOME = "https://m.youtube.com"

class MainActivity : FlutterActivity() {
    private lateinit var channel: MethodChannel
    private lateinit var session: GeckoSession
    private var extension: WebExtension? = null
    private val ports = mutableSetOf<WebExtension.Port>()
    private var capturing = false
    private var copying = false
    private val pageSettings = mutableMapOf<String, JSONObject>() // repeated for every new page

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        channel = MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "gecko")
        channel.setMethodCallHandler { call, result ->
            when (call.method) {
                "load" -> session.loadUri(call.arguments as String)
                "back" -> session.goBack()
                "ids" -> return@setMethodCallHandler result.success(ids())
                "saveIds" -> getPreferences(MODE_PRIVATE).edit()
                    .putString("my", call.argument("my")).putString("peer", call.argument("peer")).apply()
                "mode" -> useHardwareDecoding(call.arguments == "copy")
                "command" -> command(JSONObject(call.arguments as String))
                else -> return@setMethodCallHandler result.notImplemented()
            }
            result.success(null)
        }

        session = newSession()
        setPreferences()
        runtime(this).webExtensionController
            .ensureBuiltIn("resource://android/assets/capture/", "capture@example.com")
            .accept({ ext ->
                extension = ext
                openSession(HOME)
            }, { e -> showError("Extension failed to load: $e") })

        flutterEngine.platformViewsController.registry.registerViewFactory(
            "geckoview",
            object : PlatformViewFactory(StandardMessageCodec.INSTANCE) {
                override fun create(context: Context, viewId: Int, args: Any?) = object : PlatformView {
                    private val view = GeckoView(context).apply {
                        // A TextureView composes correctly inside Flutter.
                        setViewBackend(GeckoView.BACKEND_TEXTURE_VIEW)
                        setSession(this@MainActivity.session)
                    }
                    override fun getView(): View = view
                    override fun dispose() { view.releaseSession() }
                }
            },
        )
    }

    @OptIn(ExperimentalGeckoViewApi::class)
    private fun setPreferences() {
        runtime(this) // preferences need a running Gecko
        val prefs = mapOf(
            // Android's hardware decoder keeps frames in GPU memory, where WebRTC's
            // encoder can't read them: the capture connects but sends no video.
            "media.hardware-video-decoding.enabled" to false,
            "media.android-media-codec.preferred" to false,
            // Encode on the phone's video chip instead of the CPU.
            "media.webrtc.hw.h264.enabled" to true,
            // Keep decoding video while the page is hidden.
            "media.suspend-background-video.enabled" to false,
            // Give the viewer this phone's real Wi-Fi address; .local names often fail.
            "media.peerconnection.ice.obfuscate_host_addresses" to false,
        )
        GeckoPreferenceController.setGeckoPref(
            "media.navigator.video.h264.level", 42, GeckoPreferenceController.PREF_BRANCH_USER, // allow 1080p
        ).accept({}, { e -> showError("Could not set the H264 level: $e") })
        for ((pref, value) in prefs) {
            GeckoPreferenceController.setGeckoPref(pref, value, GeckoPreferenceController.PREF_BRANCH_USER)
                .accept({}, { e -> showError("Could not set $pref: $e") })
        }
    }

    /** Copying never touches decoded frames, so the efficient video chip can decode. */
    @OptIn(ExperimentalGeckoViewApi::class)
    private fun useHardwareDecoding(enabled: Boolean) {
        val user = GeckoPreferenceController.PREF_BRANCH_USER
        GeckoPreferenceController.setGeckoPref("media.android-media-codec.preferred", enabled, user).then<Void> {
            GeckoPreferenceController.setGeckoPref("media.hardware-video-decoding.enabled", enabled, user)
        }.then<Void> {
            // Lets "Hide video" stop decoding the picture; re-encoding needs every frame.
            GeckoPreferenceController.setGeckoPref("media.suspend-background-video.enabled", enabled, user)
        }.accept({ session.reload() }, { e -> showError("Could not switch the decoder: $e") })
    }

    /** The IDs entered last time, or a new one for this phone. */
    private fun ids(): Map<String, String> {
        val saved = getPreferences(MODE_PRIVATE)
        val letters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
        val new = { "PHONE-" + SecureRandom().let { r -> List(6) { letters[r.nextInt(letters.length)] } }.joinToString("") }
        return mapOf("my" to (saved.getString("my", null) ?: new()), "peer" to (saved.getString("peer", null) ?: ""))
    }

    private fun newSession() = GeckoSession().apply {
        navigationDelegate = object : GeckoSession.NavigationDelegate {
            override fun onLocationChange(
                session: GeckoSession, url: String?, perms: List<ContentPermission>, hasUserGesture: Boolean,
            ) { url?.let { channel.invokeMethod("url", it) } }

            override fun onLoadError(
                session: GeckoSession, uri: String?, error: WebRequestError,
            ): GeckoResult<String>? {
                showError("Could not load $uri (error ${error.code})")
                return null
            }
        }
        contentDelegate = object : GeckoSession.ContentDelegate {
            override fun onCrash(session: GeckoSession) = recover("The page crashed")
            override fun onKill(session: GeckoSession) = recover("Android stopped the page to free memory")
        }
        permissionDelegate = object : GeckoSession.PermissionDelegate {
            override fun onContentPermissionRequest(
                session: GeckoSession, perm: ContentPermission,
            ): GeckoResult<Int> = GeckoResult.fromValue(
                when (perm.permission) {
                    GeckoSession.PermissionDelegate.PERMISSION_AUTOPLAY_AUDIBLE,
                    GeckoSession.PermissionDelegate.PERMISSION_AUTOPLAY_INAUDIBLE -> ContentPermission.VALUE_ALLOW
                    else -> ContentPermission.VALUE_DENY
                }
            )
        }
    }

    private fun openSession(url: String) {
        if (!session.isOpen) session.open(runtime(this))
        session.webExtensionController.setMessageDelegate(extension!!, object : WebExtension.MessageDelegate {
            override fun onConnect(port: WebExtension.Port) {
                ports += port
                pageSettings.values.forEach { port.postMessage(it) }
                port.setDelegate(object : WebExtension.PortDelegate {
                    override fun onPortMessage(message: Any, port: WebExtension.Port) {
                        // Connection offers contain the phone's network address.
                        if ((message as JSONObject).optString("type") != "signal") Log.i(TAG, message.toString())
                        channel.invokeMethod("message", message.toString())
                    }
                    override fun onDisconnect(port: WebExtension.Port) { ports -= port }
                })
            }
        }, "browser")
        session.loadUri(url)
    }

    private fun command(message: JSONObject) {
        when (message.getString("cmd")) {
            "start" -> {
                if (ports.isEmpty()) return showError("The page is not ready yet")
                capturing = true
                copying = message.optString("mode") == "copy"
                startForegroundService(Intent(this, StreamService::class.java))
            }
            "stop" -> stopCapture()
            "mute", "hide" -> pageSettings[message.getString("cmd")] = message
        }
        ports.toList().forEach { it.postMessage(message) }
    }

    private fun stopCapture() {
        capturing = false
        stopService(Intent(this, StreamService::class.java))
    }

    private fun recover(reason: String) {
        ports.clear()
        stopCapture()
        showError(reason)
        openSession(HOME)
    }

    private fun showError(message: String) {
        Log.e(TAG, message)
        channel.invokeMethod("message", JSONObject(mapOf("type" to "error", "message" to message)).toString())
    }

    /**
     * Keep streaming when the user switches apps. Copying is light enough to run fully
     * hidden. Re-encoding needs a floating window: Android moves hidden apps to the
     * slow CPU cores, which can't decode and encode HD video.
     */
    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (capturing) {
            // Sent before the window shrinks, so the page keeps its size.
            if (!copying) channel.invokeMethod("pip", true)
            command(JSONObject(mapOf("cmd" to "floating", "value" to true)))
            if (copying) return
            enterPictureInPictureMode(
                PictureInPictureParams.Builder().setAspectRatio(Rational(16, 9)).build()
            )
        }
    }

    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        channel.invokeMethod("pip", isInPictureInPictureMode)
        if (capturing) session.setActive(true)
    }

    override fun onResume() {
        super.onResume()
        command(JSONObject(mapOf("cmd" to "floating", "value" to false)))
    }

    override fun onStop() {
        super.onStop()
        // Keep the page running while another app is in front.
        if (capturing) session.setActive(true)
    }

    override fun onDestroy() {
        stopCapture()
        if (session.isOpen) session.close()
        super.onDestroy()
    }

    companion object {
        // GeckoView allows only one runtime per process.
        private var sharedRuntime: GeckoRuntime? = null
        private fun runtime(context: Context) = sharedRuntime
            ?: GeckoRuntime.create(context.applicationContext).also { sharedRuntime = it }
    }
}

package com.webphone.companion

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.AppOpsManager
import android.app.usage.UsageStatsManager
import android.os.Process
import android.os.BatteryManager
import android.os.StatFs
import android.app.Service
import android.content.Intent
import android.content.BroadcastReceiver
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.media.projection.MediaProjection
import android.os.Build
import android.os.IBinder
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.webrtc.*
import java.util.concurrent.TimeUnit
import java.nio.ByteBuffer
import android.provider.DocumentsContract
import android.util.Base64
import java.io.ByteArrayOutputStream
import org.json.JSONArray

class ScreenCaptureService : Service() {
    private val main = Handler(Looper.getMainLooper())
    private val http = OkHttpClient.Builder().pingInterval(20, TimeUnit.SECONDS).build()
    private var socket: WebSocket? = null
    private var factory: PeerConnectionFactory? = null
    private var peer: PeerConnection? = null
    private var capturer: ScreenCapturerAndroid? = null
    private var videoSource: VideoSource? = null
    private var videoTrack: VideoTrack? = null
    private var textureHelper: SurfaceTextureHelper? = null
    private var egl: EglBase? = null
    private var stopped = false
    private val pendingRemoteIce = mutableListOf<IceCandidate>()
    private var localIceCandidateCount = 0
    // A previous remote description can still be present while a new ICE restart
    // offer/answer is being applied. Buffer candidates until the new SDP is ready.
    @Volatile private var remoteDescriptionPending = false
    private var controlChannel: DataChannel? = null
    private var uploadRequestId: String? = null
    private var uploadName = ""
    private var uploadMimeType = "application/octet-stream"
    private var uploadExpectedBytes = 0
    private var uploadBuffer = ByteArrayOutputStream()
    @Volatile private var activeDownloadRequestId: String? = null

    private val notificationReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: android.content.Context?, intent: Intent?) {
            val title = intent?.getStringExtra(NotificationMirrorService.EXTRA_TITLE).orEmpty().take(240)
            val body = intent?.getStringExtra(NotificationMirrorService.EXTRA_TEXT).orEmpty().take(1000)
            val app = intent?.getStringExtra(NotificationMirrorService.EXTRA_PACKAGE).orEmpty().take(160)
            val postedAt = intent?.getLongExtra(NotificationMirrorService.EXTRA_POSTED_AT, System.currentTimeMillis()) ?: System.currentTimeMillis()
            if (title.isBlank() && body.isBlank()) return
            sendFileMessage(JSONObject().put("type", "phone_notification").put("title", title)
                .put("text", body).put("app", app).put("postedAt", postedAt))
        }
    }

    override fun onCreate() {
        super.onCreate()
        val filter = IntentFilter(NotificationMirrorService.ACTION_NOTIFICATION)
        if (Build.VERSION.SDK_INT >= 33) registerReceiver(notificationReceiver, filter, RECEIVER_NOT_EXPORTED)
        else @Suppress("DEPRECATION") registerReceiver(notificationReceiver, filter)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) { stopSharing(); stopSelf(); return START_NOT_STICKY }
        val resultCode = intent?.getIntExtra(EXTRA_RESULT_CODE, 0) ?: 0
        val resultData: Intent? = if (Build.VERSION.SDK_INT >= 33) {
            intent?.getParcelableExtra(EXTRA_RESULT_DATA, Intent::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent?.getParcelableExtra(EXTRA_RESULT_DATA)
        }
        val api = intent?.getStringExtra(EXTRA_API).orEmpty().trimEnd('/')
        val pairId = intent?.getStringExtra(EXTRA_PAIR_ID).orEmpty()
        val token = intent?.getStringExtra(EXTRA_TOKEN).orEmpty()
        if (resultCode == 0 || resultData == null || !api.startsWith("https://") || pairId.isBlank() || token.isBlank()) {
            stopSelf(); return START_NOT_STICKY
        }
        createNotification()
        try {
            PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(this).createInitializationOptions())
            egl = EglBase.create()
            factory = PeerConnectionFactory.builder()
                .setVideoEncoderFactory(DefaultVideoEncoderFactory(egl!!.eglBaseContext, true, true))
                .setVideoDecoderFactory(DefaultVideoDecoderFactory(egl!!.eglBaseContext))
                .createPeerConnectionFactory()
            videoSource = factory!!.createVideoSource(true)
            textureHelper = SurfaceTextureHelper.create("WebPhoneCapture", egl!!.eglBaseContext)
            capturer = ScreenCapturerAndroid(resultData, object : MediaProjection.Callback() {
                override fun onStop() { main.post { stopSharing(); stopSelf() } }
            })
            capturer!!.initialize(textureHelper, this, videoSource!!.capturerObserver)
            val metrics = resources.displayMetrics
            capturer!!.startCapture(metrics.widthPixels.coerceAtMost(1920), metrics.heightPixels.coerceAtMost(1080), 15)
            val screenTrack = factory!!.createVideoTrack("webphone-screen", videoSource)
            screenTrack.setEnabled(true)
            videoTrack = screenTrack
            broadcastState(true)
            connectSignaling(api, pairId, token)
        } catch (e: Exception) {
            broadcastError(e.message ?: "Could not start WebRTC screen capture")
            stopSharing(); stopSelf()
        }
        return START_NOT_STICKY
    }

    private fun createNotification() {
        if (Build.VERSION.SDK_INT >= 26) {
            val manager = getSystemService(NOTIFICATION_SERVICE) as NotificationManager
            manager.createNotificationChannel(NotificationChannel(CHANNEL_ID, "WebPhone screen sharing", NotificationManager.IMPORTANCE_LOW))
        }
        val notification = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_menu_view)
            .setContentTitle("WebPhone screen sharing")
            .setContentText("Your screen is being streamed to your trusted browser.")
            .setOngoing(true).build()
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        else startForeground(NOTIFICATION_ID, notification)
    }

    private fun connectSignaling(api: String, pairId: String, token: String) {
        val wsBase = api.replaceFirst("https://", "wss://").replaceFirst("http://", "ws://")
        val url = "$wsBase/api/stream?pairId=$pairId&role=device&credential=$token"
        socket = http.newWebSocket(Request.Builder().url(url).build(), object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                main.post { fetchIceConfigAndCreateOffer(api, pairId, token) }
            }
            override fun onMessage(webSocket: WebSocket, text: String) { main.post { handleSignal(JSONObject(text)) } }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                main.post { broadcastError(t.message ?: "Signaling connection failed") }
            }
            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                main.post { if (!stopped) broadcastError("Browser signaling disconnected") }
            }
        })
    }

    private fun fetchIceConfigAndCreateOffer(api: String, pairId: String, token: String) {
        if (stopped) return
        val body = JSONObject().put("pairId", pairId).put("role", "device").put("credential", token).toString()
        val request = Request.Builder()
            .url(api.trimEnd('/') + "/api/ice-config")
            .post(body.toRequestBody("application/json; charset=utf-8".toMediaType()))
            .build()
        http.newCall(request).enqueue(object : okhttp3.Callback {
            override fun onFailure(call: okhttp3.Call, e: java.io.IOException) {
                main.post { if (!stopped) broadcastError("TURN configuration request failed: " + (e.message ?: "network error")) }
            }
            override fun onResponse(call: okhttp3.Call, response: Response) {
                val raw = response.body?.string().orEmpty()
                if (!response.isSuccessful) {
                    main.post { if (!stopped) broadcastError("TURN configuration unavailable (" + response.code + ")") }
                    return
                }
                try {
                    val configPayload = JSONObject(raw)
                    val mode = configPayload.optString("mode", "turn")
                    val entries = configPayload.getJSONArray("iceServers")
                    val servers = mutableListOf<PeerConnection.IceServer>()
                    for (i in 0 until entries.length()) {
                        val item = entries.getJSONObject(i)
                        val urlsValue = item.get("urls")
                        val urls = if (urlsValue is JSONArray) {
                            (0 until urlsValue.length()).map { urlsValue.getString(it) }
                        } else listOf(urlsValue.toString())
                        val username = item.optString("username")
                        val password = item.optString("credential")
                        urls.filter { it.isNotBlank() }.forEach { url ->
                            val builder = PeerConnection.IceServer.builder(url)
                            if (username.isNotBlank()) builder.setUsername(username)
                            if (password.isNotBlank()) builder.setPassword(password)
                            servers.add(builder.createIceServer())
                        }
                    }
                    if (servers.isEmpty()) throw IllegalStateException("Server returned no ICE servers")
                    main.post {
                        if (!stopped) {
                            broadcastStatus(if (mode == "stun-only") "Direct connection · STUN only (no relay)" else "TURN relay configuration ready")
                            createOffer(servers)
                        }
                    }
                } catch (e: Exception) {
                    main.post { if (!stopped) broadcastError("Invalid TURN configuration: " + (e.message ?: "unknown error")) }
                }
            }
        })
    }

    private fun createOffer(iceServers: List<PeerConnection.IceServer>) {
        if (stopped) return
        localIceCandidateCount = 0
        val config = PeerConnection.RTCConfiguration(iceServers)
        peer = factory?.createPeerConnection(config, object : PeerConnection.Observer {
            override fun onSignalingChange(state: PeerConnection.SignalingState) {}
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState) {
                broadcastStatus("WebRTC: " + state.name.lowercase())
            }
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState) {
                socket?.send(JSONObject().put("type", "ice-diagnostic")
                    .put("event", "gathering").put("state", state.name.lowercase())
                    .put("localCandidates", localIceCandidateCount).toString())
            }
            override fun onIceCandidate(candidate: IceCandidate) {
                localIceCandidateCount += 1
                val accepted = socket?.send(JSONObject().put("type", "ice").put("candidate", candidate.sdp)
                    .put("sdpMid", candidate.sdpMid).put("sdpMLineIndex", candidate.sdpMLineIndex).toString()) == true
                socket?.send(JSONObject().put("type", "ice-diagnostic")
                    .put("event", "candidate").put("localCandidates", localIceCandidateCount)
                    .put("candidateSendAccepted", accepted).toString())
                broadcastStatus("ICE candidates: $localIceCandidateCount · signaling send " + if (accepted) "queued" else "failed")
            }
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>) {}
            override fun onAddStream(stream: MediaStream) {}
            override fun onRemoveStream(stream: MediaStream) {}
            override fun onDataChannel(channel: DataChannel) {}
            override fun onRenegotiationNeeded() {}
            override fun onAddTrack(receiver: RtpReceiver, streams: Array<out MediaStream>) {}
        })
        if (peer == null) { broadcastError("Could not create WebRTC peer"); return }
        peer?.addTrack(videoTrack!!, listOf("webphone-screen"))
        controlChannel = peer?.createDataChannel("webphone-control", DataChannel.Init())?.also { channel ->
            channel.registerObserver(object : DataChannel.Observer {
                override fun onBufferedAmountChange(previousAmount: Long) {}
                override fun onStateChange() { broadcastStatus("Remote control: " + channel.state().name.lowercase()) }
                override fun onMessage(buffer: DataChannel.Buffer) {
                    if (buffer.binary || buffer.data.remaining() > 4096) return
                    val bytes = ByteArray(buffer.data.remaining())
                    buffer.data.get(bytes)
                    main.post { handleControlCommand(String(bytes, Charsets.UTF_8)) }
                }
            })
        }
        peer?.createOffer(object : SdpObserver {
            override fun onCreateSuccess(description: SessionDescription) {
                peer?.setLocalDescription(object : SdpObserver {
                    override fun onSetSuccess() { socket?.send(JSONObject().put("type", "offer").put("sdp", description.description).toString()) }
                    override fun onSetFailure(error: String) { broadcastError(error) }
                    override fun onCreateSuccess(p0: SessionDescription) {}
                    override fun onCreateFailure(p0: String) {}
                }, description)
            }
            override fun onSetSuccess() {}
            override fun onCreateFailure(error: String) { broadcastError(error) }
            override fun onSetFailure(error: String) { broadcastError(error) }
        }, MediaConstraints())
    }

    private fun handleControlCommand(raw: String) {
        if (stopped) return
        try {
            val command = JSONObject(raw)
            val type = command.optString("type")
            if (type == "device_status") { sendDeviceStatus(command.optString("requestId")); return }
            if (type == "apps_list") { sendInstalledApps(command.optString("requestId")); return }
            if (type == "app_launch") { launchInstalledApp(command.optString("requestId"), command.optString("packageName")); return }
            if (type == "usage_stats") { sendUsageStats(command.optString("requestId")); return }
            if (type == "files_list") {
                sendSharedFolderListing(command.optString("requestId"), command.optString("documentId"))
                return
            }
            if (type == "file_download") {
                downloadSharedFile(command.optString("requestId"), command.optString("id"), command.optString("name"), command.optString("mimeType"))
                return
            }
            if (type == "file_cancel") {
                cancelFileTransfer(command.optString("requestId"))
                return
            }
            if (type == "file_upload_start") {
                startFileUpload(command)
                return
            }
            if (type == "file_upload_chunk") {
                appendFileUpload(command)
                return
            }
            if (type == "file_upload_finish") {
                finishFileUpload(command.optString("requestId"))
                return
            }
            val accessibility = ControlAccessibilityService.activeInstance
            if (accessibility == null) {
                broadcastStatus("Enable WebPhone remote control in Android Accessibility settings")
                return
            }
            if (type == "text") {
                val value = command.optString("text")
                if (value.isEmpty() || value.length > 2000) return
                if (!accessibility.insertText(value)) broadcastStatus("Text was not inserted. Focus a non-password text field first.")
                return
            }
            if (type == "nav") {
                val action = command.optString("action")
                if (action !in setOf("back", "home", "recents", "notifications", "quick_settings")) return
                if (!accessibility.performNavigation(action)) broadcastStatus("Navigation action was not accepted")
                return
            }
            val width = resources.displayMetrics.widthPixels.toFloat()
            val height = resources.displayMetrics.heightPixels.toFloat()
            fun coordinate(key: String, limit: Float): Float? {
                val value = command.optDouble(key, Double.NaN)
                if (!value.isFinite() || value < 0.0 || value > 1.0) return null
                return (value.toFloat() * limit).coerceIn(0f, limit - 1f)
            }
            val x = coordinate("x", width) ?: return
            val y = coordinate("y", height) ?: return
            val accepted = when (type) {
                "tap" -> accessibility.performTap(x, y)
                "swipe" -> {
                    val x2 = coordinate("x2", width) ?: return
                    val y2 = coordinate("y2", height) ?: return
                    val duration = command.optLong("durationMs", 350L).coerceIn(120L, 1200L)
                    accessibility.performSwipe(x, y, x2, y2, duration)
                }
                else -> false
            }
            if (!accepted) broadcastStatus("Remote gesture was not accepted")
        } catch (_: Exception) {
            broadcastStatus("Invalid remote-control command ignored")
        }
    }


    private fun sendDeviceStatus(requestId: String) {
        try {
            val batteryIntent = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
                ?: throw IllegalStateException("Battery information is unavailable.")
            val level = batteryIntent.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
            val scale = batteryIntent.getIntExtra(BatteryManager.EXTRA_SCALE, 100).coerceAtLeast(1)
            val percent = if (level >= 0) (level * 100 / scale).coerceIn(0, 100) else -1
            val status = when (batteryIntent.getIntExtra(BatteryManager.EXTRA_STATUS, -1)) {
                BatteryManager.BATTERY_STATUS_CHARGING -> "Charging"
                BatteryManager.BATTERY_STATUS_FULL -> "Full"
                BatteryManager.BATTERY_STATUS_DISCHARGING -> "Discharging"
                BatteryManager.BATTERY_STATUS_NOT_CHARGING -> "Not charging"
                else -> "Unknown"
            }
            val health = when (batteryIntent.getIntExtra(BatteryManager.EXTRA_HEALTH, -1)) {
                BatteryManager.BATTERY_HEALTH_GOOD -> "Good"
                BatteryManager.BATTERY_HEALTH_OVERHEAT -> "Overheating"
                BatteryManager.BATTERY_HEALTH_DEAD -> "Dead"
                BatteryManager.BATTERY_HEALTH_OVER_VOLTAGE -> "Over voltage"
                BatteryManager.BATTERY_HEALTH_COLD -> "Cold"
                else -> "Unknown"
            }
            val temperature = batteryIntent.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, -1)
            val voltage = batteryIntent.getIntExtra(BatteryManager.EXTRA_VOLTAGE, -1)
            val storage = StatFs(filesDir.absolutePath)
            val result = JSONObject()
                .put("type", "device_status_result").put("requestId", requestId)
                .put("manufacturer", Build.MANUFACTURER).put("model", Build.MODEL)
                .put("androidVersion", Build.VERSION.RELEASE).put("batteryPercent", percent)
                .put("batteryStatus", status).put("batteryHealth", health)
                .put("temperatureC", if (temperature >= 0) temperature / 10.0 else JSONObject.NULL)
                .put("voltageMv", if (voltage >= 0) voltage else JSONObject.NULL)
                .put("storageFreeBytes", storage.availableBytes).put("storageTotalBytes", storage.totalBytes)
            sendFileMessage(result)
        } catch (e: Exception) {
            sendFileMessage(JSONObject().put("type", "device_status_error").put("requestId", requestId)
                .put("error", e.message ?: "Could not read device status"))
        }
    }

    private fun launcherApps(): List<android.content.pm.ResolveInfo> {
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        return packageManager.queryIntentActivities(intent, 0)
    }

    private fun sendInstalledApps(requestId: String) {
        try {
            val apps = JSONArray()
            launcherApps().distinctBy { it.activityInfo.packageName }.take(250).forEach { info ->
                val packageName = info.activityInfo.packageName
                val label = info.loadLabel(packageManager)?.toString()?.take(100) ?: packageName
                apps.put(JSONObject().put("packageName", packageName).put("label", label))
            }
            sendFileMessage(JSONObject().put("type", "apps_list_result").put("requestId", requestId).put("apps", apps))
        } catch (e: Exception) {
            sendFileMessage(JSONObject().put("type", "apps_error").put("requestId", requestId).put("error", e.message ?: "Could not list installed apps"))
        }
    }

    private fun launchInstalledApp(requestId: String, packageName: String) {
        try {
            if (packageName.isBlank() || packageName.length > 255 ||
                launcherApps().none { it.activityInfo.packageName == packageName }) {
                throw SecurityException("That app is not available as a launchable app.")
            }
            val launch = packageManager.getLaunchIntentForPackage(packageName)
                ?: throw IllegalStateException("This app does not expose a launchable activity.")
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            startActivity(launch)
            sendFileMessage(JSONObject().put("type", "app_launch_result").put("requestId", requestId)
                .put("packageName", packageName).put("success", true))
        } catch (e: Exception) {
            sendFileMessage(JSONObject().put("type", "app_launch_result").put("requestId", requestId)
                .put("packageName", packageName).put("success", false)
                .put("error", e.message ?: "Could not launch app"))
        }
    }

    private fun hasUsageAccess(): Boolean {
        val appOps = getSystemService(APP_OPS_SERVICE) as AppOpsManager
        return appOps.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), packageName) == AppOpsManager.MODE_ALLOWED
    }

    private fun sendUsageStats(requestId: String) {
        if (!hasUsageAccess()) {
            sendFileMessage(JSONObject().put("type", "usage_stats_error").put("requestId", requestId)
                .put("error", "Enable Usage Access for WebPhone in Android Settings, then try again."))
            return
        }
        try {
            val end = System.currentTimeMillis()
            val start = end - 24L * 60L * 60L * 1000L
            val manager = getSystemService(USAGE_STATS_SERVICE) as UsageStatsManager
            val usage = manager.queryUsageStats(UsageStatsManager.INTERVAL_DAILY, start, end)
                .filter { it.totalTimeInForeground > 0L }
                .sortedByDescending { it.totalTimeInForeground }
                .take(10)
            val rows = JSONArray()
            usage.forEach { item ->
                val label = try { packageManager.getApplicationLabel(packageManager.getApplicationInfo(item.packageName, 0)).toString() }
                    catch (_: Exception) { item.packageName }
                rows.put(JSONObject().put("packageName", item.packageName).put("label", label.take(100))
                    .put("foregroundMs", item.totalTimeInForeground).put("lastUsed", item.lastTimeUsed))
            }
            sendFileMessage(JSONObject().put("type", "usage_stats_result").put("requestId", requestId).put("items", rows))
        } catch (e: Exception) {
            sendFileMessage(JSONObject().put("type", "usage_stats_error").put("requestId", requestId)
                .put("error", e.message ?: "Could not read app usage"))
        }
    }

    private fun sendSharedFolderListing(requestId: String, requestedDocumentId: String = "") {
        val channel = controlChannel
        if (channel == null || channel.state() != DataChannel.State.OPEN) return
        try {
            val prefs = getSharedPreferences("MainActivity", MODE_PRIVATE)
            val rawUri = prefs.getString("sharedFolderUri", null)
            if (rawUri.isNullOrBlank()) {
                sendFileMessage(JSONObject().put("type", "files_error").put("requestId", requestId).put("error", "Choose a shared folder in the Android WebPhone app first."))
                return
            }
            val treeUri = android.net.Uri.parse(rawUri)
            val rootId = DocumentsContract.getTreeDocumentId(treeUri)
            val parentId = requestedDocumentId.ifBlank { rootId }
            // Resolve the requested folder through the granted SAF tree URI.
            val parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, parentId)
            contentResolver.query(parentUri, arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID), null, null, null)?.use { cursor ->
                if (!cursor.moveToFirst() || cursor.getString(0) != parentId) {
                    throw SecurityException("That folder is not available in the shared location.")
                }
            } ?: throw IllegalStateException("Could not open this folder.")
            val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentId)
            val projection = arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE,
                DocumentsContract.Document.COLUMN_SIZE,
                DocumentsContract.Document.COLUMN_LAST_MODIFIED
            )
            val entries = JSONArray()
            contentResolver.query(childrenUri, projection, null, null, null)?.use { cursor ->
                var count = 0
                while (cursor.moveToNext() && count < 80) {
                    val id = cursor.getString(0) ?: continue
                    val name = cursor.getString(1) ?: "Unnamed"
                    val mime = cursor.getString(2) ?: "application/octet-stream"
                    val size = if (cursor.isNull(3)) -1L else cursor.getLong(3)
                    val modified = if (cursor.isNull(4)) 0L else cursor.getLong(4)
                    entries.put(JSONObject()
                        .put("id", id)
                        .put("name", name.take(180))
                        .put("mimeType", mime)
                        .put("size", size)
                        .put("modified", modified)
                        .put("directory", mime == DocumentsContract.Document.MIME_TYPE_DIR))
                    count++
                }
            }
            sendFileMessage(JSONObject().put("type", "files_list").put("requestId", requestId).put("folderId", parentId).put("items", entries))
        } catch (e: Exception) {
            sendFileMessage(JSONObject().put("type", "files_error").put("requestId", requestId).put("error", e.message ?: "Could not read shared folder"))
        }
    }

    private fun sendFileMessage(message: JSONObject): Boolean {
        val bytes = message.toString().toByteArray(Charsets.UTF_8)
        if (bytes.size > 48 * 1024) return false
        val channel = controlChannel?.takeIf { it.state() == DataChannel.State.OPEN } ?: return false
        return channel.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false))
    }


    private fun downloadSharedFile(requestId: String, documentId: String, name: String, mimeType: String) {
        if (requestId.isBlank() || documentId.isBlank() || activeDownloadRequestId != null) return
        activeDownloadRequestId = requestId
        Thread {
            try {
                val raw = getSharedPreferences("MainActivity", MODE_PRIVATE).getString("sharedFolderUri", null)
                    ?: throw IllegalStateException("Choose a shared folder in Android first.")
                val treeUri = android.net.Uri.parse(raw)
                val documentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, documentId)
                val input = contentResolver.openInputStream(documentUri) ?: throw IllegalStateException("Could not open this file.")
                // Enforce the limit while reading, rather than after an unbounded read.
                val bytes = input.use {
                    val output = ByteArrayOutputStream()
                    val buffer = ByteArray(8192)
                    var total = 0
                    while (true) {
                        val count = it.read(buffer)
                        if (count < 0) break
                        total += count
                        if (total > 8 * 1024 * 1024) throw IllegalStateException("Files are limited to 8 MB per transfer.")
                        output.write(buffer, 0, count)
                    }
                    output.toByteArray()
                }
                sendFileMessage(JSONObject().put("type", "file_download_start").put("requestId", requestId)
                    .put("name", name.take(180)).put("mimeType", mimeType).put("size", bytes.size))
                var offset = 0
                var index = 0
                while (offset < bytes.size && !stopped && activeDownloadRequestId == requestId) {
                    val end = minOf(offset + 1800, bytes.size)
                    val data = Base64.encodeToString(bytes.copyOfRange(offset, end), Base64.NO_WRAP)
                    while (!stopped && (controlChannel?.bufferedAmount() ?: 0L) > 256 * 1024) Thread.sleep(10)
                    if (!sendFileMessage(JSONObject().put("type", "file_download_chunk").put("requestId", requestId)
                            .put("index", index++).put("data", data))) throw IllegalStateException("Transfer channel closed.")
                    offset = end
                }
                if (!stopped && activeDownloadRequestId == requestId) sendFileMessage(JSONObject().put("type", "file_download_end").put("requestId", requestId))
            } catch (e: Exception) {
                sendFileMessage(JSONObject().put("type", "file_transfer_error").put("requestId", requestId)
                    .put("error", e.message ?: "Download failed"))
            } finally {
                if (activeDownloadRequestId == requestId) activeDownloadRequestId = null
            }
        }.start()
    }

    private fun cancelFileTransfer(requestId: String) {
        if (requestId.isBlank()) return
        if (activeDownloadRequestId == requestId) activeDownloadRequestId = null
        if (uploadRequestId == requestId) {
            uploadRequestId = null
            uploadBuffer.reset()
            uploadExpectedBytes = 0
        }
        sendFileMessage(JSONObject().put("type", "file_transfer_cancelled").put("requestId", requestId))
    }


    private fun startFileUpload(command: JSONObject) {
        val requestId = command.optString("requestId")
        val name = command.optString("name").trim()
        val size = command.optLong("size", -1L)
        if (requestId.isBlank() || name.isBlank() || name.length > 180 || size < 0 || size > 8L * 1024 * 1024) {
            sendFileMessage(JSONObject().put("type", "file_transfer_error").put("requestId", requestId).put("error", "Invalid upload or file exceeds 8 MB."))
            return
        }
        if (uploadRequestId != null) {
            sendFileMessage(JSONObject().put("type", "file_transfer_error").put("requestId", requestId).put("error", "Another upload is already in progress. Wait for it to finish first."))
            return
        }
        if (getSharedPreferences("MainActivity", MODE_PRIVATE).getString("sharedFolderUri", null).isNullOrBlank()) {
            sendFileMessage(JSONObject().put("type", "file_transfer_error").put("requestId", requestId).put("error", "Choose a shared folder in Android first."))
            return
        }
        uploadRequestId = requestId
        uploadName = name.replace("/", "_").replace("\\", "_")
        uploadMimeType = command.optString("mimeType", "application/octet-stream").take(120)
        uploadExpectedBytes = size.toInt()
        uploadBuffer = ByteArrayOutputStream(uploadExpectedBytes.coerceAtMost(8 * 1024 * 1024))
        sendFileMessage(JSONObject().put("type", "file_upload_ready").put("requestId", requestId))
    }

    private fun appendFileUpload(command: JSONObject) {
        val requestId = command.optString("requestId")
        if (requestId != uploadRequestId) return
        try {
            val data = command.optString("data")
            if (data.length > 4000) throw IllegalArgumentException("Upload chunk too large.")
            val bytes = Base64.decode(data, Base64.DEFAULT)
            if (uploadBuffer.size() + bytes.size > uploadExpectedBytes || uploadBuffer.size() + bytes.size > 8 * 1024 * 1024) {
                throw IllegalArgumentException("Upload size exceeded.")
            }
            uploadBuffer.write(bytes)
        } catch (e: Exception) {
            uploadRequestId = null
            uploadBuffer.reset()
            sendFileMessage(JSONObject().put("type", "file_transfer_error").put("requestId", requestId).put("error", e.message ?: "Invalid upload data."))
        }
    }

    private fun finishFileUpload(requestId: String) {
        if (requestId.isBlank() || requestId != uploadRequestId) return
        try {
            val bytes = uploadBuffer.toByteArray()
            if (bytes.size != uploadExpectedBytes) throw IllegalStateException("Upload was incomplete. Please retry.")
            val raw = getSharedPreferences("MainActivity", MODE_PRIVATE).getString("sharedFolderUri", null)
                ?: throw IllegalStateException("Shared folder access was removed.")
            val treeUri = android.net.Uri.parse(raw)
            val rootId = DocumentsContract.getTreeDocumentId(treeUri)
            val rootUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, rootId)
            val safeName = uploadName
            val target = DocumentsContract.createDocument(contentResolver, rootUri, uploadMimeType, safeName)
                ?: throw IllegalStateException("Could not create the file in the shared folder.")
            contentResolver.openOutputStream(target, "w")?.use { it.write(bytes) }
                ?: throw IllegalStateException("Could not write the uploaded file.")
            sendFileMessage(JSONObject().put("type", "file_upload_complete").put("requestId", requestId).put("name", safeName))
        } catch (e: Exception) {
            sendFileMessage(JSONObject().put("type", "file_transfer_error").put("requestId", requestId).put("error", e.message ?: "Upload failed"))
        } finally {
            uploadRequestId = null
            uploadBuffer.reset()
            uploadExpectedBytes = 0
        }
    }

    private fun handleSignal(message: JSONObject) {
        when (message.optString("type")) {
            "offer" -> {
                val sdp = message.optString("sdp")
                if (sdp.isNotBlank()) {
                    remoteDescriptionPending = true
                    peer?.setRemoteDescription(object : SdpObserver {
                    override fun onSetSuccess() {
                        remoteDescriptionPending = false
                        applyPendingRemoteIce()
                        peer?.createAnswer(object : SdpObserver {
                            override fun onCreateSuccess(description: SessionDescription) {
                                peer?.setLocalDescription(object : SdpObserver {
                                    override fun onSetSuccess() {
                                        socket?.send(JSONObject().put("type", "answer").put("sdp", description.description).toString())
                                    }
                                    override fun onSetFailure(error: String) { broadcastError("ICE recovery answer failed: " + error) }
                                    override fun onCreateSuccess(p0: SessionDescription) {}
                                    override fun onCreateFailure(p0: String) {}
                                }, description)
                            }
                            override fun onSetSuccess() {}
                            override fun onCreateFailure(error: String) { broadcastError("ICE recovery answer failed: " + error) }
                            override fun onSetFailure(error: String) { broadcastError("ICE recovery answer failed: " + error) }
                        }, MediaConstraints())
                    }
                    override fun onSetFailure(error: String) {
                        remoteDescriptionPending = false
                        broadcastError("ICE recovery offer rejected: " + error)
                    }
                    override fun onCreateSuccess(p0: SessionDescription) {}
                    override fun onCreateFailure(p0: String) {}
                    }, SessionDescription(SessionDescription.Type.OFFER, sdp))
                }
            }
            "answer" -> {
                val sdp = message.optString("sdp")
                if (sdp.isNotBlank()) {
                    remoteDescriptionPending = true
                    peer?.setRemoteDescription(object : SdpObserver {
                    override fun onSetSuccess() {
                        remoteDescriptionPending = false
                        applyPendingRemoteIce()
                        broadcastStatus("Browser answer received")
                    }
                    override fun onSetFailure(error: String) {
                        remoteDescriptionPending = false
                        broadcastError(error)
                    }
                    override fun onCreateSuccess(p0: SessionDescription) {}
                    override fun onCreateFailure(p0: String) {}
                    }, SessionDescription(SessionDescription.Type.ANSWER, sdp))
                }
            }
            "ice" -> {
                val candidate = message.optString("candidate")
                if (candidate.isNotBlank()) {
                    val ice = IceCandidate(message.optString("sdpMid", "0"), message.optInt("sdpMLineIndex", 0), candidate)
                    if (peer?.remoteDescription != null && !remoteDescriptionPending) {
                        peer?.addIceCandidate(ice)
                    } else synchronized(pendingRemoteIce) { pendingRemoteIce.add(ice) }
                }
            }
            "hangup" -> { stopSharing(); stopSelf() }
        }
    }

    private fun applyPendingRemoteIce() {
        val queued = synchronized(pendingRemoteIce) {
            pendingRemoteIce.toList().also { pendingRemoteIce.clear() }
        }
        queued.forEach { candidate ->
            if (peer?.addIceCandidate(candidate) != true) {
                broadcastStatus("A remote ICE candidate was rejected")
            }
        }
    }

    private fun broadcastState(active: Boolean) = sendBroadcast(Intent(ACTION_STATE).setPackage(packageName).putExtra(EXTRA_ACTIVE, active))
    private fun broadcastStatus(value: String) = sendBroadcast(Intent(ACTION_STATE).setPackage(packageName).putExtra(EXTRA_STATUS, value))
    private fun broadcastError(value: String) = sendBroadcast(Intent(ACTION_STATE).setPackage(packageName).putExtra(EXTRA_ERROR, value))

    private fun stopSharing() {
        if (stopped) return
        stopped = true
        try { socket?.send(JSONObject().put("type", "hangup").toString()); socket?.close(1000, "Screen sharing stopped") } catch (_: Exception) {}
        try { capturer?.stopCapture() } catch (_: Exception) {}
        try { capturer?.dispose() } catch (_: Exception) {}
        controlChannel?.unregisterObserver(); controlChannel?.close(); controlChannel?.dispose()
        controlChannel = null
        videoTrack?.dispose(); videoSource?.dispose(); peer?.close(); peer?.dispose()
        textureHelper?.dispose(); factory?.dispose(); egl?.release()
        socket = null; capturer = null; videoTrack = null; videoSource = null; peer = null; textureHelper = null; factory = null; egl = null
        broadcastState(false)
        (getSystemService(NOTIFICATION_SERVICE) as NotificationManager).cancel(NOTIFICATION_ID)
        if (Build.VERSION.SDK_INT >= 24) stopForeground(STOP_FOREGROUND_REMOVE) else @Suppress("DEPRECATION") stopForeground(true)
    }

    override fun onDestroy() { try { unregisterReceiver(notificationReceiver) } catch (_: Exception) {}; stopSharing(); http.dispatcher.executorService.shutdown(); super.onDestroy() }

    companion object {
        const val ACTION_STOP = "com.webphone.companion.STOP_CAPTURE"
        const val ACTION_STATE = "com.webphone.companion.CAPTURE_STATE"
        const val EXTRA_ACTIVE = "active"
        const val EXTRA_STATUS = "status"
        const val EXTRA_ERROR = "error"
        const val EXTRA_RESULT_CODE = "result_code"
        const val EXTRA_RESULT_DATA = "result_data"
        const val EXTRA_API = "api"
        const val EXTRA_PAIR_ID = "pair_id"
        const val EXTRA_TOKEN = "token"
        private const val CHANNEL_ID = "webphone_screen_capture"
        private const val NOTIFICATION_ID = 7301
    }
}

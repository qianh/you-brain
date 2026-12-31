package ai.youbrain.mobile.service

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.RemoteInput
import androidx.core.content.ContextCompat
import ai.youbrain.mobile.MainActivity
import ai.youbrain.mobile.R
import ai.youbrain.mobile.UBrainApp
import ai.youbrain.mobile.data.ConnectionState
import ai.youbrain.mobile.data.MobilePushItem
import ai.youbrain.mobile.net.FileReceiveState
import ai.youbrain.mobile.net.FileReceiveStatus
import ai.youbrain.mobile.net.parseFileOffer
import ai.youbrain.mobile.ui.formatTransferBytes
import ai.youbrain.mobile.ui.evaluationDay
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

class RelayForegroundService : Service() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var stateJob: Job? = null
    private var switchJob: Job? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    @Volatile
    private var lastNetwork: Network? = null
    private var lastNotifiedText: String? = null
    private val json = Json { encodeDefaults = true }

    companion object {
        const val CHANNEL_KEEPALIVE = "ubrain_relay_keepalive"
        const val CHANNEL_PUSH = "ubrain_push_alerts"
        private const val LEGACY_ONGOING_NOTIFICATION_ID = 1001
        private const val ONGOING_NOTIFICATION_ID = 1002
        const val EXTRA_TAB = "extra_tab"
        const val EXTRA_DEVICE_ID = "extra_device_id"
        const val EXTRA_THREAD_URL = "extra_thread_url"
        const val EXTRA_FILE_ID = "extra_file_id"
        const val EXTRA_RELEASE_ID = "extra_release_id"
        const val EXTRA_MAIL_ID = "extra_mail_id"

        fun start(context: Context) {
            val intent = Intent(context, RelayForegroundService::class.java)
            ContextCompat.startForegroundService(context, intent)
        }

        fun stop(context: Context) {
            context.stopService(Intent(context, RelayForegroundService::class.java))
        }

        private fun keepAliveTitle(context: Context) = "${context.getString(R.string.app_name)} 后台连接"

        fun ensureChannels(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val keepalive = NotificationChannel(
                CHANNEL_KEEPALIVE,
                keepAliveTitle(context),
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                description = "保持与中转的长连接以实时接收推送与隧道访问"
                setShowBadge(false)
            }
            val push = NotificationChannel(
                CHANNEL_PUSH,
                "U-Brain 任务推送",
                NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                description = "接收 Alma、Herdr 待处理事项、T3、派活进展与记忆提醒"
            }
            nm.createNotificationChannel(keepalive)
            nm.createNotificationChannel(push)
        }
    }

    override fun onCreate() {
        super.onCreate()
        ensureChannels(this)
        val app = application as UBrainApp
        val repo = app.repository

        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        startForeground(ONGOING_NOTIFICATION_ID, buildOngoingNotification("正在连接中转…"))
        nm.cancel(LEGACY_ONGOING_NOTIFICATION_ID)

        repo.onNewLivePush = { item ->
            val category = when {
                item.evaluationDay() != null -> "evaluation"
                ai.youbrain.mobile.ui.MailLogic.parseLink(item) != null -> "mail"
                else -> "other"
            }
            if (repo.uiState.value.alertsEnabled(category)) postPushNotification(item)
        }
        repo.onFileReceive = { item, file ->
            if (repo.uiState.value.alertsEnabled("files")) postFileNotification(item, file)
        }
        repo.onReleaseChange = { device, release ->
            if (repo.uiState.value.alertsEnabled("release")) {
                postWorkspaceAlert("release", device, "DPaas 发布", release.label, release.id)
            }
        }

        stateJob = serviceScope.launch {
            val reviews = mutableMapOf<String, Set<String>>()
            repo.uiState.collectLatest { state ->
                if (!state.enrolled) reviews.clear()
                for ((device, entry) in state.todoBoards) {
                    val board = entry.board ?: continue
                    val ids = board.tasks.filter { it.status == "review" }.mapTo(mutableSetOf()) { it.id }
                    val previous = reviews.put(device, ids) ?: continue
                    if (state.enrolled && state.alertsEnabled("todo") && ids.any { it !in previous }) {
                        postWorkspaceAlert("todos", device, "开发 TODO", "${ids.size} 项任务待核对")
                    }
                }
                val text = when {
                    !state.enrolled -> "尚未入网"
                    state.connectionState == ConnectionState.OK -> {
                        val onlineCount = state.relayState.devices.count { it.online && it.id != state.deviceId }
                        "已连接中转 · 在线设备 $onlineCount 台"
                    }
                    state.connectionState == ConnectionState.CONNECTING -> "正在连接中转…"
                    state.connectionState == ConnectionState.ERROR -> state.connectionError ?: "连接断开，等待重连…"
                    else -> "已断开"
                }
                if (text != lastNotifiedText) {
                    lastNotifiedText = text
                    nm.notify(ONGOING_NOTIFICATION_ID, buildOngoingNotification(text))
                }
            }
        }

        serviceScope.launch {
            while (true) {
                delay(15_000)
                val state = repo.uiState.value
                if (state.enrolled && state.backgroundKeepAlive && state.connectionState == ConnectionState.OK &&
                    state.alertsEnabled("release")) {
                    val online = repo.managedDevices().filter { it.online }.mapTo(mutableSetOf()) { it.id }
                    repo.releases.pollPending(online, this)
                }
            }
        }
        registerNetworkWatcher()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        return START_STICKY
    }

    override fun onDestroy() {
        val repo = (application as UBrainApp).repository
        repo.onNewLivePush = null
        repo.onFileReceive = null
        repo.onReleaseChange = null
        unregisterNetworkWatcher()
        switchJob?.cancel()
        stateJob?.cancel()
        serviceScope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun registerNetworkWatcher() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val repo = (application as UBrainApp).repository
                val prev = lastNetwork
                if (prev == null) {
                    lastNetwork = network
                    repo.reconnectIfDisconnected()
                    return
                }
                if (prev != network) {
                    lastNetwork = network
                    switchJob?.cancel()
                    switchJob = serviceScope.launch {
                        delay(400L)
                        repo.reconnectNow()
                    }
                }
            }
        }
        networkCallback = cb
        runCatching { cm.registerDefaultNetworkCallback(cb) }
    }

    private fun unregisterNetworkWatcher() {
        val cb = networkCallback ?: return
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        runCatching { cm.unregisterNetworkCallback(cb) }
        networkCallback = null
    }

    private fun buildOngoingNotification(contentText: String): Notification {
        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, CHANNEL_KEEPALIVE)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(keepAliveTitle(this))
            .setContentText(contentText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openIntent)
            .build()
    }

    private var lastFilePercent = HashMap<Int, Int>()

    /** 电脑发来的文件：同一条通知从进度更新到结果，点开直接打开文件或回到「消息」页。 */
    private fun postFileNotification(item: MobilePushItem, file: FileReceiveState) {
        val notificationId = (2000 + (item.seq % 10000)).toInt()
        val percent = if (file.size > 0) (file.received * 100 / file.size).toInt() else 0
        synchronized(lastFilePercent) {
            if (file.status == FileReceiveStatus.RECEIVING) {
                // 系统会限制更新过快的通知，进度没变就不刷。
                if (lastFilePercent[notificationId] == percent) return
                lastFilePercent[notificationId] = percent
            } else {
                lastFilePercent.remove(notificationId)
            }
        }
        val openIntent = PendingIntent.getActivity(
            this,
            notificationId,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_TAB, "pushes")
                if (file.status == FileReceiveStatus.DONE) putExtra(EXTRA_FILE_ID, parseFileOffer(item)?.id)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val sender = (application as UBrainApp).repository.resolveDisplayName(item.deviceId, item.deviceName)
        val receiving = file.status == FileReceiveStatus.RECEIVING
        val text = when (file.status) {
            FileReceiveStatus.WAITING -> "${formatTransferBytes(file.size)}，点按查看并接收"
            FileReceiveStatus.RECEIVING -> "正在接收… $percent%"
            FileReceiveStatus.DONE -> "${ai.youbrain.mobile.net.savedPlaceLabel}，点按打开"
            FileReceiveStatus.FAILED -> "接收失败：${file.error.orEmpty()}"
        }
        val builder = NotificationCompat.Builder(this, CHANNEL_PUSH)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("$sender · ${item.title}")
            .setContentText(text)
            .setOngoing(receiving)
            .setSilent(receiving)
            .setAutoCancel(!receiving)
            .setContentIntent(openIntent)
        if (receiving) builder.setProgress(100, percent, file.received == 0L)
        runCatching { NotificationManagerCompat.from(this).notify(notificationId, builder.build()) }
    }

    private fun postWorkspaceAlert(tab: String, device: String, title: String, message: String, id: String? = null) {
        val key = "$tab/$device/${id.orEmpty()}"
        val open = PendingIntent.getActivity(this, key.hashCode(), Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_TAB, tab)
            putExtra(EXTRA_DEVICE_ID, device)
            if (id != null) putExtra(EXTRA_RELEASE_ID, id)
        }, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val alert = NotificationCompat.Builder(this, CHANNEL_PUSH).setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(title).setContentText(message).setContentIntent(open)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE).setAutoCancel(true).build()
        runCatching { NotificationManagerCompat.from(this).notify(key, 0, alert) }
    }

    private fun postPushNotification(item: MobilePushItem) {
        val almaKey = item.almaKey
        val notificationId = (2000 + (item.seq % 10000)).toInt()
        val mailLink = ai.youbrain.mobile.ui.MailLogic.parseLink(item)
        val targetTab = when {
            item.kind == "community" -> "community"
            almaKey != null -> "alma"
            mailLink != null -> "mail"
            item.kind == "t3" || !item.threadId.isNullOrBlank() -> "t3"
            else -> "pushes"
        }
        val openIntent = PendingIntent.getActivity(
            this,
            notificationId,
            Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_TAB, targetTab)
                putExtra("communityId", item.communityId)
                putExtra(EXTRA_DEVICE_ID, item.deviceId)
                putExtra(EXTRA_THREAD_URL, item.link)
                if (mailLink != null) putExtra(EXTRA_MAIL_ID, mailLink.id)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val senderLabel = (application as UBrainApp).repository.resolveDisplayName(item.deviceId, item.deviceName)
        val bodyText = item.body.ifBlank { item.title }
        val builder = NotificationCompat.Builder(this, CHANNEL_PUSH)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("$senderLabel · ${item.title}")
            .setContentText(bodyText)
            .setStyle(NotificationCompat.BigTextStyle().bigText(bodyText))
            .setOnlyAlertOnce(almaKey != null)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(openIntent)

        if (!item.replyToken.isNullOrBlank()) {
            val remoteInput = RemoteInput.Builder(PushReplyReceiver.KEY_REPLY_TEXT)
                .setLabel("回复到 $senderLabel…")
                .build()
            val replyIntent = Intent(this, PushReplyReceiver::class.java).apply {
                putExtra(PushReplyReceiver.EXTRA_PUSH_JSON, json.encodeToString(item))
                putExtra(PushReplyReceiver.EXTRA_NOTIFICATION_ID, notificationId)
            }
            val replyPending = PendingIntent.getBroadcast(
                this,
                notificationId + 20_000,
                replyIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
            )
            val action = NotificationCompat.Action.Builder(
                0,
                "快捷回复",
                replyPending,
            )
                .addRemoteInput(remoteInput)
                .setAllowGeneratedReplies(true)
                .build()
            builder.addAction(action)
        }

        runCatching {
            if (almaKey != null) NotificationManagerCompat.from(this).notify(almaKey, 0, builder.build())
            else NotificationManagerCompat.from(this).notify(notificationId, builder.build())
        }
    }
}

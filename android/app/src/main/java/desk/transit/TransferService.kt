package desk.transit

import android.app.*
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.SystemClock
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

private const val CHANNEL = "transfers"
private const val NOTIFICATION = 1
private const val STOP = "desk.transit.STOP"
private const val FLAGS = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
private const val TITLE = "文件传输台"
private const val STOP_IMPORT = "停止共享时会尝试取消当前导入"

private fun DeskState.importNotice(compact: Boolean = false): String? {
    if (!ready || stopping || starting) return null
    return when (importProgress?.phase) {
        ImportPhase.Preparing, ImportPhase.Copying -> when {
            !running -> "正在导入"
            compact -> "停止可能取消导入"
            else -> STOP_IMPORT
        }
        ImportPhase.Cancelling -> "正在取消导入…"
        ImportPhase.Publishing -> "正在添加到共享文件…"
        null -> null
    }
}

internal data class TransferNotice(val title: String, val text: String, val canStop: Boolean)

internal fun DeskState.transferNotice(): TransferNotice {
    if (stopUnconfirmed) return TransferNotice(TITLE, STOP_UNCONFIRMED, canStop = false)
    if (retrying) return TransferNotice(if (importProgress?.canCancel == true) STOP_IMPORT else TITLE,
        SNAPSHOT_RETRY, canStop = true)
    val address = addresses.firstOrNull { it.isNotBlank() }
    val access = when {
        host != Loopback -> address ?: "共享已开启"
        address == null -> "仅本机可访问"
        else -> "仅本机可访问 · $address"
    }
    val status = when {
        waitingForTransfers -> "正在等待 $active 项传输完成"
        draining && active > 0 -> "正在停止共享 · $active 项传输未结束"
        stopping -> "正在停止共享…"
        active == 0 -> access
        else -> "$access · $active 项传输中"
    }
    return TransferNotice(importNotice() ?: TITLE, status, canStop = running && !stopping && !waitingForTransfers)
}

internal data class TransferTileInfo(val state: Int, val label: String, val subtitle: String?, val description: String)

internal fun DeskState.transferTileInfo(hasSubtitle: Boolean): TransferTileInfo {
    val state = when {
        !ready || stopping || waitingForTransfers || busy || (!running && importing) -> Tile.STATE_UNAVAILABLE
        running -> Tile.STATE_ACTIVE
        else -> Tile.STATE_INACTIVE
    }
    val notice = importNotice(compact = true)
    val short = when {
        starting -> "正在开启"
        stopUnconfirmed -> "停止状态待确认"
        waitingForTransfers -> "等待传输完成"
        stopping -> "正在停止"
        !ready -> "状态未知"
        notice != null -> notice
        busy -> "正在处理"
        running -> "轻触停止"
        host.isBlank() -> "请连接 Wi-Fi"
        else -> "轻触开启"
    }
    val label = if (!hasSubtitle && (notice != null || waitingForTransfers || stopping)) short else TITLE
    return TransferTileInfo(state, label, short.takeIf { hasSubtitle }, "$TITLE，${importNotice() ?: short}")
}

class TransferService : Service() {
    private val desk get() = (application as DeskApplication).desk
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val notifications by lazy { checkNotNull(getSystemService(NotificationManager::class.java)) }
    private var owner: String? = null

    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        if (action?.startsWith("$STOP.") == true) {
            val id = owner
            if (id == null) stopSelf(startId)
            else if (action == "$STOP.$id") {
                if (desk.state.value.starting) shutdown() else desk.stop(id)
            }
            return START_NOT_STICKY
        }
        if (owner != null) {
            desk.message("共享正在停止，请稍后再开启。")
            return START_NOT_STICKY
        }
        val id = intent?.getStringExtra("serviceId")
        val host = intent?.getStringExtra("host")
        if (intent == null || host == null || id == null || id != desk.state.value.serviceId) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        owner = id
        val port = intent.getIntExtra("port", 0)
        try {
            notifications.createNotificationChannel(NotificationChannel(CHANNEL, "传输服务", NotificationManager.IMPORTANCE_LOW))
            val initial = notification(TransferNotice(TITLE, "正在开启共享…", canStop = true))
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION, initial, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            } else {
                startForeground(NOTIFICATION, initial)
            }
        } catch (_: RuntimeException) {
            desk.message("系统限制了后台传输，请稍后在应用前台重试。")
            stopSelf()
            return START_NOT_STICKY
        }
        scope.launch {
            desk.start(id, host, port)
            // Phase changes should not wait for a poll, and byte progress must
            // neither post new notifications nor reset the polling deadline.
            val notices = launch {
                desk.state.map { state ->
                    if (state.serviceId == id && (state.running || state.stopping)) state.transferNotice() else null
                }.distinctUntilChanged().collect { notice ->
                    if (notice != null) runCatching { notifications.notify(NOTIFICATION, notification(notice)) }
                }
            }
            while (isActive) {
                val state = desk.state.value
                if (state.serviceId != id || (state.ready && !state.running && !state.draining)) break
                // Tear down immediately after a manual stop instead of leaving
                // the old notification and service alive until the next tick.
                // Extra refreshes can't postpone the first failed read's deadline.
                val wait = state.retryUntilMs?.let { minOf(POLL_MS, it - SystemClock.elapsedRealtime()) } ?: POLL_MS
                withTimeoutOrNull(wait) {
                    desk.state.first { it.serviceId != id || (it.ready && !it.running && !it.draining) }
                }
                desk.poll(id)
            }
            notices.cancel()
            shutdown()
        }
        return START_NOT_STICKY
    }

    private fun notification(notice: TransferNotice): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), FLAGS)
        val builder = Notification.Builder(this, CHANNEL)
            .apply {
                if (Build.VERSION.SDK_INT >= 31) setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
            }
            .setSmallIcon(R.drawable.ic_transfer)
            .setContentTitle(notice.title)
            .setContentText(notice.text)
            .setStyle(Notification.BigTextStyle().bigText(notice.text))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(open)
        if (notice.canStop) {
            // Scope Stop by action: FLAG_UPDATE_CURRENT must not retarget an old notification.
            val stop = PendingIntent.getService(this, 1, Intent(this, TransferService::class.java).setAction("$STOP.$owner"), FLAGS)
            builder.addAction(Notification.Action.Builder(null, "停止共享", stop).build())
        }
        return builder.build()
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        desk.message("已达到系统允许的后台传输时长，正在停止共享。")
        desk.stop(owner, immediate = true)
        shutdown()
    }

    private fun shutdown() {
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        scope.cancel()
        owner?.let { desk.stop(it, release = true) }
        super.onDestroy()
    }
}

class TransferTile : TileService() {
    private val desk get() = (application as DeskApplication).desk
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var watcher: Job? = null

    override fun onStartListening() {
        super.onStartListening()
        desk.refresh()
        watcher?.cancel()
        watcher = scope.launch {
            desk.state.map { it.transferTileInfo(Build.VERSION.SDK_INT >= 29) }.distinctUntilChanged().collect { info ->
                qsTile?.apply {
                    state = info.state
                    label = info.label
                    contentDescription = info.description
                    if (Build.VERSION.SDK_INT >= 29) subtitle = info.subtitle
                    updateTile()
                }
            }
        }
    }

    override fun onStopListening() {
        watcher?.cancel()
        super.onStopListening()
    }

    override fun onClick() {
        super.onClick()
        val owner = desk.state.value.serviceId
        if (isLocked) unlockAndRun { toggle(owner) } else toggle(owner)
    }

    @Suppress("DEPRECATION")
    private fun toggle(owner: String?) {
        val state = desk.state.value
        if (!state.ready || state.stopping || state.busy || owner != state.serviceId) return
        if (state.running) {
            desk.stop(owner)
        } else if (state.canStart) {
            val launch = Intent(this, TileStartActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (Build.VERSION.SDK_INT >= 34) startActivityAndCollapse(PendingIntent.getActivity(this, 2, launch, FLAGS))
            else startActivityAndCollapse(launch)
        }
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }
}

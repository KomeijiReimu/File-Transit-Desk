package desk.transit

import android.app.*
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first

private const val CHANNEL = "transfers"
private const val NOTIFICATION = 1
private const val STOP = "desk.transit.STOP"
private const val FLAGS = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT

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
            val initial = notification("正在开启共享…")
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
            var previous = ""
            while (isActive) {
                val state = desk.state.value
                if (state.serviceId != id || !state.ready || (!state.running && !state.draining)) break
                val address = state.addresses.firstOrNull { it.isNotBlank() }
                val access = when {
                    state.host != Loopback -> address ?: "共享已开启"
                    address == null -> "仅本机可访问"
                    else -> "仅本机可访问 · $address"
                }
                val status = when {
                    state.draining && state.active > 0 -> "正在等待 ${state.active} 项传输完成"
                    state.stopping -> "正在停止共享…"
                    state.active == 0 -> access
                    else -> "$access · ${state.active} 项传输中"
                }
                if (previous != status) {
                    runCatching { notifications.notify(NOTIFICATION, notification(status)) }
                    previous = status
                }
                // Tear down immediately after a manual stop instead of leaving
                // the old notification and service alive until the next tick.
                withTimeoutOrNull(1500) { desk.state.first { !it.running && !it.draining } }
                desk.poll(id)
            }
            shutdown()
        }
        return START_NOT_STICKY
    }

    private fun notification(status: String): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), FLAGS)
        // PendingIntent identity excludes extras. Scope Stop by action so an old
        // notification can never be retargeted by FLAG_UPDATE_CURRENT.
        val stop = PendingIntent.getService(this, 1, Intent(this, TransferService::class.java).setAction("$STOP.$owner"), FLAGS)
        return Notification.Builder(this, CHANNEL)
            .apply {
                if (Build.VERSION.SDK_INT >= 31) setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
            }
            .setSmallIcon(R.drawable.ic_transfer)
            .setContentTitle("文件传输台")
            .setContentText(status)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setContentIntent(open)
            .addAction(Notification.Action.Builder(null, "停止共享", stop).build())
            .build()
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
            desk.state.collect { snapshot ->
                qsTile?.apply {
                    this.state = when {
                        !snapshot.ready || snapshot.stopping || snapshot.busy || (!snapshot.running && snapshot.importing) -> Tile.STATE_UNAVAILABLE
                        snapshot.running -> Tile.STATE_ACTIVE
                        else -> Tile.STATE_INACTIVE
                    }
                    if (Build.VERSION.SDK_INT >= 29) subtitle = when {
                        snapshot.starting -> "正在开启"
                        snapshot.stopping -> "正在停止"
                        !snapshot.ready -> "状态未知"
                        snapshot.running -> "轻触停止"
                        snapshot.importing -> "正在导入"
                        snapshot.host.isBlank() -> "请连接 Wi-Fi"
                        else -> "轻触开启"
                    }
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

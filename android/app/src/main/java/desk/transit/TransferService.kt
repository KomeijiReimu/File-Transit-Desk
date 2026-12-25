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
    private var started = false

    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == STOP) {
            desk.stop()
            if (!started) stopSelf()
            return START_NOT_STICKY
        }
        if (started) return START_NOT_STICKY
        val host = intent?.getStringExtra("host")
        if (intent == null || host == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        val port = intent.getIntExtra("port", 0)
        try {
            notifications.createNotificationChannel(NotificationChannel(CHANNEL, "传输服务", NotificationManager.IMPORTANCE_LOW))
            val initial = notification("正在启动…")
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
        started = true
        scope.launch {
            desk.start(host, port)
            var previous = ""
            while (isActive) {
                val state = desk.state.value
                if (!state.ready || (!state.running && !state.stopping)) break
                val status = if (state.stopping) "正在停止…" else "${state.addresses.firstOrNull().orEmpty()} · ${state.active} 项传输中"
                if (previous != status) {
                    runCatching { notifications.notify(NOTIFICATION, notification(status)) }
                    previous = status
                }
                // Tear down immediately after a manual stop instead of leaving
                // the old notification and service alive until the next tick.
                withTimeoutOrNull(1500) { desk.state.first { !it.running && !it.stopping } }
                desk.poll()
            }
            shutdown()
        }
        return START_NOT_STICKY
    }

    private fun notification(status: String): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), FLAGS)
        val stop = PendingIntent.getService(this, 1, Intent(this, TransferService::class.java).setAction(STOP), FLAGS)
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
            .addAction(Notification.Action.Builder(null, "停止服务", stop).build())
            .build()
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        desk.message("已达到系统允许的后台传输时长，服务已停止。")
        shutdown()
    }

    private fun shutdown() {
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    override fun onDestroy() {
        scope.cancel()
        if (started && (desk.state.value.running || desk.state.value.busy || !desk.state.value.ready)) desk.stop()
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
                        !snapshot.ready || snapshot.stopping || snapshot.busy -> Tile.STATE_UNAVAILABLE
                        snapshot.running -> Tile.STATE_ACTIVE
                        else -> Tile.STATE_INACTIVE
                    }
                    if (Build.VERSION.SDK_INT >= 29) subtitle = when {
                        snapshot.stopping -> "正在停止"
                        !snapshot.ready -> "状态未知"
                        snapshot.running -> "轻触停止"
                        else -> "轻触启动"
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
        if (isLocked) unlockAndRun { toggle() } else toggle()
    }

    @Suppress("DEPRECATION")
    private fun toggle() {
        val state = desk.state.value
        if (!state.ready || state.stopping || state.busy) return
        if (state.running) {
            desk.stop()
        } else {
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

package com.zgs7157.crossdrop

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager

/** 传输期间前台服务 + CPU/Wi-Fi 唤醒锁，锁屏后继续传大文件 */
class TransferKeepAliveService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        val channelId = "crossdrop_transfer"
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val ch = NotificationChannel(channelId, "文件传输保活", NotificationManager.IMPORTANCE_LOW)
            ch.description = "传输大文件时保持后台连接不断开"
            nm.createNotificationChannel(ch)
        }
        val piFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        val tap = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), piFlags)
        val notification: Notification = Notification.Builder(this, channelId)
            .setSmallIcon(R.drawable.ic_stat_transfer)
            .setContentTitle("CrossDrop 正在传输文件")
            .setContentText("点击返回传输界面；锁屏期间将保持连接")
            .setOngoing(true)
            .setContentIntent(tap)
            .build()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }

        if (wakeLock?.isHeld != true) {
            val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "crossdrop:transfer").apply { acquire() }
        }
        if (wifiLock?.isHeld != true) {
            val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
            @Suppress("DEPRECATION")
            wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "crossdrop:wifi").apply { acquire() }
        }
        return START_STICKY
    }

    override fun onDestroy() {
        try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (_: Exception) {}
        try { if (wifiLock?.isHeld == true) wifiLock?.release() } catch (_: Exception) {}
        wakeLock = null
        wifiLock = null
        super.onDestroy()
    }

    companion object {
        private const val ACTION_STOP = "com.zgs7157.crossdrop.STOP_KEEPALIVE"
        private const val NOTIFICATION_ID = 4100

        fun setRunning(context: Context, active: Boolean) {
            try {
                if (active) {
                    val intent = Intent(context, TransferKeepAliveService::class.java).apply {
                        action = "com.zgs7157.crossdrop.START_KEEPALIVE"
                    }
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) context.startForegroundService(intent)
                    else context.startService(intent)
                } else {
                    context.stopService(Intent(context, TransferKeepAliveService::class.java))
                }
            } catch (_: Exception) {
                // 降级处理，不因为保活服务异常影响主流程
            }
        }
    }
}

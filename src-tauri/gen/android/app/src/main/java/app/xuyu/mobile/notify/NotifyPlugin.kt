package app.xuyu.mobile.notify

import android.Manifest
import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class NotifyArgs {
    var title: String = "絮语"
    var body: String = ""
    var tag: String = "xuyu"
}

/**
 * 絮语系统通知插件（M4 审计① P1）：真发系统通知 + 运行时申请 POST_NOTIFICATIONS。
 * 提示音文件（notify.mp3）由前端 App 内播放；系统通知走通知渠道默认声音。
 */
@TauriPlugin
class NotifyPlugin(private val activity: Activity) : Plugin(activity) {

    companion object {
        private const val CHANNEL_ID = "xuyu_messages"
        private const val PERMISSION_CODE = 2049
        private var lastPermissionResult: Boolean? = null
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            val manager = activity.getSystemService(NotificationManager::class.java)
            if (manager.getNotificationChannel(CHANNEL_ID) == null) {
                val channel = NotificationChannel(
                    CHANNEL_ID,
                    "新消息",
                    NotificationManager.IMPORTANCE_HIGH
                )
                channel.description = "朋友回复与提醒"
                manager.createNotificationChannel(channel)
            }
        }
    }

    private fun isGranted(): Boolean {
        if (Build.VERSION.SDK_INT < 33) return true
        return ContextCompat.checkSelfPermission(
            activity, Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
    }

    @Command
    fun notify(invoke: Invoke) {
        val args = invoke.parseArgs(NotifyArgs::class.java)
        if (!isGranted()) {
            val ret = JSObject()
            ret.put("sent", false)
            ret.put("reason", "permission")
            invoke.resolve(ret)
            return
        }
        ensureChannel()
        val notification = NotificationCompat.Builder(activity, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle(args.title)
            .setContentText(args.body)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .build()
        NotificationManagerCompat.from(activity).notify(args.tag, 2049, notification)
        val ret = JSObject()
        ret.put("sent", true)
        invoke.resolve(ret)
    }

    @Command
    fun requestPermission(invoke: Invoke) {
        if (isGranted()) {
            val ret = JSObject()
            ret.put("granted", true)
            invoke.resolve(ret)
            return
        }
        if (Build.VERSION.SDK_INT >= 33) {
            ActivityCompat.requestPermissions(
                activity,
                arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                PERMISSION_CODE
            )
            val ret = JSObject()
            ret.put("granted", false)
            ret.put("requested", true)
            invoke.resolve(ret)
        } else {
            val ret = JSObject()
            ret.put("granted", true)
            ret.put("requested", false)
            invoke.resolve(ret)
        }
    }

    @Command
    fun isGranted(invoke: Invoke) {
        val ret = JSObject()
        ret.put("granted", isGranted())
        invoke.resolve(ret)
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == PERMISSION_CODE) {
            lastPermissionResult = grantResults.isNotEmpty() &&
                grantResults[0] == PackageManager.PERMISSION_GRANTED
        }
    }
}

package app.xuyu.mobile.notify

import android.Manifest
import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.RingtoneManager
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
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@InvokeArg
class NotifyArgs {
    var title: String = "絮语"
    var body: String = ""
    var tag: String = "xuyu"
    // C 组审计：提示音/振动设置此前不传 Kotlin，系统通知永远按渠道默认响+振，
    // 与前端「无声/关振动」设置不一致。默认值保持旧调用方（Rust 桥未传参）行为；
    // 前端/Rust 需把 notify.sound_choice / notify.vibrate 映射进来（见报告）。
    var sound: Boolean = true
    var vibrate: Boolean = true
}

/**
 * 絮语系统通知插件（M4 审计① P1）：真发系统通知 + 运行时申请 POST_NOTIFICATIONS。
 *
 * C 组审计修复：
 * - 点击跳转：旧实现无 contentIntent，点通知只消失不进 App；现 PendingIntent 回主 Activity
 *   （singleTask + CLEAR_TOP，回来仍走应用锁 onStart 判定，不构成绕过）；
 * - 不再全通知共用 tag+id=2049 互相覆盖：每条唯一 id，3 秒内同标题同正文去重；
 * - 声音/振动按 sound/vibrate 选渠道（渠道属性创建后不可改，故四组合四渠道）；
 *   App 在前台时走静默渠道（前端已按设置播提示音/振动，防双响）；
 * - 权限：isGranted 同时查 areNotificationsEnabled（系统设置里关通知也要如实报）；
 *   requestPermission 等用户在系统弹窗作出决定后再 resolve（旧实现立即回
 *   granted=false，前端状态与真实授权不一致）；永久拒绝时回 reason=permanent_denied；
 * - 锁屏隐私：VISIBILITY_PRIVATE + 通用 publicVersion（旧 SECRET 连「有新消息」都不显示）。
 * 进程被杀后无推送通道（无 FCM），回复通知只在进程存活时发出，属固有限制。
 */
@TauriPlugin
class NotifyPlugin(private val activity: Activity) : Plugin(activity) {

    companion object {
        private const val CHANNEL_SOUND_VIBRATE = "xuyu_messages"
        private const val CHANNEL_SOUND = "xuyu_messages_sound"
        private const val CHANNEL_VIBRATE = "xuyu_messages_vibrate"
        private const val CHANNEL_SILENT = "xuyu_messages_silent"
        private const val PERMISSION_CODE = 2049
        private const val PREFS_NAME = "xuyu_notify_config"
        private val nextId = AtomicInteger((System.currentTimeMillis() / 1000L).toInt())
    }

    private val prefs by lazy {
        activity.applicationContext.getSharedPreferences(
            PREFS_NAME, android.content.Context.MODE_PRIVATE
        )
    }

    // 前台判定：Activity resumed 计数（单 Activity 应用）。
    @Volatile
    private var resumedCount = 0

    // 权限弹窗期间的 pause/resume 观测，供 requestPermission 判断用户已作决定。
    @Volatile
    private var sawPauseAfterRequest = false

    @Volatile
    private var resumedAfterRequestAtMs = 0L

    private val lifecycleCallbacks = object : android.app.Application.ActivityLifecycleCallbacks {
        override fun onActivityResumed(a: Activity) {
            if (a === activity) {
                resumedCount++
                if (sawPauseAfterRequest) {
                    resumedAfterRequestAtMs = android.os.SystemClock.elapsedRealtime()
                }
            }
        }

        override fun onActivityPaused(a: Activity) {
            if (a === activity) {
                if (resumedCount > 0) resumedCount--
                sawPauseAfterRequest = true
            }
        }

        override fun onActivityCreated(a: Activity, savedInstanceState: android.os.Bundle?) {}
        override fun onActivityStarted(a: Activity) {}
        override fun onActivityStopped(a: Activity) {}
        override fun onActivitySaveInstanceState(a: Activity, outState: android.os.Bundle) {}
        override fun onActivityDestroyed(a: Activity) {
            if (a === activity) {
                activity.application.unregisterActivityLifecycleCallbacks(this)
            }
        }
    }

    init {
        activity.application.registerActivityLifecycleCallbacks(lifecycleCallbacks)
    }

    private fun ensureChannels() {
        if (Build.VERSION.SDK_INT < 26) return
        val manager = activity.getSystemService(NotificationManager::class.java) ?: return
        fun create(id: String, name: String, sound: Boolean, vibrate: Boolean, importance: Int) {
            if (manager.getNotificationChannel(id) != null) return
            val channel = NotificationChannel(id, name, importance)
            channel.description = "朋友回复与提醒"
            channel.lockscreenVisibility = NotificationCompat.VISIBILITY_PRIVATE
            if (sound) {
                channel.setSound(
                    RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION),
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build()
                )
            } else {
                channel.setSound(null, null)
            }
            channel.enableVibration(vibrate)
            if (vibrate) channel.vibrationPattern = longArrayOf(0, 120, 80, 120)
            manager.createNotificationChannel(channel)
        }
        create(
            CHANNEL_SOUND_VIBRATE, "新消息", sound = true, vibrate = true,
            NotificationManager.IMPORTANCE_HIGH
        )
        create(
            CHANNEL_SOUND, "新消息（仅提示音）", sound = true, vibrate = false,
            NotificationManager.IMPORTANCE_HIGH
        )
        create(
            CHANNEL_VIBRATE, "新消息（仅振动）", sound = false, vibrate = true,
            NotificationManager.IMPORTANCE_HIGH
        )
        create(
            CHANNEL_SILENT, "新消息（静默）", sound = false, vibrate = false,
            NotificationManager.IMPORTANCE_DEFAULT
        )
    }

    private fun hasPermission(): Boolean {
        if (Build.VERSION.SDK_INT < 33) return true
        return ContextCompat.checkSelfPermission(
            activity, Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
    }

    /** 权限 + 系统设置总开关都开才算真能发（旧实现只查权限，关通知后仍报 granted）。 */
    private fun isGranted(): Boolean =
        hasPermission() && NotificationManagerCompat.from(activity).areNotificationsEnabled()

    // 3 秒去重窗口：同一回复事件被重复投递时不刷屏。
    private var lastDedupeKey: String? = null
    private var lastDedupeAtMs = 0L

    @Command
    fun notify(invoke: Invoke) {
        val args = invoke.parseArgs(NotifyArgs::class.java)
        if (!isGranted()) {
            val ret = JSObject()
            ret.put("sent", false)
            ret.put("reason", if (hasPermission()) "disabled" else "permission")
            invoke.resolve(ret)
            return
        }
        // IPC 入参限长，防异常长文本撑爆通知栏/系统 binder。
        val title = args.title.trim().take(100).ifEmpty { "絮语" }
        val body = args.body.trim().take(500)
        val dedupeKey = "$title\u0000$body"
        synchronized(this) {
            val now = android.os.SystemClock.elapsedRealtime()
            if (dedupeKey == lastDedupeKey && now - lastDedupeAtMs < 3_000) {
                val ret = JSObject()
                ret.put("sent", false)
                ret.put("reason", "duplicate")
                invoke.resolve(ret)
                return
            }
            lastDedupeKey = dedupeKey
            lastDedupeAtMs = now
        }
        ensureChannels()
        val foreground = resumedCount > 0
        val channelId = when {
            foreground -> CHANNEL_SILENT
            args.sound && args.vibrate -> CHANNEL_SOUND_VIBRATE
            args.sound -> CHANNEL_SOUND
            args.vibrate -> CHANNEL_VIBRATE
            else -> CHANNEL_SILENT
        }
        val launchIntent = Intent(activity, activity.javaClass).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_CLEAR_TOP or
                Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("xuyu_notify_tag", args.tag.take(64))
        }
        val contentIntent = PendingIntent.getActivity(
            activity,
            PERMISSION_CODE,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val publicVersion = NotificationCompat.Builder(activity, channelId)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle("絮语")
            .setContentText("有新消息")
            .build()
        val builder = NotificationCompat.Builder(activity, channelId)
            .setSmallIcon(android.R.drawable.stat_notify_chat)
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(true)
            .setContentIntent(contentIntent)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            // 锁屏只显示通用文案，正文不泄露（旧 SECRET 连存在都不提示）。
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion)
            .setPriority(
                if (channelId == CHANNEL_SILENT) NotificationCompat.PRIORITY_DEFAULT
                else NotificationCompat.PRIORITY_HIGH
            )
        if (body.length > 40) {
            builder.setStyle(NotificationCompat.BigTextStyle().bigText(body))
        }
        // API 26 以下无渠道，声音/振动走 per-notification defaults（minSdk 29 实际不达）。
        if (Build.VERSION.SDK_INT < 26 && !foreground) {
            var defaults = 0
            if (args.sound) defaults = defaults or NotificationCompat.DEFAULT_SOUND
            if (args.vibrate) defaults = defaults or NotificationCompat.DEFAULT_VIBRATE
            builder.setDefaults(defaults)
        }
        val id = nextId.incrementAndGet()
        try {
            NotificationManagerCompat.from(activity).notify(args.tag.take(64), id, builder.build())
        } catch (e: SecurityException) {
            // 权限在检查与发送之间被撤销：如实回报，不抛崩。
            val ret = JSObject()
            ret.put("sent", false)
            ret.put("reason", "permission")
            invoke.resolve(ret)
            return
        }
        val ret = JSObject()
        ret.put("sent", true)
        ret.put("id", id)
        invoke.resolve(ret)
    }

    /**
     * 清空全部数据专用重置：清通知 prefs（权限申请标记）并撤下已发通知，
     * 回到首次使用状态。系统通知渠道与系统级权限属系统设置，不在此动。
     */
    @Command
    fun resetConfig(invoke: Invoke) {
        val committed = prefs.edit().clear().commit()
        if (!committed) {
            invoke.reject("通知配置重置失败")
            return
        }
        synchronized(this) {
            lastDedupeKey = null
            lastDedupeAtMs = 0
        }
        NotificationManagerCompat.from(activity).cancelAll()
        val ret = JSObject()
        ret.put("ok", true)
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
        if (Build.VERSION.SDK_INT < 33) {
            // 旧系统无运行时权限；未授予只可能是系统设置里关了通知。
            val ret = JSObject()
            ret.put("granted", false)
            ret.put("requested", false)
            ret.put("reason", "disabled")
            invoke.resolve(ret)
            return
        }
        // 永久拒绝（勾选不再询问/连拒两次）：再调 requestPermissions 不弹窗，
        // 旧实现仍回 requested=true 让前端误报「请在弹窗中允许」。
        val requestedBefore = prefs.getBoolean("permission_requested", false)
        if (requestedBefore && !ActivityCompat.shouldShowRequestPermissionRationale(
                activity, Manifest.permission.POST_NOTIFICATIONS
            )
        ) {
            val ret = JSObject()
            ret.put("granted", false)
            ret.put("requested", false)
            ret.put("reason", "permanent_denied")
            invoke.resolve(ret)
            return
        }
        sawPauseAfterRequest = false
        resumedAfterRequestAtMs = 0L
        activity.runOnUiThread {
            prefs.edit().putBoolean("permission_requested", true).apply()
            ActivityCompat.requestPermissions(
                activity,
                arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                PERMISSION_CODE
            )
        }
        // Tauri Plugin 基类无 onRequestPermissionsResult 钩子：轮询等用户决定后
        // 再 resolve，前端拿到的 granted 即真实结果（旧实现立即回 false）。
        val resolved = AtomicBoolean(false)
        Thread {
            val deadline = android.os.SystemClock.elapsedRealtime() + 90_000
            while (!resolved.get() && android.os.SystemClock.elapsedRealtime() < deadline) {
                if (isGranted()) break
                val resumedAt = resumedAfterRequestAtMs
                if (sawPauseAfterRequest && resumedAt > 0 &&
                    android.os.SystemClock.elapsedRealtime() - resumedAt > 800
                ) {
                    break // 弹窗已关且未授予 = 拒绝/取消
                }
                try {
                    Thread.sleep(250)
                } catch (_: InterruptedException) {
                    break
                }
            }
            if (resolved.compareAndSet(false, true)) {
                val ret = JSObject()
                ret.put("granted", isGranted())
                ret.put("requested", true)
                invoke.resolve(ret)
            }
        }.apply { isDaemon = true }.start()
    }

    @Command
    fun isGranted(invoke: Invoke) {
        val ret = JSObject()
        ret.put("granted", isGranted())
        ret.put("permission", hasPermission())
        ret.put("notificationsEnabled",
            NotificationManagerCompat.from(activity).areNotificationsEnabled())
        invoke.resolve(ret)
    }
}

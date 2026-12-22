package app.xuyu.mobile.applock

import android.app.Activity
import android.content.Context
import android.os.Build
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class LockConfigArgs {
    var enabled: Boolean = false
    var timing: String = "immediate"
}

@InvokeArg
class LockAuthArgs {
    var reason: String = "验证身份以解锁絮语"
}

/**
 * 絮语应用锁插件（M4 审计① P1）：系统生物识别 / 设备凭据（PIN / 图案）真锁。
 *
 * - 配置（enabled / timing）由前端设置页写入，存应用私有 SharedPreferences；
 * - 锁定时机由 Activity 生命周期驱动：冷启动恒锁；离开后三档 immediate=回来即锁、
 *   1m/5m=离开满 1/5 分钟回来才锁（旧 cold/background 迁移为 immediate）；
 * - 验证走 androidx.biometric BiometricPrompt，无指纹硬件时回退设备凭据，不自设密码。
 */
@TauriPlugin
class LockPlugin(private val activity: Activity) : Plugin(activity) {

    companion object {
        private const val PREFS_NAME = "xuyu_lock_config"
        private const val TIMING_IMMEDIATE = "immediate"
        private const val TIMING_1M = "1m"
        private const val TIMING_5M = "5m"

        /** 旧值 cold/background 与未知值一律迁移为 immediate。 */
        fun normalizeTiming(raw: String?): String = when (raw) {
            TIMING_1M -> TIMING_1M
            TIMING_5M -> TIMING_5M
            else -> TIMING_IMMEDIATE
        }
    }

    private val prefs by lazy {
        activity.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    private var resumedOnce = false
    private var leftBackground = false
    private var stoppedAtMs: Long = 0
    private var prompting = false

    // ---- 全屏锁屏遮罩（M5-0.2）：验证成功才撤，取消/失败保持遮罩 ----
    private var overlay: android.view.View? = null

    private fun showOverlay() {
        if (android.os.Looper.myLooper() != android.os.Looper.getMainLooper()) {
            activity.runOnUiThread { showOverlay() }
            return
        }
        if (overlay != null) return
        val root = android.widget.LinearLayout(activity)
        root.orientation = android.widget.LinearLayout.VERTICAL
        root.gravity = android.view.Gravity.CENTER
        root.setBackgroundColor(0xF2101014.toInt())
        root.isClickable = true
        root.isFocusable = true
        val title = android.widget.TextView(activity)
        title.text = "絮语已锁定"
        title.setTextColor(0xFFFFFFFF.toInt())
        title.textSize = 20f
        val hint = android.widget.TextView(activity)
        hint.text = "验证身份后继续使用"
        hint.setTextColor(0xB3FFFFFF.toInt())
        hint.textSize = 14f
        hint.setPadding(0, 16, 0, 48)
        val btn = android.widget.TextView(activity)
        btn.text = "验证身份解锁"
        btn.setTextColor(0xFFFFFFFF.toInt())
        btn.textSize = 16f
        btn.setPadding(64, 32, 64, 32)
        root.addView(title)
        root.addView(hint)
        root.addView(btn)
        // 点遮罩任意处重新弹出验证（取消后 prompt 不能自动重弹，需用户点击）
        root.setOnClickListener { showLock("解锁絮语") }
        val lp = android.view.ViewGroup.LayoutParams(
            android.view.ViewGroup.LayoutParams.MATCH_PARENT,
            android.view.ViewGroup.LayoutParams.MATCH_PARENT
        )
        activity.addContentView(root, lp)
        overlay = root
    }

    private fun removeOverlay() {
        if (android.os.Looper.myLooper() != android.os.Looper.getMainLooper()) {
            activity.runOnUiThread { removeOverlay() }
            return
        }
        overlay?.let { v -> (v.parent as? android.view.ViewGroup)?.removeView(v) }
        overlay = null
    }

    /** 最近一次生物验证成功的时间（M5 修复轮 P1-28）：
     *  关闭应用锁/撤遮罩必须近期（60s 内）验证过身份，防未鉴权 IPC 直接关锁绕过。 */
    @Volatile
    private var authOkAtMs: Long = 0

    private fun markAuthed() {
        authOkAtMs = android.os.SystemClock.elapsedRealtime()
    }

    private fun recentlyAuthed(): Boolean =
        android.os.SystemClock.elapsedRealtime() - authOkAtMs <= 60_000

    private fun canAuth(): Boolean {
        val biometricManager = BiometricManager.from(activity)
        return biometricManager.canAuthenticate(
            BiometricManager.Authenticators.BIOMETRIC_STRONG or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL
        ) == BiometricManager.BIOMETRIC_SUCCESS
    }

    private fun config(): Pair<Boolean, String> {
        val enabled = prefs.getBoolean("enabled", false)
        val timing = normalizeTiming(prefs.getString("timing", TIMING_IMMEDIATE))
        return enabled to timing
    }

    private fun promptInfo(reason: String): BiometricPrompt.PromptInfo {
        val builder = BiometricPrompt.PromptInfo.Builder()
            .setTitle("絮语应用锁")
            .setSubtitle(reason)
            .setConfirmationRequired(false)
        // API 30+ 用 allowedAuthenticators；旧系统走 setDeviceCredentialAllowed。
        if (Build.VERSION.SDK_INT >= 30) {
            builder.setAllowedAuthenticators(
                BiometricManager.Authenticators.BIOMETRIC_STRONG or
                    BiometricManager.Authenticators.DEVICE_CREDENTIAL
            )
        } else {
            @Suppress("DEPRECATION")
            builder.setDeviceCredentialAllowed(true)
        }
        return builder.build()
    }

    private fun showLock(reason: String) {
        if (android.os.Looper.myLooper() != android.os.Looper.getMainLooper()) {
            activity.runOnUiThread { showLock(reason) }
            return
        }
        if (prompting) return
        val fragmentActivity = activity as? androidx.fragment.app.FragmentActivity ?: return
        prompting = true
        val prompt = BiometricPrompt(
            fragmentActivity,
            ContextCompat.getMainExecutor(activity),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    prompting = false
                    markAuthed()
                    removeOverlay() // M5-0.2：验证成功才撤遮罩
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    // 用户取消/暂不验证：遮罩保持，内容不可见；点击遮罩重新验证。
                    prompting = false
                }

                override fun onAuthenticationFailed() {
                    // 单次指纹不匹配：BiometricPrompt 继续等待，无需处理。
                }
            }
        )
        prompt.authenticate(promptInfo(reason))
    }

    // ---- 生命周期：冷启动恒锁 + 离开后三档时机（审计① P1：真锁，不是设置摆设）----
    // Tauri Android Plugin 基类无 onStart/onStop 钩子，改用 ActivityLifecycleCallbacks。
    private fun handleStart() {
        val (enabled, timing) = config()
        if (!enabled) return
        val awayMs = if (stoppedAtMs > 0) {
            android.os.SystemClock.elapsedRealtime() - stoppedAtMs
        } else {
            Long.MAX_VALUE
        }
        val needLock = when {
            !resumedOnce -> true // 冷启动：进程新建后首次 onStart 恒锁
            !leftBackground -> false
            timing == TIMING_1M -> awayMs >= 60_000
            timing == TIMING_5M -> awayMs >= 300_000
            else -> true // immediate：离开回来即锁
        }
        resumedOnce = true
        leftBackground = false
        stoppedAtMs = 0
        if (needLock) {
            showOverlay() // M5-0.2：先盖遮罩再弹验证，弹窗取消/失败期间内容不可见
            showLock("返回絮语，验证身份继续")
        }
    }

    private val lifecycleCallbacks = object : android.app.Application.ActivityLifecycleCallbacks {
        override fun onActivityStarted(a: Activity) {
            if (a === activity) handleStart()
        }

        override fun onActivityStopped(a: Activity) {
            if (a === activity) {
                leftBackground = true
                stoppedAtMs = android.os.SystemClock.elapsedRealtime()
            }
        }

        override fun onActivityCreated(a: Activity, savedInstanceState: android.os.Bundle?) {}
        override fun onActivityResumed(a: Activity) {}
        override fun onActivityPaused(a: Activity) {}
        override fun onActivitySaveInstanceState(a: Activity, outState: android.os.Bundle) {}
        override fun onActivityDestroyed(a: Activity) {}
    }

    init {
        activity.application.registerActivityLifecycleCallbacks(lifecycleCallbacks)
        activity.window?.decorView?.post { handleStart() }
    }

    // ---- 命令 ----
    @Command
    fun setConfig(invoke: Invoke) {
        val args = invoke.parseArgs(LockConfigArgs::class.java)
        // M5 修复轮 P1-28：开启前验 canAuth（旧：无生物/锁屏凭据的设备开启后无法解锁=锁死）；
        // 关闭需 60s 内验证过身份（旧：任意 IPC 调 setConfig(false) 即撤遮罩绕过应用锁）。
        if (args.enabled && !canAuth()) {
            invoke.reject("设备未设置锁屏密码或指纹，无法启用应用锁（避免开启后无法解锁）")
            return
        }
        if (!args.enabled && !recentlyAuthed()) {
            invoke.reject("请先验证身份（指纹/锁屏密码）再关闭应用锁")
            return
        }
        prefs.edit()
            .putBoolean("enabled", args.enabled)
            .putString("timing", normalizeTiming(args.timing))
            .apply()
        if (!args.enabled) {
            resumedOnce = true // 关闭后不再触发自动锁
            leftBackground = false
            removeOverlay()
        } else {
            resumedOnce = false // 开启后下次 onStart 按 timing 触发
            leftBackground = false
        }
        val ret = JSObject()
        ret.put("ok", true)
        invoke.resolve(ret)
    }

    @Command
    fun getConfig(invoke: Invoke) {
        val (enabled, timing) = config()
        val ret = JSObject()
        ret.put("enabled", enabled)
        ret.put("timing", timing)
        val biometricManager = BiometricManager.from(activity)
        val canBio = biometricManager.canAuthenticate(
            BiometricManager.Authenticators.BIOMETRIC_STRONG or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL
        ) == BiometricManager.BIOMETRIC_SUCCESS
        ret.put("canAuth", canBio)
        invoke.resolve(ret)
    }

    @Command
    fun auth(invoke: Invoke) {
        // Rust async 命令在线程池执行：BiometricPrompt 必须在主线程创建/弹出。
        if (android.os.Looper.myLooper() != android.os.Looper.getMainLooper()) {
            activity.runOnUiThread { auth(invoke) }
            return
        }
        val args = invoke.parseArgs(LockAuthArgs::class.java)
        val fragmentActivity = activity as? androidx.fragment.app.FragmentActivity
        if (fragmentActivity == null) {
            invoke.reject("当前 Activity 不支持生物识别弹窗")
            return
        }
        val prompt = BiometricPrompt(
            fragmentActivity,
            ContextCompat.getMainExecutor(activity),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    markAuthed()
                    removeOverlay() // 主动验证成功同样撤遮罩
                    val ret = JSObject()
                    ret.put("ok", true)
                    invoke.resolve(ret)
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    invoke.reject(errString.toString())
                }
            }
        )
        prompt.authenticate(promptInfo(args.reason))
    }
}

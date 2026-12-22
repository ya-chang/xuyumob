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
 * - 验证走 androidx.biometric BiometricPrompt，无指纹硬件时回退设备凭据，不自设密码
 *   （故无 PIN 明文/哈希/盐存储面；失败次数限制由系统 BiometricPrompt 锁定策略承担）；
 * - C 组审计：启用期间窗口 FLAG_SECURE（多任务预览空白、截图/录屏被系统拒绝，
 *   代价是启用期间用户也不能截图分享）；遮罩全不透明并吞返回键/硬件键盘；
 *   设备凭据被移除（NONE_ENROLLED/NO_HARDWARE）时自动停用恢复，避免永久锁死——
 *   移除锁屏凭据本身需先通过系统验证，不构成绕过。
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
        // 全不透明（旧 0xF2 约 95% 不透明，强光下底层文字可能隐约可见）。
        root.setBackgroundColor(0xFF101014.toInt())
        root.isClickable = true
        root.isFocusable = true
        root.isFocusableInTouchMode = true
        // 吞返回键与硬件键盘：旧实现返回键直达 Activity/WebView，可在遮罩下导航/退出，
        // 硬件键盘输入也可能落到仍持有焦点的 WebView。
        root.setOnKeyListener { _, _, _ -> true }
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
        root.requestFocus()
    }

    /** 启用应用锁期间 FLAG_SECURE：多任务预览不留聊天快照，截图/录屏被系统拒绝。 */
    private fun applySecure(enabled: Boolean) {
        if (android.os.Looper.myLooper() != android.os.Looper.getMainLooper()) {
            activity.runOnUiThread { applySecure(enabled) }
            return
        }
        if (enabled) {
            activity.window?.addFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)
        } else {
            activity.window?.clearFlags(android.view.WindowManager.LayoutParams.FLAG_SECURE)
        }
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
    // 初值 0 是哨兵「从未验证」：旧实现开机 60s 内 elapsedRealtime<60_000，
    // recentlyAuthed() 恒真，未验证即可关锁（C 组审计修复）。
    @Volatile
    private var authOkAtMs: Long = 0

    private fun markAuthed() {
        authOkAtMs = android.os.SystemClock.elapsedRealtime()
    }

    private fun recentlyAuthed(): Boolean =
        authOkAtMs > 0 && android.os.SystemClock.elapsedRealtime() - authOkAtMs <= 60_000

    private fun authStatus(): Int = BiometricManager.from(activity).canAuthenticate(
        BiometricManager.Authenticators.BIOMETRIC_STRONG or
            BiometricManager.Authenticators.DEVICE_CREDENTIAL
    )

    private fun canAuth(): Boolean = authStatus() == BiometricManager.BIOMETRIC_SUCCESS

    /**
     * 设备凭据已被移除/无可用硬件时自动停用应用锁并撤遮罩（恢复路径，防永久锁死）。
     * 仅 NONE_ENROLLED / NO_HARDWARE 触发；HW_UNAVAILABLE 等临时状态仍 fail-closed。
     * 返回 true 表示已恢复（调用方不应再弹验证）。
     */
    private fun recoverIfNoCredential(): Boolean {
        val status = authStatus()
        if (status != BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED &&
            status != BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE
        ) {
            return false
        }
        prefs.edit().putBoolean("enabled", false).commit()
        resumedOnce = true
        leftBackground = false
        removeOverlay()
        applySecure(false)
        return true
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
        if (recoverIfNoCredential()) return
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
        applySecure(enabled)
        if (!enabled) return
        if (recoverIfNoCredential()) return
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

    private val lifecycleCallbacks: android.app.Application.ActivityLifecycleCallbacks =
        object : android.app.Application.ActivityLifecycleCallbacks {
        override fun onActivityStarted(a: Activity) {
            if (a === activity) handleStart()
        }

        override fun onActivityStopped(a: Activity) {
            if (a === activity) {
                leftBackground = true
                stoppedAtMs = android.os.SystemClock.elapsedRealtime()
                // 切后台时系统会取消 BiometricPrompt，但个别 ROM 不回调 error；
                // 不复位 prompting 会让回来后点遮罩也弹不出验证（永久卡死在遮罩）。
                prompting = false
            }
        }

        override fun onActivityCreated(a: Activity, savedInstanceState: android.os.Bundle?) {}
        override fun onActivityResumed(a: Activity) {}
        override fun onActivityPaused(a: Activity) {}
        override fun onActivitySaveInstanceState(a: Activity, outState: android.os.Bundle) {}
        override fun onActivityDestroyed(a: Activity) {
            // Activity 重建时旧插件回调不注销会泄漏并持有旧 Activity。
            if (a === activity) {
                activity.application.unregisterActivityLifecycleCallbacks(lifecycleCallbacks)
            }
        }
    }

    init {
        activity.application.registerActivityLifecycleCallbacks(lifecycleCallbacks)
        // 冷启动先同步盖遮罩 + FLAG_SECURE，再等首帧弹验证，防 WebView 先渲染出内容闪现。
        if (config().first && !recoverIfNoCredential()) {
            applySecure(true)
            showOverlay()
        }
        activity.window?.decorView?.post { handleStart() }
    }

    // ---- 命令 ----
    private fun timingRank(timing: String): Int = when (timing) {
        TIMING_1M -> 1
        TIMING_5M -> 2
        else -> 0
    }

    @Command
    fun setConfig(invoke: Invoke) {
        val args = invoke.parseArgs(LockConfigArgs::class.java)
        val (wasEnabled, oldTiming) = config()
        val newTiming = normalizeTiming(args.timing)
        // M5 修复轮 P1-28：开启前验 canAuth（旧：无生物/锁屏凭据的设备开启后无法解锁=锁死）；
        // 关闭需 60s 内验证过身份（旧：任意 IPC 调 setConfig(false) 即撤遮罩绕过应用锁）。
        if (args.enabled && !canAuth()) {
            invoke.reject("设备未设置锁屏密码或指纹，无法启用应用锁（避免开启后无法解锁）")
            return
        }
        if (!args.enabled && wasEnabled && !recentlyAuthed()) {
            invoke.reject("请先验证身份（指纹/锁屏密码）再关闭应用锁")
            return
        }
        // C 组审计：放宽时机（immediate→1m/5m）与关锁同属弱化，未鉴权 IPC 不得直接改。
        // 前端改时机前需先 lockAuth（见报告前端配合项），否则此处拒绝且前端须回滚设置值。
        if (args.enabled && wasEnabled &&
            timingRank(newTiming) > timingRank(oldTiming) && !recentlyAuthed()
        ) {
            invoke.reject("请先验证身份（指纹/锁屏密码）再放宽应用锁时机")
            return
        }
        // commit 同步落盘：apply 异步时进程被杀会丢配置，与前端 settings 不一致。
        val committed = prefs.edit()
            .putBoolean("enabled", args.enabled)
            .putString("timing", newTiming)
            .commit()
        if (!committed) {
            invoke.reject("应用锁配置保存失败")
            return
        }
        applySecure(args.enabled)
        if (!args.enabled) {
            resumedOnce = true // 关闭后不再触发自动锁
            leftBackground = false
            removeOverlay()
        } else if (!wasEnabled) {
            // 刚开启时用户就在已解锁会话内：视为本轮已通过，下次离开后按 timing 锁。
            // 旧实现 resumedOnce=false 使首次返回无视 1m/5m 宽限恒锁。
            resumedOnce = true
            leftBackground = false
        }
        // 已开启仅改 timing：不动 resumedOnce/leftBackground，避免下次返回被误判冷启动。
        val ret = JSObject()
        ret.put("ok", true)
        invoke.resolve(ret)
    }

    /**
     * 清空全部数据专用重置：清 prefs、撤遮罩、关 FLAG_SECURE、清鉴权窗。
     * 不走 setConfig 的关锁鉴权窗——调用方是 Rust data_wipe_all（全量数据
     * 已删除后），且插件命令不经前端 invoke 暴露（capabilities 仅 core:default），
     * 不构成未鉴权关锁绕过。
     */
    @Command
    fun resetConfig(invoke: Invoke) {
        val committed = prefs.edit().clear().commit()
        if (!committed) {
            invoke.reject("应用锁配置重置失败")
            return
        }
        authOkAtMs = 0
        resumedOnce = true
        leftBackground = false
        stoppedAtMs = 0
        prompting = false
        removeOverlay()
        applySecure(false)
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
        ret.put("locked", overlay != null)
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
        // 与自动锁共用 prompting 互斥：旧实现自动锁弹窗期间 IPC 再调 auth 会叠第二个
        // BiometricPrompt，互相取消/回调错乱。
        if (prompting) {
            invoke.reject("身份验证进行中")
            return
        }
        val fragmentActivity = activity as? androidx.fragment.app.FragmentActivity
        if (fragmentActivity == null) {
            invoke.reject("当前 Activity 不支持生物识别弹窗")
            return
        }
        prompting = true
        val prompt = BiometricPrompt(
            fragmentActivity,
            ContextCompat.getMainExecutor(activity),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    prompting = false
                    markAuthed()
                    removeOverlay() // 主动验证成功同样撤遮罩
                    val ret = JSObject()
                    ret.put("ok", true)
                    invoke.resolve(ret)
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    prompting = false
                    invoke.reject(errString.toString())
                }
            }
        )
        // reason 来自 IPC，限长防弹窗文案被塞入误导性长文本。
        val reason = args.reason.trim().take(80).ifEmpty { "验证身份以解锁絮语" }
        prompt.authenticate(promptInfo(reason))
    }
}

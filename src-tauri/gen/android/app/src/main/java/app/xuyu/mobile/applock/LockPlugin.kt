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
    var timing: String = "cold"
}

@InvokeArg
class LockAuthArgs {
    var reason: String = "验证身份以解锁絮语"
}

/**
 * 絮语应用锁插件（M4 审计① P1）：系统生物识别 / 设备凭据（PIN / 图案）真锁。
 *
 * - 配置（enabled / timing）由前端设置页写入，存应用私有 SharedPreferences；
 * - 锁定时机由 Activity 生命周期驱动：cold=进程新建后首帧前锁；background=切后台后回来即锁；
 * - 验证走 androidx.biometric BiometricPrompt，无指纹硬件时回退设备凭据，不自设密码。
 */
@TauriPlugin
class LockPlugin(private val activity: Activity) : Plugin(activity) {

    companion object {
        private const val PREFS_NAME = "xuyu_lock_config"
        private const val TIMING_COLD = "cold"
        private const val TIMING_BACKGROUND = "background"
    }

    private val prefs by lazy {
        activity.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    private var resumedOnce = false
    private var leftBackground = false
    private var prompting = false

    private fun config(): Pair<Boolean, String> {
        val enabled = prefs.getBoolean("enabled", false)
        val timing = prefs.getString("timing", TIMING_COLD) ?: TIMING_COLD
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
        if (prompting) return
        val fragmentActivity = activity as? androidx.fragment.app.FragmentActivity ?: return
        prompting = true
        val prompt = BiometricPrompt(
            fragmentActivity,
            ContextCompat.getMainExecutor(activity),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    prompting = false
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    // 用户取消/暂不验证：保持锁定状态，下次 onStart 再弹（不放行）。
                    prompting = false
                }

                override fun onAuthenticationFailed() {
                    // 单次指纹不匹配：BiometricPrompt 继续等待，无需处理。
                }
            }
        )
        prompt.authenticate(promptInfo(reason))
    }

    // ---- 生命周期：cold / background 锁定时机（审计① P1：真锁，不是设置摆设）----
    // Tauri Android Plugin 基类无 onStart/onStop 钩子，改用 ActivityLifecycleCallbacks。
    private fun handleStart() {
        val (enabled, timing) = config()
        if (!enabled) return
        val needLock = when (timing) {
            TIMING_BACKGROUND -> leftBackground && resumedOnce
            else -> !resumedOnce // cold：进程新建后首次 onStart 即锁
        }
        resumedOnce = true
        if (needLock) {
            showLock(if (timing == TIMING_BACKGROUND) "返回絮语，验证身份继续" else "解锁絮语")
        }
    }

    private val lifecycleCallbacks = object : android.app.Application.ActivityLifecycleCallbacks {
        override fun onActivityStarted(a: Activity) {
            if (a === activity) handleStart()
        }

        override fun onActivityStopped(a: Activity) {
            if (a === activity) leftBackground = true
        }

        override fun onActivityCreated(a: Activity, savedInstanceState: android.os.Bundle?) {}
        override fun onActivityResumed(a: Activity) {}
        override fun onActivityPaused(a: Activity) {}
        override fun onActivitySaveInstanceState(a: Activity, outState: android.os.Bundle) {}
        override fun onActivityDestroyed(a: Activity) {}
    }

    init {
        activity.application.registerActivityLifecycleCallbacks(lifecycleCallbacks)
    }

    // ---- 命令 ----
    @Command
    fun setConfig(invoke: Invoke) {
        val args = invoke.parseArgs(LockConfigArgs::class.java)
        prefs.edit()
            .putBoolean("enabled", args.enabled)
            .putString("timing", if (args.timing == TIMING_BACKGROUND) TIMING_BACKGROUND else TIMING_COLD)
            .apply()
        if (!args.enabled) {
            resumedOnce = true // 关闭后不再触发自动锁
            leftBackground = false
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

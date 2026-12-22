package app.xuyu.mobile.systemui

import android.app.Activity
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

@InvokeArg
class AppearanceArgs {
    var dark: Boolean = true
}

/**
 * 絮语系统栏 insets 插件（M0 地基）。
 * 应用启用 edge-to-edge，Android WebView 不支持 env(safe-area-inset-*)，
 * 因此由原生读取 systemBars / displayCutout / ime，转成 CSS px 交给前端写变量。
 *
 * C 组审计：命令可能在 Rust 线程池执行，Window/decorView 只能主线程碰
 * （旧实现直接跨线程读 insets / 改状态栏图标，个别 ROM 抛 CalledFromWrongThread），
 * 现统一切主线程同步执行，超时如实失败。
 */
@TauriPlugin
class SystemUiPlugin(private val activity: Activity) : Plugin(activity) {

    private fun <T> onMain(block: () -> T): T {
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) return block()
        val latch = java.util.concurrent.CountDownLatch(1)
        var result: Result<T>? = null
        activity.runOnUiThread {
            result = runCatching(block)
            latch.countDown()
        }
        if (!latch.await(2, java.util.concurrent.TimeUnit.SECONDS)) {
            throw IllegalStateException("main thread timeout")
        }
        return result!!.getOrThrow()
    }

    @Command
    fun getInsets(invoke: Invoke) {
        try {
            val res = onMain {
                val decor = activity.window.decorView
                val root = ViewCompat.getRootWindowInsets(decor)
                val density = activity.resources.displayMetrics.density.coerceAtLeast(0.1f)
                val bars = root?.getInsets(WindowInsetsCompat.Type.systemBars()) ?: Insets.NONE
                val cutout =
                    root?.getInsets(WindowInsetsCompat.Type.displayCutout()) ?: Insets.NONE
                val ime = root?.getInsets(WindowInsetsCompat.Type.ime()) ?: Insets.NONE
                fun dp(px: Int): Double = px.toDouble() / density

                JSObject().apply {
                    put("top", dp(maxOf(bars.top, cutout.top)))
                    put("right", dp(maxOf(bars.right, cutout.right)))
                    put("bottom", dp(maxOf(bars.bottom, cutout.bottom)))
                    put("left", dp(maxOf(bars.left, cutout.left)))
                    put("imeBottom", dp(maxOf(ime.bottom, 0)))
                    put("density", density.toDouble())
                }
            }
            invoke.resolve(res)
        } catch (e: Exception) {
            invoke.reject(e.message ?: "system insets failed")
        }
    }

    /**
     * M4 审计④ P10：状态栏 / 导航栏图标明暗随深色模式（浅色图标）。
     */
    @Command
    fun setAppearance(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(AppearanceArgs::class.java)
            onMain {
                val controller =
                    WindowCompat.getInsetsController(activity.window, activity.window.decorView)
                controller.isAppearanceLightStatusBars = !args.dark
                controller.isAppearanceLightNavigationBars = !args.dark
            }
            val res = JSObject()
            res.put("ok", true)
            invoke.resolve(res)
        } catch (e: Exception) {
            invoke.reject(e.message ?: "set appearance failed")
        }
    }
}

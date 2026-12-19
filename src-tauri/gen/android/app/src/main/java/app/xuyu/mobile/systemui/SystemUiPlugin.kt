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
 */
@TauriPlugin
class SystemUiPlugin(private val activity: Activity) : Plugin(activity) {
    @Command
    fun getInsets(invoke: Invoke) {
        try {
            val decor = activity.window.decorView
            val root = ViewCompat.getRootWindowInsets(decor)
            val density = activity.resources.displayMetrics.density.coerceAtLeast(1f)
            val bars = root?.getInsets(WindowInsetsCompat.Type.systemBars()) ?: Insets.NONE
            val cutout = root?.getInsets(WindowInsetsCompat.Type.displayCutout()) ?: Insets.NONE
            val ime = root?.getInsets(WindowInsetsCompat.Type.ime()) ?: Insets.NONE
            fun dp(px: Int): Double = px.toDouble() / density

            val res = JSObject()
            res.put("top", dp(maxOf(bars.top, cutout.top)))
            res.put("right", dp(maxOf(bars.right, cutout.right)))
            res.put("bottom", dp(maxOf(bars.bottom, cutout.bottom)))
            res.put("left", dp(maxOf(bars.left, cutout.left)))
            res.put("imeBottom", dp(maxOf(ime.bottom, 0)))
            res.put("density", density.toDouble())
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
            val controller = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
            controller.isAppearanceLightStatusBars = !args.dark
            controller.isAppearanceLightNavigationBars = !args.dark
            val res = JSObject()
            res.put("ok", true)
            invoke.resolve(res)
        } catch (e: Exception) {
            invoke.reject(e.message ?: "set appearance failed")
        }
    }
}
package app.xuyu.mobile.update

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
import android.os.Build
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File
import java.security.MessageDigest

@InvokeArg
class UpdatePathArgs {
    var path: String = ""
}

/**
 * 絮语更新安装插件（M4-C）：签名校验 + FileProvider 真安装。
 *
 * 硬规则：
 *  - 只接受应用私有目录 `files/updates/` 下的 APK（canonical path 前缀校验，防路径注入）；
 *  - 安装前做签名比对：待装 APK 证书指纹必须与当前包证书指纹一致（防刷机包/仿冒包）；
 *  - 安装走系统安装器（ACTION_VIEW + FileProvider content URI），不自装、不静默。
 */
@TauriPlugin
class UpdatePlugin(private val activity: Activity) : Plugin(activity) {

    companion object {
        private const val APK_MIME = "application/vnd.android.package-archive"
    }

    private fun updatesDir(): File {
        val dir = File(activity.filesDir, "updates")
        if (!dir.exists()) dir.mkdirs()
        return dir
    }

    /** 仅允许应用私有 updates/ 目录内的文件；返回 canonical File 或 null。 */
    private fun safeApkFile(path: String): File? {
        val file = File(path)
        val canonical = try {
            file.canonicalFile
        } catch (e: Exception) {
            return null
        }
        val root = try {
            updatesDir().canonicalFile
        } catch (e: Exception) {
            return null
        }
        if (!canonical.path.startsWith(root.path + File.separator)) return null
        if (!canonical.isFile) return null
        return canonical
    }

    private fun signaturesHex(file: File?, packageName: String): List<String> {
        val pm = activity.packageManager
        val flags = PackageManager.GET_SIGNING_CERTIFICATES
        val info = if (file == null) {
            pm.getPackageInfo(packageName, flags)
        } else {
            pm.getPackageArchiveInfo(file.absolutePath, flags) ?: return emptyList()
        }
        val signatures: Array<Signature> = if (Build.VERSION.SDK_INT >= 28) {
            val signingInfo = if (file == null) {
                pm.getPackageInfo(packageName, flags).signingInfo
            } else {
                pm.getPackageArchiveInfo(file.absolutePath, flags)?.signingInfo
            }
            signingInfo?.apkContentsSigners ?: return emptyList()
        } else {
            @Suppress("DEPRECATION")
            val sigs = if (file == null) {
                @Suppress("DEPRECATION")
                pm.getPackageInfo(packageName, PackageManager.GET_SIGNATURES).signatures
            } else {
                @Suppress("DEPRECATION")
                pm.getPackageArchiveInfo(file.absolutePath, PackageManager.GET_SIGNATURES)?.signatures
            }
            sigs ?: return emptyList()
        }
        return signatures.map { signature ->
            val digest = MessageDigest.getInstance("SHA-256").digest(signature.toByteArray())
            digest.joinToString("") { "%02x".format(it) }
        }
    }

    private fun signaturesMatch(apk: File): Boolean {
        val current = signaturesHex(null, activity.packageName).toSet()
        val target = signaturesHex(apk, activity.packageName).toSet()
        return current.isNotEmpty() && target.isNotEmpty() && current.intersect(target).isNotEmpty()
    }

    /** 签名校验（供前端安装前显式调用；install 内也会强制再查一次）。 */
    @Command
    fun verifySignatures(invoke: Invoke) {
        val args = invoke.parseArgs(UpdatePathArgs::class.java)
        val apk = safeApkFile(args.path)
        if (apk == null) {
            invoke.reject("APK 路径非法：仅接受应用私有 updates/ 目录内的文件")
            return
        }
        val match = signaturesMatch(apk)
        val ret = JSObject()
        ret.put("ok", match)
        ret.put("current", signaturesHex(null, activity.packageName).joinToString(","))
        ret.put("target", signaturesHex(apk, activity.packageName).joinToString(","))
        if (!match) {
            invoke.reject("APK 签名与当前应用不一致，已拒绝安装（防仿冒包）")
            return
        }
        invoke.resolve(ret)
    }

    /** FileProvider 真安装：拉起系统安装器。 */
    @Command
    fun install(invoke: Invoke) {
        val args = invoke.parseArgs(UpdatePathArgs::class.java)
        val apk = safeApkFile(args.path)
        if (apk == null) {
            invoke.reject("APK 路径非法：仅接受应用私有 updates/ 目录内的文件")
            return
        }
        if (!signaturesMatch(apk)) {
            invoke.reject("APK 签名与当前应用不一致，已拒绝安装")
            return
        }
        // M5 修复轮 P1-25：Android 8+ 未授权「安装未知应用」时显式引导到系统设置页，
        // 不再直接调起安装器被系统静默拦截。
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O &&
            !activity.packageManager.canRequestPackageInstalls()
        ) {
            try {
                val grant = Intent(
                    // 用常量字符串：部分 compileSdk 无 Settings.ACTION_MANAGE_APP_UNKNOWN_SOURCE
                    "android.settings.MANAGE_APP_UNKNOWN_SOURCE",
                    android.net.Uri.parse("package:" + activity.packageName)
                )
                grant.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                activity.startActivity(grant)
            } catch (_: Exception) {
            }
            invoke.reject("请先在系统设置中允许「絮语」安装应用，然后重试更新")
            return
        }
        try {
            val authority = activity.packageName + ".fileprovider"
            val uri: Uri = FileProvider.getUriForFile(activity, authority, apk)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, APK_MIME)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.startActivity(intent)
            val ret = JSObject()
            ret.put("ok", true)
            ret.put("launched", true)
            invoke.resolve(ret)
        } catch (e: Exception) {
            invoke.reject("调起系统安装器失败：${e.message}")
        }
    }
}

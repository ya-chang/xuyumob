package app.xuyu.mobile.update

import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.net.Uri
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
 *  - 只接受应用私有目录 `files/updates/` 下的 .apk（canonical path 前缀校验，防路径注入/软链外逃）；
 *  - 安装前做签名比对：待装 APK 证书指纹必须与当前包证书指纹一致（防刷机包/仿冒包）；
 *  - C 组审计：包名必须与当前应用一致（旧实现同签名者的其他应用 APK 也能过签名关）、
 *    versionCode 不得低于当前（降级由系统拦截，这里提前给明确拒绝）；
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

    private fun archiveInfo(apk: File): android.content.pm.PackageInfo? =
        activity.packageManager.getPackageArchiveInfo(
            apk.absolutePath, PackageManager.GET_SIGNING_CERTIFICATES
        )

    private fun currentInfo(): android.content.pm.PackageInfo =
        activity.packageManager.getPackageInfo(
            activity.packageName, PackageManager.GET_SIGNING_CERTIFICATES
        )

    /** 包名/版本/签名三关；返回拒绝原因，null 表示通过。 */
    private fun validateApk(apk: File): String? {
        val target = archiveInfo(apk) ?: return "更新包无法解析（文件损坏或不是 APK）"
        if (target.packageName != activity.packageName) {
            return "更新包包名与当前应用不一致，已拒绝安装"
        }
        // minSdk 29，longVersionCode 恒可用。允许同版本重装（修复安装），拒绝降级。
        if (target.longVersionCode < currentInfo().longVersionCode) {
            return "更新包版本低于当前版本，已拒绝降级安装"
        }
        if (!signaturesMatch(apk)) {
            return "APK 签名与当前应用不一致，已拒绝安装（防仿冒包）"
        }
        return null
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
        if (!canonical.name.lowercase().endsWith(".apk")) return null
        return canonical
    }

    private fun signaturesHex(file: File?): List<String> {
        // minSdk 29：signingInfo 恒可用，无需旧 GET_SIGNATURES 分支。
        val info = if (file == null) currentInfo() else archiveInfo(file) ?: return emptyList()
        val signatures: Array<Signature> =
            info.signingInfo?.apkContentsSigners ?: return emptyList()
        return signatures.map { signature ->
            val digest = MessageDigest.getInstance("SHA-256").digest(signature.toByteArray())
            digest.joinToString("") { "%02x".format(it) }
        }
    }

    private fun signaturesMatch(apk: File): Boolean {
        val current = signaturesHex(null).toSet()
        val target = signaturesHex(apk).toSet()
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
        val problem = validateApk(apk)
        if (problem != null) {
            invoke.reject(problem)
            return
        }
        val ret = JSObject()
        ret.put("ok", true)
        ret.put("current", signaturesHex(null).joinToString(","))
        ret.put("target", signaturesHex(apk).joinToString(","))
        archiveInfo(apk)?.let { info ->
            ret.put("packageName", info.packageName)
            ret.put("versionCode", info.longVersionCode)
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
        val problem = validateApk(apk)
        if (problem != null) {
            invoke.reject(problem)
            return
        }
        // M5 修复轮 P1-25：Android 8+ 未授权「安装未知应用」时显式引导到系统设置页，
        // 不再直接调起安装器被系统静默拦截。
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.O &&
            !activity.packageManager.canRequestPackageInstalls()
        ) {
            try {
                // C 组审计：旧字符串 "MANAGE_APP_UNKNOWN_SOURCE" 不是系统 action
                // （正确值 Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES），
                // 引导页永远打不开且异常被吞。主路径失败时回退应用详情页。
                val grant = Intent(
                    android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    android.net.Uri.parse("package:" + activity.packageName)
                )
                grant.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                activity.startActivity(grant)
            } catch (_: Exception) {
                try {
                    val details = Intent(
                        android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        android.net.Uri.parse("package:" + activity.packageName)
                    )
                    details.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    activity.startActivity(details)
                } catch (_: Exception) {
                }
            }
            invoke.reject("请先在系统设置中允许「絮语」安装应用，然后重试更新")
            return
        }
        try {
            val authority = activity.packageName + ".fileprovider"
            val uri: Uri = FileProvider.getUriForFile(activity, authority, apk)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, APK_MIME)
                // ClipData 同步带 URI：部分 OEM 安装器只认 ClipData 的授权范围。
                clipData = android.content.ClipData.newUri(
                    activity.contentResolver, "xuyu-update", uri
                )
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

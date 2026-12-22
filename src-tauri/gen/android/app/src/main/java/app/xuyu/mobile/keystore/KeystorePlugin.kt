package app.xuyu.mobile.keystore

import android.app.Activity
import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

@InvokeArg
class PutArgs {
    lateinit var keyRef: String
    lateinit var secret: String
}

@InvokeArg
class KeyArgs {
    lateinit var keyRef: String
}

/**
 * 絮语 Android Keystore 插件（M0 地基）。
 *
 * 主密钥由 AndroidKeyStore 生成并保管（不可导出，AES-256-GCM），
 * 每个 API Key 用随机 IV 单独加密后以 Base64 存入应用私有 SharedPreferences；
 * 明文只在内存中短暂出现，不写日志、不落明文文件。
 *
 * C 组审计：主密钥生成/加解密全程加锁（旧实现并发 put 可能双生成主密钥互相覆盖，
 * 先写密文永久不可解）；新记录 v2 以 keyRef 为 GCM AAD（防密文条目互换冒充，
 * v1 旧记录仍可读）；get 不再在主密钥缺失时偷偷新建（旧实现会生成新钥匙后
 * 解密必失败且掩盖数据损坏）；明文字节数组用后清零；secret 限长。
 * 主密钥未绑用户认证：进程内代码可解密（后台回复需在锁屏时取 Key，绑认证会断功能），
 * 防线是应用沙箱 + Rust 桥不向前端回明文。
 */
@TauriPlugin
class KeystorePlugin(private val activity: Activity) : Plugin(activity) {
    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val MASTER_ALIAS = "xuyu.keystore.master.v1"
        private const val PREFS_NAME = "xuyu_keystore_enc"
        private const val KEY_PREFIX = "enc_v1_"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val IV_LENGTH = 12
        private const val TAG_BITS = 128
        private const val RECORD_VERSION = 2
        private const val RECORD_VERSION_V1 = 1
        private const val MAX_SECRET_BYTES = 64 * 1024
    }

    // 主密钥生成与加解密串行化，防并发首写双生成覆盖。
    private val lock = Any()

    private val prefs by lazy {
        activity.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    private fun isValidKeyRef(ref: String): Boolean {
        if (ref.isEmpty() || ref.length > 128) return false
        if (ref.contains("..") || ref.contains("//") || ref.startsWith("/") || ref.endsWith("/")) return false
        return ref.all { c ->
            (c in 'a'..'z') || (c in 'A'..'Z') || (c in '0'..'9') || c == '-' || c == '_' || c == '.' || c == ':' || c == '/'
        }
    }

    private fun getMasterKey(create: Boolean): SecretKey? {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = keyStore.getKey(MASTER_ALIAS, null) as? SecretKey
        if (existing != null) return existing
        if (!create) return null
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                MASTER_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build()
        )
        return generator.generateKey()
    }

    @Command
    fun put(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(PutArgs::class.java)
            val keyRef = args.keyRef
            if (!isValidKeyRef(keyRef)) {
                invoke.reject("invalid key_ref")
                return
            }
            val secretBytes = args.secret.toByteArray(Charsets.UTF_8)
            try {
                if (secretBytes.isEmpty()) {
                    invoke.reject("secret is empty")
                    return
                }
                if (secretBytes.size > MAX_SECRET_BYTES) {
                    invoke.reject("secret too large")
                    return
                }
                synchronized(lock) {
                    val cipher = Cipher.getInstance(TRANSFORMATION)
                    cipher.init(Cipher.ENCRYPT_MODE, getMasterKey(create = true)!!)
                    // AAD 绑定 keyRef：条目被互换/复制到别的 ref 时 GCM 校验失败。
                    cipher.updateAAD(keyRef.toByteArray(Charsets.UTF_8))
                    val iv = cipher.iv
                    require(iv.size == IV_LENGTH) { "unexpected IV length" }
                    val ciphertext = cipher.doFinal(secretBytes)
                    val record = ByteArray(1 + iv.size + ciphertext.size)
                    record[0] = RECORD_VERSION.toByte()
                    System.arraycopy(iv, 0, record, 1, iv.size)
                    System.arraycopy(ciphertext, 0, record, 1 + iv.size, ciphertext.size)
                    val encoded = Base64.encodeToString(record, Base64.NO_WRAP)
                    val committed = prefs.edit().putString(KEY_PREFIX + keyRef, encoded).commit()
                    if (!committed) {
                        invoke.reject("failed to persist encrypted key")
                        return
                    }
                }
            } finally {
                secretBytes.fill(0)
            }
            val res = JSObject()
            res.put("ok", true)
            invoke.resolve(res)
        } catch (e: Exception) {
            invoke.reject(e.message ?: "keystore put failed")
        }
    }

    @Command
    fun get(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(KeyArgs::class.java)
            val keyRef = args.keyRef
            if (!isValidKeyRef(keyRef)) {
                invoke.reject("invalid key_ref")
                return
            }
            val encoded = prefs.getString(KEY_PREFIX + keyRef, null)
            val res = JSObject()
            if (encoded == null) {
                res.put("value", JSONObject.NULL)
                invoke.resolve(res)
                return
            }
            val record = Base64.decode(encoded, Base64.NO_WRAP)
            val version = if (record.isEmpty()) -1 else record[0].toInt()
            if (record.size < 1 + IV_LENGTH + 16 ||
                (version != RECORD_VERSION && version != RECORD_VERSION_V1)
            ) {
                invoke.reject("corrupted keystore record")
                return
            }
            val iv = record.copyOfRange(1, 1 + IV_LENGTH)
            val ciphertext = record.copyOfRange(1 + IV_LENGTH, record.size)
            val plaintextBytes = synchronized(lock) {
                // 主密钥缺失（被 wipe/系统清除）时如实报错，不新建钥匙掩盖损坏。
                val master = getMasterKey(create = false)
                    ?: throw IllegalStateException("keystore master key missing")
                val cipher = Cipher.getInstance(TRANSFORMATION)
                cipher.init(Cipher.DECRYPT_MODE, master, GCMParameterSpec(TAG_BITS, iv))
                if (version == RECORD_VERSION) {
                    cipher.updateAAD(keyRef.toByteArray(Charsets.UTF_8))
                }
                cipher.doFinal(ciphertext)
            }
            try {
                res.put("value", String(plaintextBytes, Charsets.UTF_8))
            } finally {
                plaintextBytes.fill(0)
            }
            invoke.resolve(res)
        } catch (e: Exception) {
            invoke.reject(e.message ?: "keystore get failed")
        }
    }

    @Command
    fun delete(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(KeyArgs::class.java)
            val keyRef = args.keyRef
            if (!isValidKeyRef(keyRef)) {
                invoke.reject("invalid key_ref")
                return
            }
            val existed = prefs.contains(KEY_PREFIX + keyRef)
            val committed = synchronized(lock) {
                if (existed) prefs.edit().remove(KEY_PREFIX + keyRef).commit() else true
            }
            if (!committed) {
                invoke.reject("failed to delete key")
                return
            }
            val res = JSObject()
            res.put("deleted", existed)
            invoke.resolve(res)
        } catch (e: Exception) {
            invoke.reject(e.message ?: "keystore delete failed")
        }
    }

    /**
     * M5 修复轮 P0-8：「清空全部数据」用——清空 SharedPreferences 全部密文条目，
     * 并删除 AndroidKeyStore 主密钥（下次写入时重新生成）。旧实现 wipe 只删文件密钥，
     * 安卓侧密钥残留可继续解密旧密文，属 P0 级数据安全病灶。
     */
    @Command
    fun wipeAll(invoke: Invoke) {
        try {
            synchronized(lock) {
                val cleared = prefs.edit().clear().commit()
                if (!cleared) {
                    invoke.reject("failed to clear keystore prefs")
                    return
                }
                val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
                if (keyStore.containsAlias(MASTER_ALIAS)) {
                    keyStore.deleteEntry(MASTER_ALIAS)
                }
            }
            val res = JSObject()
            res.put("ok", true)
            invoke.resolve(res)
        } catch (e: Exception) {
            invoke.reject(e.message ?: "keystore wipeAll failed")
        }
    }
}
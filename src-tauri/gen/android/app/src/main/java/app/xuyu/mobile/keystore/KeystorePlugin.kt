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
        private const val RECORD_VERSION = 1
    }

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

    private fun getOrCreateMasterKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val existing = keyStore.getKey(MASTER_ALIAS, null) as? SecretKey
        if (existing != null) return existing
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
            if (args.secret.isEmpty()) {
                invoke.reject("secret is empty")
                return
            }
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateMasterKey())
            val iv = cipher.iv
            val ciphertext = cipher.doFinal(args.secret.toByteArray(Charsets.UTF_8))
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
            if (record.size < 1 + IV_LENGTH + 16 || record[0].toInt() != RECORD_VERSION) {
                invoke.reject("corrupted keystore record")
                return
            }
            val iv = record.copyOfRange(1, 1 + IV_LENGTH)
            val ciphertext = record.copyOfRange(1 + IV_LENGTH, record.size)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateMasterKey(), GCMParameterSpec(TAG_BITS, iv))
            val plaintext = String(cipher.doFinal(ciphertext), Charsets.UTF_8)
            res.put("value", plaintext)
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
            val committed = if (existed) prefs.edit().remove(KEY_PREFIX + keyRef).commit() else true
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
            val cleared = prefs.edit().clear().commit()
            if (!cleared) {
                invoke.reject("failed to clear keystore prefs")
                return
            }
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            if (keyStore.containsAlias(MASTER_ALIAS)) {
                keyStore.deleteEntry(MASTER_ALIAS)
            }
            val res = JSObject()
            res.put("ok", true)
            invoke.resolve(res)
        } catch (e: Exception) {
            invoke.reject(e.message ?: "keystore wipeAll failed")
        }
    }
}
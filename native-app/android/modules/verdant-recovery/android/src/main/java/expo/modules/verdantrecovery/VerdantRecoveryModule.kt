package expo.modules.verdantrecovery

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

// Fixture-only. The app-private no-backup directory contains no plaintext
// records. A stable file lock serializes atomic updates across processes.
class VerdantRecoveryModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("VerdantRecovery")
    AsyncFunction("read") { scope: String ->
      protectedCall(scope) { dir, file -> readEntry(dir, file, scope) }
    }
    AsyncFunction("compareAndSwap") { scope: String, expected: String?, replacement: String? ->
      protectedCall(scope) { dir, file ->
        check(expected != null || replacement != null)
        check(listOfNotNull(expected, replacement).all { it.toByteArray(Charsets.UTF_8).size in 1..MAX_PAYLOAD })
        if (readEntry(dir, file, scope) != expected) {
          false
        } else {
          if (replacement == null) {
            Os.unlink(file.path)
          } else {
            replaceFile(dir, file, encrypt(dir, scope, replacement))
          }
          // Report success only after the updated directory entry is synced.
          syncDir(dir)
          true
        }
      }
    }
  }

  private fun <T> protectedCall(scope: String, action: (File, File) -> T): T {
    try {
      check(SCOPE.matches(scope))
      val context = checkNotNull(appContext.reactContext)
      val root = context.noBackupFilesDir
      val dir = File(root, "verdant-recovery-v1")
      synchronized(processLock) {
        if (!dir.exists()) dir.mkdir()
        check(dir.isDirectory)
        syncDir(root) // Also covers a previous interruption during first creation.
        return RandomAccessFile(File(dir, "store.lock"), "rw").use { lock ->
          lock.channel.lock().use {
            // Clean only orphaned encrypted temp files, never committed entries.
            checkNotNull(dir.listFiles()).filter { it.name.startsWith("pending-") && it.name.endsWith(".tmp") }
              .forEach { Os.unlink(it.path) }
            action(dir, File(dir, scope.replace(':', '_') + ".sealed"))
          }
        }
      }
    } catch (_: Exception) {
      // Generic error; never expose ciphertext, keys, request details or paths in logs.
      throw IllegalStateException("Protected fixture recovery is unavailable.")
    }
  }

  private fun readEntry(dir: File, file: File, scope: String): String? {
    val size = try { Os.stat(file.path).st_size } catch (e: ErrnoException) {
      if (e.errno == OsConstants.ENOENT) return null
      throw e
    }
    check(size in (IV_BYTES + 17L)..(MAX_PAYLOAD + IV_BYTES + 16L))
    val sealed = file.readBytes()
    check(sealed.size.toLong() == size)
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.DECRYPT_MODE, key(dir, false), GCMParameterSpec(128, sealed.copyOfRange(0, IV_BYTES)))
    cipher.updateAAD(aad(scope))
    return cipher.doFinal(sealed, IV_BYTES, sealed.size - IV_BYTES).toString(Charsets.UTF_8)
  }

  private fun encrypt(dir: File, scope: String, clear: String): ByteArray {
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, key(dir, true)) // Keystore generates a fresh randomized IV.
    check(cipher.iv.size == IV_BYTES)
    cipher.updateAAD(aad(scope))
    return cipher.iv + cipher.doFinal(clear.toByteArray(Charsets.UTF_8))
  }

  private fun key(dir: File, create: Boolean): SecretKey {
    val keystore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    if (keystore.containsAlias(KEY)) return keystore.getKey(KEY, null) as SecretKey
    // Never silently replace a lost key when any encrypted entry remains.
    check(create && checkNotNull(dir.list()).none { it.endsWith(".sealed") })
    val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    generator.init(KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
      .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
      .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
      .setKeySize(256)
      .setRandomizedEncryptionRequired(true)
      .build())
    return generator.generateKey()
  }

  private fun aad(scope: String) = "verdant-pos-fixture/recovery/v1/$scope".toByteArray(Charsets.UTF_8)

  private fun replaceFile(dir: File, dest: File, sealed: ByteArray) {
    val temp = File.createTempFile("pending-", ".tmp", dir)
    try {
      FileOutputStream(temp).use { out -> out.write(sealed); out.fd.sync() }
      Os.rename(temp.path, dest.path)
    } finally {
      if (temp.exists()) Os.unlink(temp.path)
    }
  }

  private fun syncDir(dir: File) {
    val fd = Os.open(dir.path, OsConstants.O_RDONLY or OsConstants.O_DIRECTORY, 0)
    try { Os.fsync(fd) } finally { Os.close(fd) }
  }

  companion object {
    private const val MAX_PAYLOAD = 32768
    private const val IV_BYTES = 12
    private const val KEY = "verdant.fixture.recovery.v1"
    private val processLock = Any()
    private val UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
    private val SCOPE = Regex("$UUID:$UUID")
  }
}

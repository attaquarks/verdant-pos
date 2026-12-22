package expo.modules.fixturefault

import android.system.Os
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.io.FileInputStream
import java.io.IOException

// Compiled ONLY into the disposable synthetic pilot APK, never the source app.
// This process changes only its own fixture record's permissions; it does not
// require root, cross the Android app sandbox, copy data, or change the key.
class FixtureRecoveryFaultModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("FixtureRecoveryFault")
    AsyncFunction("denyRead") { scope: String ->
      synchronized(lock) {
        val file = fixtureFile(scope)
        check(scope !in modes)
        val mode = Os.stat(file.path).st_mode and 0x1ff
        check(mode and 0x100 != 0) // The app owner could read it originally.
        Os.chmod(file.path, mode and 0x124.inv()) // Remove owner/group/other read bits.
        try {
          var denied = false
          try { FileInputStream(file).close() } catch (_: IOException) { denied = true }
          check(denied) // Verify a real filesystem read failure under the app UID.
          modes[scope] = mode
        } catch (error: Exception) {
          Os.chmod(file.path, mode)
          throw error
        }
        true
      }
    }
    AsyncFunction("restoreRead") { scope: String ->
      synchronized(lock) {
        val file = fixtureFile(scope)
        val mode = checkNotNull(modes[scope])
        Os.chmod(file.path, mode)
        check(Os.stat(file.path).st_mode and 0x1ff == mode)
        modes.remove(scope)
        true
      }
    }
  }
  private fun fixtureFile(scope: String): File {
    check(SCOPE.matches(scope))
    val context = checkNotNull(appContext.reactContext)
    check(context.packageName == "com.verdantpos.cloudpilot.android")
    val dir = File(context.noBackupFilesDir, "verdant-recovery-v1")
    val file = File(dir, scope.replace(':', '_') + ".sealed")
    check(file.isFile)
    return file
  }
  companion object {
    private val lock = Any()
    private val modes = mutableMapOf<String,Int>()
    private val UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
    private val SCOPE = Regex("$UUID:$UUID")
  }
}

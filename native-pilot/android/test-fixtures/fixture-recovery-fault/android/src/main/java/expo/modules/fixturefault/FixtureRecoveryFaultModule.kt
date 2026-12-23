package expo.modules.fixturefault

import android.content.Context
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
    AsyncFunction("hasSavedPermissions") { scope: String ->
      synchronized(lock) { check(SCOPE.matches(scope)); preferences().contains(scope) }
    }
    AsyncFunction("denyRead") { scope: String ->
      synchronized(lock) {
        val file = fixtureFile(scope)
        val permissions = preferences()
        check(!permissions.contains(scope))
        val mode = Os.stat(file.path).st_mode and 0x1ff
        check(mode and 0x100 != 0) // The app owner could read it originally.
        // Commit permission metadata before chmod. The test must be able to
        // restore the same bits even if the creating process no longer exists.
        check(permissions.edit().putInt(scope, mode).commit())
        try {
          Os.chmod(file.path, mode and 0x124.inv()) // Remove owner/group/other read bits.
          var denied = false
          try { FileInputStream(file).close() } catch (_: IOException) { denied = true }
          check(denied) // Verify a real filesystem read failure under the app UID.
        } catch (error: Exception) {
          Os.chmod(file.path, mode)
          check(permissions.edit().remove(scope).commit())
          throw error
        }
        true
      }
    }
    AsyncFunction("restoreRead") { scope: String ->
      synchronized(lock) {
        val file = fixtureFile(scope)
        val permissions = preferences()
        val mode = permissions.getInt(scope, -1)
        check(mode in 0..0x1ff && mode and 0x100 != 0)
        Os.chmod(file.path, mode)
        check(Os.stat(file.path).st_mode and 0x1ff == mode)
        check(permissions.edit().remove(scope).commit())
        true
      }
    }
  }
  private fun fixtureContext(): Context = checkNotNull(appContext.reactContext).also {
    check(it.packageName == "com.verdantpos.cloudpilot.android")
  }
  private fun preferences() = fixtureContext().getSharedPreferences("fixture_fault_permissions_only", Context.MODE_PRIVATE)

  private fun fixtureFile(scope: String): File {
    check(SCOPE.matches(scope))
    val context = fixtureContext()
    val dir = File(context.noBackupFilesDir, "verdant-recovery-v1")
    val file = File(dir, scope.replace(':', '_') + ".sealed")
    check(file.isFile)
    return file
  }
  companion object {
    private val lock = Any()
    private val UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
    private val SCOPE = Regex("$UUID:$UUID")
  }
}

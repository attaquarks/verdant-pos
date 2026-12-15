# Verdant POS cloud-only native pilot

This branch contains **fixture builds**, not apps for shops. The Windows and Android screens use bundled sample inventory; they do not connect to Supabase, Vercel or R2. The separate shared-ledger check applies `ledger-proof.patch` to a disposable CI checkout and runs the app against its loopback Auth, SQL and object-store fixtures. No migration or fixture API is deployed by this branch. The sample sale screen is not evidence of idempotency; the integration test separately checks the real sale RPC with a replay and independent reader.

## Windows

The branch-scoped GitHub Actions run checks the shared ledger and photo behavior on Linux. The Windows job builds the Vite renderer, uses Playwright for the synthetic UI interactions, compiles a Tauri NSIS test installer, and checks that the built binary opens its native window. The installer and first generated Cargo lockfile are short-lived Actions artifacts; no release, code signing, hardware test, or full WebView interaction suite is configured. Review and retain the generated lockfile before repeatable packaging. The bundled app has no Tauri commands, external URL, credentials or network connection.

GitHub does not allow a first manual dispatch for a workflow that only lives on a topic branch. The branch-specific marker `native-pilot/run-first-windows.txt` is used to request the initial run without touching `main`; other file changes do not request a run. Standard runners only, short timeouts and retention. See [GitHub manual workflow rules](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow) and [Tauri GitHub builds](https://v2.tauri.app/distribute/pipelines/github/).

## Android

`android` contains its own Expo app and EAS profiles, linked to the owner's separate `@attabalor/verdant-pos-cloud-pilot` project. Dependencies are locked and the Android JavaScript bundle builds. Before building an APK, verify that its download requires sign-in; Expo internal build links are accessible to anyone with the URL by default. The `e2e` profile is intended for a synthetic emulator APK; `internal` is a separate profile for signed preview builds.

**Do not start the prepared Maestro workflow on the current Free plan.** Expo's current pricing lists Maestro jobs as unavailable on Free, and paid plans or charges are not authorized. Choose an approved no-cost emulator alternative or obtain explicit approval before changing plans. No Play Store publishing. Run EAS from the Android directory. See [Expo build access](https://docs.expo.dev/build/internal-distribution/), [Expo pricing](https://expo.dev/pricing), and [Expo Maestro workflows](https://docs.expo.dev/eas/workflows/examples/e2e-tests/).

## Next gate

After the packaged smoke tests pass, make a separate decision about the approved HTTPS test endpoint. Wire both shells to a reviewed, versioned API that uses normal Supabase user sessions and server-checked shop membership. Real shop data, admin keys and direct R2 access must stay out of these builds. Device checks for printers, scanners and phone-specific issues remain separate.

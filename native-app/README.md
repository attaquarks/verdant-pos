# Verdant native apps — development only

This directory contains the first app screens and a shared client for Windows (Tauri/React) and Android (Expo/React Native). It is **not a release**, and it must not be used for real shops. It cannot connect to the hosted production backend: its shared client accepts only synthetic test account addresses and fixed loopback fixture endpoints. The native API routes are still a fixture-only patch, not a deployed API.

## Working scope

- Both apps use the shared fixture client: synthetic sign-in, server-derived shop, product catalog, multi-product sale and expense requests, one unchanged in-memory retry after an unknown response, sign-out and access-denial clearing. Sale totals use integer arithmetic with the same per-line half-up rounding and amount limit as the existing ledger; the latest test catalog is checked again for price and stock before posting.
- Both show the existing four dashboard tasks with initial test screens: sell, check stock, collect udhaar and record expenses. Sales support multiple products plus cash, digital, or udhaar with a required customer name. Udhaar collection uses the existing ledger's outstanding balance and validates against overpayment. Expenses use today's date as returned by the shop's test server, with a cash or digital payment choice.
- Initial Urdu/right-to-left layout and night-mode controls are present. They still require device and accessibility review.
- The Android test build deliberately permits cleartext HTTP for disposable loopback fixture testing, while this client refuses non-loopback endpoints. This test-only setting must not be carried into any real-shop build. Android emulator tests use `adb reverse` to keep test servers bound to loopback. The existing `native-pilot/android` runner builds a reviewed snapshot of these app sources and exercises them against disposable fixtures; regenerate and compare it when the app changes.
- Windows uses bundled UI and a small native bridge whose endpoint, method and body sizes are restricted to the local fixture. It cannot make arbitrary HTTP requests or reach production. The existing `native-pilot/desktop` Windows runner builds a reviewed snapshot of this app's bundled UI and bridge; regenerate and compare that snapshot when the app changes. Historical pilot artifacts remain separate.

## Critical remaining work

Do not promote these apps for business use. Real authentication, safe session persistence, reviewed HTTPS API routes, all POS functions, photo upload and display, full translations/accessibility, physical device testing, secure signing and actual release are not complete. Pending sale retries are in memory only; an app crash, sign-out, revoked session or device restart can lose an uncertain request. A fixture-only transaction-status prototype and shared lookup method have passed isolated authorization tests; a missing record means UNKNOWN, never proof a transaction failed. It is not yet connected to the app screens or deployed. Protected persistence and full crash-recovery tests are mandatory before real sales. Native tests do not prove hardware, production backend or financial launch readiness.

## Reproducible development checks

- `node --test native-app/shared/verdant-client.test.js`
- `cd native-app/windows && npm ci && npm run build && node verify-ui.cjs` (root Playwright dependencies required)
- `cd native-app/android && npm ci && npm run sync:shared && npx expo export --platform android` (the sync copies the reviewed shared module into the archive)
- `native-app/tests/native-app-client.spec.ts` runs only in a disposable checkout after applying `native-pilot/ledger-proof.patch` and copying that test into `tests/e2e`; the existing fixture harness builds Next.js and starts local synthetic Auth, database and photo services. It proves both platform clients share one fixture ledger, including a deliberately lost response followed by a same-request retry. To test expenses, additionally apply `native-pilot/expenses-proof.patch` and copy `native-app/tests/native-expense-client.spec.ts` into `tests/e2e`. Transaction status and udhaar use `native-pilot/recovery-proof.patch` and `native-pilot/credits-proof.patch` with their corresponding tests. None of these checks is a physical device or production test.

No paid plan, store submission, production migration, production deployment or real data is authorized by this directory.

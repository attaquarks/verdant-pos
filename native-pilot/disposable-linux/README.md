# Disposable Verdant Auth and ledger check (Linux pilot only)

This acceptance lane uses pinned public PostgreSQL 17, Supabase Auth, PostgREST and Node images. It creates a fresh runner-only Docker network with no published ports, no host mounts and no access to a hosted Supabase project. GoTrue runs without SMTP; all three accounts are synthetic and the disposable stack is destroyed. Session tokens and all run-only keys stay in the job and are never printed. There is no service-role key or hosted credential.

The only Verdant migrations applied here are the reviewed core 0001–0003, against the disposable database. The bootstrap supplies compatible Auth roles and the `auth.uid()` claim helper. Do not apply legacy photo migrations 0004–0008, point the test at a real hostname, or run it on a machine other than the approved disposable GitHub runner. A rejected, failed, or skipped job is not evidence.

The test uses real Auth-issued sessions through PostgREST to check two-shop isolation, anonymous denial, transaction retries, stock and movements, expenses, udhaar, unchanged financial history, reports, and staff revocation with an existing token. This lane does not test HTTPS from the native apps, production deployment configuration, Cloudflare R2, photographs, physical devices, APKs or the Windows installer. The existing Windows and Android recovery runners remain separate.

In the dedicated workflow, success requires the synthetic assertion run and teardown. No package or artifact is published, and no real email is sent.

`workflow.example.yml` is an **inactive workflow template**. To enable this lane, an authorized GitHub workflow writer must add that exact reviewed file as `.github/workflows/verdant-disposable-linux.yml` on the existing pilot branch only. The current GitHub connection can write pilot source, but GitHub rejected its permission to write workflow files. Do not trigger the separate device or release workflows to run this lane.

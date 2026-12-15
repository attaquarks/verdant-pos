#!/usr/bin/env bash
set -euo pipefail
# Only disposable local fixtures on a GitHub-hosted runner. No production services.
env NODE_ENV=test node --import tsx tests/e2e/fixture-server.ts > /tmp/verdant-fixture.log 2>&1 &
fixture_pid=$!
npm start -- --port 3000 > /tmp/verdant-test-app.log 2>&1 &
app_pid=$!
trap 'kill "$fixture_pid" "$app_pid" 2>/dev/null || true' EXIT
python3 - <<'PY'
import time, urllib.request
urls=['http://127.0.0.1:54321/__fixture/ready','http://127.0.0.1:3000/login']
deadline=time.monotonic()+150
for url in urls:
 while True:
  try:
   with urllib.request.urlopen(url,timeout=3) as r:
    if r.status==200:break
  except Exception:
   if time.monotonic()>deadline:raise SystemExit('Disposable test server not ready: '+url)
   time.sleep(1)
print('Disposable test servers ready.')
PY
python3 native-app/tests/android-live-smoke.py

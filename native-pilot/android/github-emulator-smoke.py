#!/usr/bin/env python3
"""Run the Android app against disposable Verdant fixtures on this runner only."""
import os, subprocess, sys, time, urllib.request
from pathlib import Path

root=Path(__file__).resolve().parents[2]
env=os.environ.copy()
env.update({
 'CI':'1','NEXT_TELEMETRY_DISABLED':'1','NEXT_PUBLIC_SUPABASE_URL':'http://127.0.0.1:54321',
 'NEXT_PUBLIC_EXPECTED_SUPABASE_ORIGIN':'http://127.0.0.1:54321',
 'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY':'sb_publishable_verdant_e2e_local_only',
 'NEXT_PUBLIC_SUPABASE_ANON_KEY':'','APP_URL':'http://127.0.0.1:3000',
 'SUPABASE_EXPECTED_ORIGIN':'http://127.0.0.1:54321','R2_TEST_FIXTURE':'local-only',
 'R2_ENDPOINT':'http://127.0.0.1:54321','R2_APPROVED_ENDPOINT':'http://127.0.0.1:54321',
 'R2_BUCKET':'synthetic-private-bucket','R2_APPROVED_BUCKET':'synthetic-private-bucket',
 'R2_APPROVED_SUPABASE_ORIGIN':'http://127.0.0.1:54321','R2_ACCESS_KEY_ID':'synthetic-access',
 'R2_SECRET_ACCESS_KEY':'synthetic-secret','R2_MACHINE_EMAIL':'machine@verdant-fixture.test',
 'R2_MACHINE_PASSWORD':'fixture-machine-password','R2_MACHINE_USER_ID':'20000000-0000-4000-8000-000000000001',
 'R2_OPERATOR_CONFIG_CONFIRMED':'yes','R2_EXCLUSIVE_WRITER_CONFIRMED':'yes',
 'VERDANT_ANDROID_APK':'native-pilot/android/android/app/build/outputs/apk/release/app-release.apk',
})
def mark(message):
 print('::notice title=Verdant Android test::'+message,flush=True)
def run(args,**kw):subprocess.run(args,cwd=root,env=env,check=True,**kw)
def ready(url):
 end=time.monotonic()+150
 while time.monotonic()<end:
  try:
   with urllib.request.urlopen(url,timeout=3) as r:
    if r.status==200:return
  except Exception:time.sleep(1)
 raise RuntimeError('Disposable fixture did not start: '+url)

def main():
 print('Preparing disposable test backend for Android app.',flush=True)
 mark('Starting isolated backend preparation')
 run(['git','apply','--check','native-pilot/ledger-proof.patch'])
 run(['git','apply','native-pilot/ledger-proof.patch'])
 run(['git','apply','--check','native-pilot/expenses-proof.patch'])
 run(['git','apply','native-pilot/expenses-proof.patch'])
 run(['git','apply','--check','native-pilot/recovery-proof.patch'])
 run(['git','apply','native-pilot/recovery-proof.patch'])
 run(['git','apply','--check','native-pilot/credits-proof.patch'])
 run(['git','apply','native-pilot/credits-proof.patch'])
 run(['npm','ci'],timeout=360)
 mark('Installed disposable backend dependencies')
 run(['npm','run','build'],timeout=600)
 mark('Built disposable backend')
 fixture_env=env.copy();fixture_env['NODE_ENV']='test'
 with open('/tmp/verdant-android-fixture.log','w') as a,open('/tmp/verdant-android-web.log','w') as b:
  f=subprocess.Popen(['node','--import','tsx','tests/e2e/fixture-server.ts'],cwd=root,env=fixture_env,stdout=a,stderr=subprocess.STDOUT)
  w=subprocess.Popen(['npm','start','--','--port','3000'],cwd=root,env=env,stdout=b,stderr=subprocess.STDOUT)
  try:
   ready('http://127.0.0.1:54321/__fixture/ready');ready('http://127.0.0.1:3000/login')
   mark('Disposable backend and authentication ready')
   run([sys.executable,'native-app/tests/android-live-smoke.py'],timeout=600)
   mark('Android app functional test passed')
  finally:
   f.terminate();w.terminate()
   for proc in (f,w):
    try:proc.wait(timeout=10)
    except subprocess.TimeoutExpired:proc.kill();proc.wait()

if __name__=='__main__':
 try:main()
 except Exception as exc:
  print('Android fixture test failed:',exc,file=sys.stderr)
  detail = ('Test command failed with exit code '+str(exc.returncode)) if isinstance(exc,subprocess.CalledProcessError) else type(exc).__name__
  print('::error title=Verdant Android test::'+detail,flush=True)
  for file in ('/tmp/verdant-android-fixture.log','/tmp/verdant-android-web.log'):
   try:print(Path(file).read_text()[-5000:],file=sys.stderr)
   except OSError:pass
  raise SystemExit(1)

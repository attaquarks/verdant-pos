#!/usr/bin/env python3
"""Exercise the Android app against disposable, local-only Verdant fixtures."""
import json, os, re, subprocess, sys, time, urllib.request, xml.etree.ElementTree as ET
from pathlib import Path

APK=Path(os.environ.get('VERDANT_ANDROID_APK','native-app/android/android/app/build/outputs/apk/release/app-release.apk'))
APP='com.verdantpos.cloudpilot.android'
HEADERS={'x-verdant-fixture':'local-tests-only'}
FIXTURE_EMAIL='owner@verdant-fixture.test'
FIXTURE_PASSWORD='Verdant-fixture-owner-2026!'

def adb(*args, timeout=45):
    return subprocess.run(['adb',*args],check=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,timeout=timeout).stdout

def state(path, method='GET'):
    req=urllib.request.Request('http://127.0.0.1:54321/__fixture/'+path,headers=HEADERS,method=method)
    with urllib.request.urlopen(req,timeout=20) as r:return json.load(r)

def snapshot():
    adb('shell','uiautomator','dump','/sdcard/verdant-native.xml')
    return ET.fromstring(adb('exec-out','cat','/sdcard/verdant-native.xml'))

def txt(node):return (node.get('text','')+' '+node.get('content-desc','')).casefold()
def bounds(node):
    m=re.fullmatch(r'\[(\d+),(\d+)\]\[(\d+),(\d+)\]',node.get('bounds',''))
    if not m:return None
    a,b,c,d=map(int,m.groups())
    return (a,b,c,d) if c>a and d>b else None

def screen_size():
    dimensions=adb('shell','wm','size')
    matches=re.findall(r'(?:Physical|Override) size:\s*(\d+)x(\d+)',dimensions)
    if not matches:raise AssertionError('Could not determine emulator screen size')
    return tuple(map(int,matches[-1]))

def swipe(down=False):
    width,height=screen_size();x=width//2
    upper,lower=height//4,height*3//4
    adb('shell','input','swipe',str(x),str(upper if down else lower),str(x),str(lower if down else upper),'350')

def scroll_to_top():
    for _ in range(3):swipe(down=True)

def find(root,label,exact=False,field=False):
    target=label.casefold()
    def matches(node):
        if field:
            return node.get('class')=='android.widget.EditText' and node.get('content-desc','').casefold()==target
        if exact:
            return any(node.get(key,'').strip().casefold()==target for key in ('text','content-desc'))
        return target in txt(node)
    nodes=[x for x in root.iter('node') if matches(x) and bounds(x)]
    return next((n for n in nodes if n.get('clickable')=='true'),nodes[0] if nodes else None)
def wait(label,timeout=45,scroll=False,up=False,exact=False,field=False):
    end=time.monotonic()+timeout;attempt=0
    while time.monotonic()<end:
        try:
            root=snapshot();n=find(root,label,exact=exact,field=field)
            if n is not None:return root,n
        except (subprocess.SubprocessError,ET.ParseError):pass
        attempt+=1
        if scroll and attempt%2==0:swipe(down=up)
        time.sleep(1)
    raise AssertionError('Missing: '+label)

def tap_node(n):
    box=bounds(n)
    if not box:raise AssertionError('Element has no visible bounds')
    a,b,c,d=box;adb('shell','input','tap',str((a+c)//2),str((b+d)//2))
def tap(label,scroll=False,field=False):
    # A node can be reported as visible even when clipped by the screen edge.
    # Bring it into the usable area before tapping so we do not hit system bars.
    for _ in range(6):
        _,n=wait(label,scroll=scroll,exact=True,field=field)
        if n.get('enabled')=='false':raise AssertionError('Disabled control: '+label)
        a,b,c,d=bounds(n);_,height=screen_size();mid=(b+d)//2
        if height//12 <= mid <= height*11//12:
            if label=='Add to sale':mark('Add-to-sale control bounds: '+str((a,b,c,d))+'; screen height: '+str(height))
            tap_node(n);print('Tapped:',label,flush=True);return
        if not scroll:raise AssertionError('Control outside usable screen: '+label)
        swipe(down=mid<height//12)
    raise AssertionError('Could not position control: '+label)
def mark(message):print('::notice title=Verdant Android test::'+message,flush=True)

def diagnose_signin():
    # Do not print field contents, tokens or the full screen. Only identify known
    # static status messages and aggregate counts from the synthetic fixture.
    try:
        root=snapshot()
        known=['Network request failed','Could not sign in to the test shop.',
               'The stock response was invalid.','The sign-in response was invalid.',
               'Shop access ended. Sign in again.','Only synthetic test accounts can sign in here.',
               'Connection needed to continue.','Sign in','Please wait']
        visible=[label for label in known if find(root,label) is not None]
        mark('Sign-in screen state: '+(', '.join(visible) if visible else 'none of the known labels'))
    except Exception:mark('Sign-in screen state unavailable')
    try:
        calls=state('state').get('calls',{})
        mark('Fixture request counts: '+', '.join(k+'='+str(calls.get(k,0)) for k in ['signIn','getUser','reads','rejected']))
    except Exception:mark('Fixture request counts unavailable')

def enter(label,value,scroll=False):
    tap(label,scroll=scroll,field=True)
    adb('shell','input','text',value)
    adb('shell','input','keyevent','4')

def focused_field(label):
    for _ in range(4):
        _,field=wait(label,timeout=8,field=True)
        if field.get('focused')=='true':return field
        tap_node(field)
    _,field=wait(label,timeout=8,field=True)
    if field.get('focused')!='true':raise AssertionError('Could not focus synthetic sign-in field: '+label)
    return field

def dismiss_fixture_keyboard():
    # Back can leave the app if the IME never opened; only press it when shown.
    keyboard=adb('shell','dumpsys','input_method')
    if re.search(r'\b(?:mInputShown|mIsInputViewShown)=true\b',keyboard):
        adb('shell','input','keyevent','4')

def enter_login_field(label,value,masked=False):
    for _ in range(3):
        field=focused_field(label)
        if masked and field.get('password')!='true':raise AssertionError('Synthetic password field is not marked protected')
        # Replace prior text rather than appending if Android dropped a key or focus changed.
        adb('shell','input','keycombination','113','29') # Ctrl+A
        adb('shell','input','keyevent','67') # Delete
        adb('shell','input','text',value)
        _,field=wait(label,timeout=10,field=True)
        observed=field.get('text','')
        # Some Android images redact the password node's text entirely.
        entered = (field.get('password')=='true' and (not observed or len(observed)==len(value))) if masked else observed==value
        if field.get('focused')=='true' and entered:
            dismiss_fixture_keyboard()
            return
    raise AssertionError('Synthetic sign-in input verification failed: '+label)

def submit_synthetic_signin(timeout):
    # A failed field fill is never submitted. Do not retry authentication calls.
    enter_login_field('Email address',FIXTURE_EMAIL)
    enter_login_field('Password',FIXTURE_PASSWORD,masked=True)
    _,email=wait('Email address',timeout=10,field=True)
    if email.get('text')!=FIXTURE_EMAIL:raise AssertionError('Synthetic email changed before submission')
    tap('Sign in',scroll=True)
    try:wait('What do you need to do?',timeout,scroll=True,exact=True)
    except AssertionError:
        diagnose_signin()
        raise

def confirm(label):
    # The status banner sits above the form, outside a short viewport after submitting.
    # Move back to the banner without ever pressing the submit button a second time.
    scroll_to_top()
    wait(label,35,scroll=True,up=True,exact=True)

def report_deltas(before):
    try:
        counts=state('state')['counts']
        keys=('sales','payments','movements','cashbook','requests')
        mark('Synthetic ledger changes: '+', '.join(f'{key}={counts[key]-before[key]}' for key in keys))
    except (KeyError, OSError, ValueError):
        mark('Synthetic ledger changes unavailable')

def main():
    before=state('reset','POST');mark('Reset synthetic shop')
    baseline.update(before['counts'])
    if not APK.is_file():raise AssertionError('Test APK was not built')
    adb('reverse','tcp:3000','tcp:3000');adb('reverse','tcp:54321','tcp:54321')
    adb('install','-r',str(APK),timeout=120);adb('shell','am','start','-W','-n',APP+'/.MainActivity');mark('Installed and opened Android app')
    wait('Email address',90,field=True)
    submit_synthetic_signin(90)
    mark('Synthetic shop sign-in passed')
    tap('Check stock / maal',scroll=True);wait('Fixture Rice',30,scroll=True);mark('Android stock view opened')
    scroll_to_top();tap('Back');tap('Sell to a customer',scroll=True)
    tap('Sell to a customer — Fixture Rice',scroll=True)
    _,quantity_field=wait('Quantity: Fixture Rice',30,scroll=True,field=True)
    if quantity_field.get('text')!='1':raise AssertionError('Synthetic sale quantity was not one')
    mark('Selected the intended synthetic product with quantity one')
    fixture_rice=next(p for p in before['products'] if p['id']==before['fixture']['products']['rice'])
    if str(fixture_rice['current_stock']) not in ['10','10.000']:raise AssertionError('Unexpected starting fixture stock')
    tap('Add to sale',scroll=True)
    wait('Total:',30,scroll=True);mark('Android sale basket prepared')
    tap('Digital',scroll=True);wait('Payment method: Digital',20,exact=True);mark('Digital payment selected')
    tap('Record sale',scroll=True);mark('Record sale tapped');confirm('Sale confirmed.');tap('Acknowledge receipt',scroll=True);mark('Android digital sale confirmed')
    scroll_to_top();tap('Back');tap('Record a daily expense',scroll=True)
    enter('What was the expense?','Fixture%srent',scroll=True)
    enter('Expense category','Rent',scroll=True)
    enter('Amount','125.50',scroll=True)
    tap('Record expense',scroll=True);confirm('Expense confirmed.');tap('Acknowledge receipt',scroll=True);mark('Android expense confirmed')
    scroll_to_top();tap('Back');tap('Collect udhaar',scroll=True)
    tap('Collect udhaar — Fixture Credit Customer',scroll=True);enter('Amount received','2.50',scroll=True)
    tap('Record payment',scroll=True);confirm('Payment confirmed.');tap('Acknowledge receipt',scroll=True);mark('Android udhaar collection confirmed')
    after=state('state')
    for key in ['sales','movements']:
        if after['counts'][key]!=before['counts'][key]+1:raise AssertionError('Wrong fixture ledger count: '+key)
    if after['counts']['payments']!=before['counts']['payments']+2:raise AssertionError('Wrong fixture payment count')
    if after['counts']['cashbook']!=before['counts']['cashbook']+3:raise AssertionError('Wrong fixture cashbook count')
    credit=next(s for s in after['sales'] if s['id']==before['fixture']['sales']['credit'])
    if str(credit['balance_due']) not in ['4.5','4.50']:raise AssertionError('Wrong credit balance')
    rice=next(p for p in after['products'] if p['id']==before['fixture']['products']['rice'])
    if str(rice['current_stock']) not in ['9','9.000']:raise AssertionError('Unexpected fixture stock')
    new_sales=[sale for sale in after['sales'] if sale['id'] not in {old['id'] for old in before['sales']}]
    if len(new_sales)!=1 or new_sales[0]['payment_method']!='digital' or str(new_sales[0]['total']) not in ['5','5.0','5.00']:
        raise AssertionError('Unexpected fixture sale or payment method')
    scroll_to_top();tap('Sign out');wait('Email address');print('PASS: Android fixture sign-in, catalog, sale, expense, collection, shared ledger, and sign-out')

baseline={}

if __name__=='__main__':
    try:main()
    except Exception as exc:
        print('FAIL:',str(exc),file=sys.stderr)
        if baseline:report_deltas(baseline)
        try:
            root=snapshot()
            labels=['Fixture Rice','Quantity','Add to sale','Items in sale','Add an item to start a sale.','Total:',
                    'Payment method','Digital','Record sale','Sale confirmed','Record expense','Expense confirmed','Sign in',
                    'Check the products and quantities.','The quantity is greater than the available stock.',
                    'A product or price changed. Refresh and review the sale.','Network request failed',
                    'Could not confirm this sale.','Please wait','Sale amount is too large.',
                    'Transaction recovery','Acknowledge receipt','Recovery could not be checked']
            visible=[label for label in labels if find(root,label) is not None]
            mark('Visible test labels: '+(', '.join(visible) if visible else 'none'))
            # Only print fixed, known status fragments, never arbitrary text or field values.
            known=['Check the products and quantities.','The quantity is greater than the available stock.',
                   'Sale amount is too large.','BigInt','not implemented','not supported',
                   'Add at least one product.','A product or price changed. Refresh and review the sale.',
                   'Could not safely start the sale.','Could not confirm this sale.','Request could not be confirmed',
                   'Network request failed','Check the expense details.','Check the amount and balance due.']
            for _ in range(4):
                messages=[label for label in known if find(root,label) is not None]
                if messages:mark('Known test status: '+', '.join(messages));break
                swipe(down=True);root=snapshot()
        except Exception:pass
        detail=str(exc) if isinstance(exc,AssertionError) else type(exc).__name__
        detail=detail.replace('%','%25').replace('\r','%0D').replace('\n','%0A')[:180]
        print('::error title=Verdant Android test::'+detail,flush=True)
        raise SystemExit(1)

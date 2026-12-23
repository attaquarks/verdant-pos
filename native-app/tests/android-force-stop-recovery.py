#!/usr/bin/env python3
"""Force-stop the real fixture APK at controlled ledger boundaries on a disposable emulator.
The test relay listens only on host loopback. The app contains no fault-injection code.
"""
import http.client
import http.server
import importlib.util
import json
import subprocess
import sys
import threading
from decimal import Decimal
from pathlib import Path

spec = importlib.util.spec_from_file_location('fixture_ui', Path(__file__).with_name('android-live-smoke.py'))
ui = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ui)


class Gate:
    def __init__(self, route, when):
        self.route, self.when = route, when
        self.reached, self.release = threading.Event(), threading.Event()
        self.status = None


class Relay(http.server.ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self):
        super().__init__(('127.0.0.1', 0), Handler)
        self.lock = threading.Lock()
        self.gate = None
        self.calls = []

    def arm(self, route, when):
        with self.lock:
            assert self.gate is None
            self.gate = Gate(route, when)
            return self.gate

    def attempts(self, route):
        with self.lock:
            return [data for p, data in self.calls if p == route]


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # No authorization, headers or payloads in logs.

    def do_GET(self): self.relay()
    def do_POST(self): self.relay()

    def relay(self):
        if not self.path.startswith('/api/native/v1/'):
            self.send_error(404)
            return
        size = int(self.headers.get('Content-Length', 0))
        if size < 0 or size > 32768 or self.headers.get('Transfer-Encoding'):
            self.send_error(400)
            return
        body = self.rfile.read(size) if size else None
        gate = None
        if self.command == 'POST':
            with self.server.lock:
                self.server.calls.append((self.path, body))
                if self.server.gate and self.path == self.server.gate.route:
                    gate = self.server.gate
                    self.server.gate = None
        if gate and gate.when == 'before':
            gate.reached.set()  # The ledger has not received this POST.
            gate.release.wait(90)
            return  # Never forward this first attempt.

        upstream = http.client.HTTPConnection('127.0.0.1', 3000, timeout=20)
        allowed = ('Authorization','Content-Type','X-Verdant-Fixture-Scope')
        try:
            upstream.request(self.command, self.path, body=body,
                             headers={name:self.headers[name] for name in allowed if name in self.headers})
            result = upstream.getresponse()
            payload = result.read(262145)
            if len(payload) > 262144:
                self.send_error(502)
                return
            if gate and gate.when == 'after':
                gate.status = result.status
                gate.reached.set()  # Response has been consumed from the ledger, never sent to Android.
                gate.release.wait(90)
                return
            self.send_response(result.status)
            self.send_header('Content-Type','application/json')
            self.send_header('Cache-Control','no-store')
            self.send_header('Content-Length',str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):
            pass
        finally:
            upstream.close()


def force_stop():
    ui.adb('shell','am','force-stop',ui.APP)
    running = subprocess.run(['adb','shell','pidof',ui.APP],capture_output=True,text=True,check=False,timeout=15)
    assert not running.stdout.strip() and running.returncode == 1, 'Fixture app process was not stopped'


def sign_in():
    ui.adb('shell','am','start','-W','-n',ui.APP+'/.MainActivity')
    ui.wait('Email address',60,field=True)
    ui.enter('Email address','owner@verdant-fixture.test');ui.enter('Password','Verdant-fixture-owner-2026!')
    ui.tap('Sign in')
    try: ui.wait('What do you need to do?',45,scroll=True,exact=True)
    except AssertionError:
        ui.diagnose_signin()
        raise
    ui.scroll_to_top()


def counts(): return ui.state('state')['counts']


def assert_delta(before, **deltas):
    current=counts()
    for name in ('sales','payments','movements','cashbook','requests'):
        assert current[name]-before[name]==deltas.get(name,0), f'Unexpected isolated ledger delta: {name}'


def before_sale(relay, fixture):
    route='/api/native/v1/recovery/sales'
    gate=relay.arm(route,'before')
    try:
        ui.tap('Sell to a customer',scroll=True)
        ui.tap('Sell to a customer — Fixture Rice',scroll=True)
        ui.tap('Add to sale',scroll=True)
        ui.tap('Digital',scroll=True)
        ui.tap('Record sale',scroll=True)
        assert gate.reached.wait(35), 'First sale did not reach the pre-ledger interruption gate'
        assert_delta(fixture['counts'])
        force_stop()
    finally: gate.release.set()
    sign_in()
    ui.wait('Retry the saved transaction',30,exact=True)
    assert len(relay.attempts(route))==1, 'Signing in must not replay a sale'
    ui.tap('Check saved transaction',scroll=True)
    ui.confirm('The result is still unknown. Do not enter a new transaction for the same sale or payment.')
    assert_delta(fixture['counts'])
    assert len(relay.attempts(route))==1, 'Check must not post the interrupted sale'
    ui.tap('Retry the saved transaction',scroll=True)
    ui.confirm('Sale confirmed.')
    attempts=relay.attempts(route)
    assert len(attempts)==2 and attempts[0]==attempts[1], 'Sale retry changed the original body or request ID'
    draft=json.loads(attempts[0]);assert draft['items'][0]['product_id']==fixture['fixture']['products']['rice']
    assert_delta(fixture['counts'],sales=1,payments=1,movements=1,cashbook=1,requests=1)
    ui.tap('Acknowledge receipt',scroll=True)
    ui.mark('Force-stop before ledger delivery: explicit retry posted one unchanged sale; no auto-replay')


def after_collection(relay, fixture):
    route='/api/native/v1/recovery/credits'
    gate=relay.arm(route,'after')
    try:
        ui.tap('Collect udhaar',scroll=True)
        ui.tap('Collect udhaar — Fixture Credit Customer',scroll=True)
        ui.enter('Amount received','2.50',scroll=True)
        ui.tap('Record payment',scroll=True)
        assert gate.reached.wait(35) and gate.status==200, 'Collection did not commit before its response was withheld'
        assert_delta(fixture['counts'],sales=1,payments=2,movements=1,cashbook=2,requests=2)
        force_stop()
    finally: gate.release.set()
    sign_in()
    ui.tap('Check saved transaction',scroll=True)
    ui.confirm('Payment confirmed.')
    assert len(relay.attempts(route))==1, 'A posted collection was sent again'
    force_stop();sign_in()
    ui.wait('Acknowledge receipt',30,exact=True)  # Receipt survives another restart, before acknowledgment.
    assert len(relay.attempts(route))==1, 'Receipt restart should not write another collection'
    ui.tap('Acknowledge receipt',scroll=True)
    ui.wait('What do you need to do?',30,exact=True)
    assert ui.find(ui.snapshot(),'Transaction recovery',exact=True) is None, 'Recovery did not clear after receipt acknowledgment'
    after=ui.state('state')
    rice=next(p for p in after['products'] if p['id']==fixture['fixture']['products']['rice'])
    credit=next(row for row in after['sales'] if row['id']==fixture['fixture']['sales']['credit'])
    assert Decimal(str(rice['current_stock']))==Decimal('9'), 'Wrong stock after recovered sale'
    assert Decimal(str(credit['balance_due']))==Decimal('4.50'), 'Wrong udhaar balance after recovery'
    assert_delta(fixture['counts'],sales=1,payments=2,movements=1,cashbook=2,requests=2)
    ui.mark('Force-stop after collection commit: receipt recovered without a second POST and survived another restart')


def unreadable_record(relay, fixture):
    # The test-only native module runs as this app's own UID on the disposable
    # emulator. It temporarily removes read permission from exactly one file;
    # it does not alter the encrypted record, key, or Android sandbox.
    before=ui.state('state')
    route='/api/native/v1/recovery/sales'
    credit='/api/native/v1/recovery/credits';expense='/api/native/v1/recovery/expenses'
    initial={r:len(relay.attempts(r)) for r in (route,credit,expense)}
    gate=relay.arm(route,'before')
    try:
        ui.tap('Sell to a customer',scroll=True)
        ui.tap('Sell to a customer — Fixture Rice',scroll=True)
        ui.tap('Add to sale',scroll=True)
        ui.tap('Record sale',scroll=True)
        assert gate.reached.wait(35), 'Pending sale did not reach the interruption point'
        assert_delta(before['counts'])
        force_stop()
    finally: gate.release.set()
    sign_in()
    ui.wait('Retry the saved transaction',30,exact=True)
    ui.tap('TEST: Make recovery unreadable',scroll=True)
    view='home'
    try:
        ui.wait('TEST: recovery file is unreadable',30,scroll=True,exact=True)
        force_stop()
        sign_in()
        # No Check tap yet: the new process must fail closed during sign-in.
        unavailable='Recovery could not be checked. New transactions remain blocked until recovery is available.'
        ui.wait(unavailable,30,scroll=True,up=True,exact=True)
        assert_delta(before['counts'])
        assert len(relay.attempts(route))==initial[route]+1, 'Startup resent the original sale'
        ui.mark('Android started while the protected record was unreadable and did not send the sale')
        ui.tap('Check saved transaction',scroll=True)
        ui.wait(unavailable,30,scroll=True,up=True,exact=True)
        # Check each kind of new transaction is actually disabled in the real UI.
        ui.tap('Sell to a customer',scroll=True);view='sale'
        _,control=ui.wait('Sell to a customer — Fixture Rice',30,scroll=True,exact=True)
        assert control.get('enabled')=='false', 'A new sale was not blocked'
        ui.scroll_to_top();ui.tap('Back',scroll=True);view='home'
        ui.tap('Record a daily expense',scroll=True);view='expense'
        _,control=ui.wait('Record expense',30,scroll=True,exact=True)
        assert control.get('enabled')=='false', 'A new expense was not blocked'
        ui.scroll_to_top();ui.tap('Back',scroll=True);view='home'
        ui.tap('Collect udhaar',scroll=True);view='credit'
        _,control=ui.wait('Collect udhaar — Fixture Credit Customer',30,scroll=True,exact=True)
        assert control.get('enabled')=='false', 'A new payment was not blocked'
        assert_delta(before['counts'])
        assert len(relay.attempts(route))==initial[route]+1, 'A new sale was sent during a read failure'
        assert len(relay.attempts(credit))==initial[credit], 'A new payment was sent during a read failure'
        assert len(relay.attempts(expense))==initial[expense], 'A new expense was sent during a read failure'
        ui.mark('Unreadable protected file blocked new synthetic sales, payments and expenses')
    finally:
        # The fixture control restores the exact original permission bits.
        if view!='home':
            ui.scroll_to_top();ui.tap('Back',scroll=True)
        ui.tap('TEST: Restore recovery access',scroll=True)
        ui.wait('TEST: recovery access restored',30,scroll=True,exact=True)
    ui.tap('Check saved transaction',scroll=True)
    ui.confirm('The result is still unknown. Do not enter a new transaction for the same sale or payment.')
    ui.tap('Retry the saved transaction',scroll=True)
    ui.confirm('Sale confirmed.')
    attempts=relay.attempts(route)
    assert len(attempts)==initial[route]+2 and attempts[-1]==attempts[-2], 'Restored recovery did not retry the original sale'
    assert_delta(before['counts'],sales=1,payments=1,movements=1,cashbook=1,requests=1)
    ui.tap('Acknowledge receipt',scroll=True)
    ui.mark('Original protected sale survived a restart while unreadable and was recovered exactly once')


def main():
    fixture=ui.state('reset','POST')  # Previous smoke already acknowledged all its receipts.
    relay=Relay()
    thread=threading.Thread(target=relay.serve_forever,daemon=True);thread.start()
    try:
        ui.adb('reverse','tcp:3000',f'tcp:{relay.server_port}')
        force_stop();sign_in()
        before_sale(relay,fixture)
        after_collection(relay,fixture)
        unreadable_record(relay,fixture)
    finally:
        relay.shutdown();relay.server_close();thread.join(timeout=5)
        ui.adb('reverse','tcp:3000','tcp:3000')


if __name__=='__main__':
    try: main()
    except Exception as exc:
        detail=str(exc) if isinstance(exc,AssertionError) else type(exc).__name__
        print('::error title=Verdant Android recovery::'+detail.replace('%','%25').replace('\r','%0D').replace('\n','%0A')[:180],flush=True)
        sys.exit(1)

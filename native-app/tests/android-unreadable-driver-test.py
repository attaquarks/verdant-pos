#!/usr/bin/env python3
"""Validate the synthetic Android unreadable-record driver's checks and cleanup."""
import copy
import importlib.util
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch
from xml.etree.ElementTree import Element

spec=importlib.util.spec_from_file_location('recovery_test',Path(__file__).with_name('android-force-stop-recovery.py'))
driver=importlib.util.module_from_spec(spec);spec.loader.exec_module(driver)

class Relay:
    def __init__(self): self.calls={}
    def attempts(self,route):return self.calls.get(route,[])
    def arm(self,route,when):
        self.route=route;assert when=='before'
        return SimpleNamespace(reached=SimpleNamespace(wait=lambda seconds:True),release=SimpleNamespace(set=lambda:None))
    def post(self):self.calls.setdefault(self.route,[]).append(b'synthetic-original')

class FakeUI:
    def __init__(self,relay,enable_new_sale=False):
        self.relay=relay;self.denied=False;self.restored=False;self.enable_new_sale=enable_new_sale
        self.boots=[];self.stopped=False
        self.counts=dict(sales=0,payments=0,movements=0,cashbook=0,requests=0)
    def state(self,*args):return {'counts':copy.copy(self.counts)}
    def force_stop(self): self.stopped=True
    def sign_in(self):
        assert self.stopped
        self.stopped=False
        self.boots.append(self.denied)
    def tap(self,label,**kwargs):
        if label=='Record sale':self.relay.post()
        if label=='TEST: Make recovery unreadable':self.denied=True
        if label=='TEST: Restore recovery access':self.denied=False;self.restored=True
        if label=='Retry the saved transaction':
            assert self.restored;self.relay.post()
            for key in self.counts:self.counts[key]+=1
    def wait(self,label,*args,**kwargs):
        if label.startswith('Recovery could not be checked.'):
            assert self.denied and self.boots[-1] is True, 'Must detect the fault after a cold restart'
        if label in ['Sell to a customer — Fixture Rice','Record expense','Collect udhaar — Fixture Credit Customer']:
            return None,Element('node',{'enabled':'true' if self.enable_new_sale and label.startswith('Sell') else 'false'})
        return None,None
    def confirm(self,label):pass
    def mark(self,message):pass
    def scroll_to_top(self):pass

class DriverTest(unittest.TestCase):
    def test_original_request_recovers_after_read_access_returns(self):
        relay=Relay();fake=FakeUI(relay)
        with patch.object(driver,'ui',fake),patch.object(driver,'force_stop',fake.force_stop),patch.object(driver,'sign_in',fake.sign_in):
            driver.unreadable_record(relay,{})
        self.assertTrue(fake.restored)
        self.assertEqual(fake.boots,[False,True])
        self.assertEqual(relay.attempts(relay.route),[b'synthetic-original']*2)
    def test_failure_restores_original_access_without_retrying(self):
        relay=Relay();fake=FakeUI(relay,enable_new_sale=True)
        with patch.object(driver,'ui',fake),patch.object(driver,'force_stop',fake.force_stop),patch.object(driver,'sign_in',fake.sign_in):
            with self.assertRaisesRegex(AssertionError,'A new sale was not blocked'):
                driver.unreadable_record(relay,{})
        self.assertTrue(fake.restored)
        self.assertEqual(fake.boots,[False,True])
        self.assertEqual(relay.attempts(relay.route),[b'synthetic-original'])

if __name__=='__main__':unittest.main()

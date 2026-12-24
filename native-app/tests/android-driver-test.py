#!/usr/bin/env python3
"""Fast, synthetic checks for the emulator test driver's screen-edge handling."""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch
from xml.etree.ElementTree import Element

spec = importlib.util.spec_from_file_location('verdant_android_smoke', Path(__file__).with_name('android-live-smoke.py'))
driver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(driver)

def node(bounds, enabled='true'):
    return Element('node', {'bounds': bounds, 'enabled': enabled})

class DriverChecks(unittest.TestCase):
    def test_selects_the_requested_product_in_a_flattened_accessibility_tree(self):
        root=Element('node')
        empty=Element('node',{'text':'SELL TO A CUSTOMER','content-desc':'Sell to a customer — Fixture Empty Jar','clickable':'true','bounds':'[10,100][500,160]'})
        rice=Element('node',{'text':'SELL TO A CUSTOMER','content-desc':'Sell to a customer — Fixture Rice','clickable':'true','bounds':'[10,200][500,260]'})
        root.extend([empty,Element('node',{'text':'Fixture Rice','bounds':'[10,170][500,190]'}),rice])
        self.assertIs(driver.find(root,'Sell to a customer — Fixture Rice'),rice)
        self.assertIsNone(driver.find(root,'Sell to a customer — Unknown Product'))

    def test_matches_an_exact_action_and_only_an_editable_input(self):
        root=Element('node')
        longer=Element('node',{'text':'DIGITAL ONLY','clickable':'true','bounds':'[0,0][10,10]'})
        digital=Element('node',{'text':'DIGITAL','clickable':'true','bounds':'[0,10][10,20]'})
        caption=Element('node',{'text':'Amount','bounds':'[0,20][10,30]'})
        amount=Element('node',{'class':'android.widget.EditText','content-desc':'Amount','bounds':'[0,30][10,40]'})
        root.extend([longer,digital,caption,amount])
        self.assertIs(driver.find(root,'Digital',exact=True),digital)
        self.assertIs(driver.find(root,'Amount',field=True),amount)

    def test_login_replaces_dropped_input_before_submitting(self):
        first=Element('node',{'focused':'true','text':'owner@verdant-fixture.tes'})
        correct=Element('node',{'focused':'true','text':driver.FIXTURE_EMAIL})
        with patch.object(driver,'focused_field',return_value=first), \
             patch.object(driver,'wait',side_effect=[(None,first),(None,correct)]), \
             patch.object(driver,'adb') as adb,patch.object(driver,'dismiss_fixture_keyboard') as dismiss:
            driver.enter_login_field('Email address',driver.FIXTURE_EMAIL)
            self.assertEqual(adb.call_args_list[0].args,('shell','input','keycombination','113','29'))
            self.assertEqual(adb.call_args_list[3].args,adb.call_args_list[0].args)
            self.assertEqual(adb.call_count,6)
            dismiss.assert_called_once()

    def test_login_does_not_submit_a_changed_email_or_depend_on_unmasked_password(self):
        wrong=Element('node',{'focused':'false','text':'incomplete'})
        with patch.object(driver,'enter_login_field') as fill,patch.object(driver,'wait',return_value=(None,wrong)),patch.object(driver,'tap') as tap:
            with self.assertRaisesRegex(AssertionError,'changed before submission'):
                driver.submit_synthetic_signin(30)
            self.assertTrue(fill.call_args.kwargs['masked'])
            tap.assert_not_called()
        masked=Element('node',{'focused':'true','password':'true','text':''})
        with patch.object(driver,'focused_field',return_value=masked),patch.object(driver,'wait',return_value=(None,masked)), \
             patch.object(driver,'adb'),patch.object(driver,'dismiss_fixture_keyboard'):
            driver.enter_login_field('Password',driver.FIXTURE_PASSWORD,masked=True)

    def test_keyboard_back_is_only_sent_when_the_keyboard_is_shown(self):
        with patch.object(driver,'adb',side_effect=['mInputShown=false','mInputShown=true','']) as adb:
            driver.dismiss_fixture_keyboard();driver.dismiss_fixture_keyboard()
            self.assertEqual(adb.call_count,3)
            self.assertEqual(adb.call_args.args,('shell','input','keyevent','4'))

    def test_receipt_search_starts_at_the_top_without_resubmitting(self):
        with patch.object(driver,'scroll_to_top') as top, patch.object(driver,'wait') as wait, patch.object(driver,'tap') as tap:
            driver.confirm('Sale confirmed.')
            top.assert_called_once_with()
            wait.assert_called_once_with('Sale confirmed.',35,scroll=True,up=True,exact=True)
            tap.assert_not_called()

    def test_repositions_clipped_button_before_tap(self):
        with patch.object(driver, 'screen_size', return_value=(1080, 1920)), \
             patch.object(driver, 'wait', side_effect=[(None,node('[10,1800][900,1910]')), (None,node('[10,900][900,1000]'))]), \
             patch.object(driver, 'swipe') as swipe, patch.object(driver, 'tap_node') as tap:
            driver.tap('Add to sale', scroll=True)
            swipe.assert_called_once_with(down=False)
            self.assertEqual(tap.call_count, 1)
            self.assertEqual(tap.call_args.args[0].get('bounds'), '[10,900][900,1000]')

    def test_refuses_disabled_button(self):
        with patch.object(driver, 'wait', return_value=(None,node('[10,900][900,1000]','false'))), \
             patch.object(driver, 'tap_node') as tap:
            with self.assertRaisesRegex(AssertionError, 'Disabled control'):
                driver.tap('Record sale', scroll=True)
            tap.assert_not_called()

    def test_does_not_tap_offscreen_without_scroll_permission(self):
        with patch.object(driver, 'screen_size', return_value=(1080, 1920)), \
             patch.object(driver, 'wait', return_value=(None,node('[10,1800][900,1910]'))), \
             patch.object(driver, 'tap_node') as tap:
            with self.assertRaisesRegex(AssertionError, 'outside usable screen'):
                driver.tap('Sign in')
            tap.assert_not_called()

if __name__ == '__main__':
    unittest.main()

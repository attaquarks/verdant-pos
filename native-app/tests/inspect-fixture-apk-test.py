#!/usr/bin/env python3
"""Synthetic checks for the offline Android manifest inspector."""
import importlib.util, struct, unittest
from pathlib import Path
spec=importlib.util.spec_from_file_location('apk_inspector',Path(__file__).with_name('inspect-fixture-apk.py'))
inspector=importlib.util.module_from_spec(spec);spec.loader.exec_module(inspector)

def fixture_manifest():
    strings=['application','allowBackup','label','Verdant ٹیسٹ']
    data=b'';offsets=[]
    for text in strings:
        raw=text.encode('utf8');offsets.append(len(data));data+=bytes([len(text),len(raw)])+raw+b'\0'
    header=28;start=header+4*len(strings);size=start+len(data)
    pool=struct.pack('<HHI5I',1,header,size,len(strings),0,0x100,start,0)+b''.join(struct.pack('<I',o) for o in offsets)+data
    attrs=[struct.pack('<IIIHBBI',0xffffffff,1,0xffffffff,8,0,0x12,0),
           struct.pack('<IIIHBBI',0xffffffff,2,3,8,0,3,3)]
    node=struct.pack('<HHIII',0x102,16,36+len(attrs)*20,1,0xffffffff)
    node+=struct.pack('<IIHHHHHH',0xffffffff,0,20,20,len(attrs),0,0,0)+b''.join(attrs)
    return struct.pack('<HHI',3,8,8+len(pool)+len(node))+pool+node

class ManifestTests(unittest.TestCase):
    def test_boolean_and_unicode_attributes(self):
        tags=inspector.parse_manifest(fixture_manifest())
        self.assertEqual(tags,[('application',{'allowBackup':False,'label':'Verdant ٹیسٹ'})])
    def test_rejects_invalid_container(self):
        with self.assertRaises(ValueError):inspector.parse_manifest(b'not an android manifest')
    def test_rejects_truncated_data(self):
        original=fixture_manifest()
        with self.assertRaises(ValueError):inspector.parse_manifest(original[:-1])

if __name__=='__main__':unittest.main()

#!/usr/bin/env python3
"""Offline structural checks for a Verdant synthetic APK, not a signature verifier.
Never uploads the package. A passing result does not replace installation or device tests.
"""
import argparse, hashlib, json, struct, zipfile
from pathlib import Path

PACKAGE='com.verdantpos.cloudpilot.android'

def u16(buf,off): return struct.unpack_from('<H',buf,off)[0]
def u32(buf,off): return struct.unpack_from('<I',buf,off)[0]
def len8(buf,pos):
    num=buf[pos];pos+=1
    if num&0x80:num=((num&0x7f)<<8)|buf[pos];pos+=1
    return num,pos
def len16(buf,pos):
    num=u16(buf,pos);pos+=2
    if num&0x8000:num=((num&0x7fff)<<16)|u16(buf,pos);pos+=2
    return num,pos

def read_strings(chunk):
    count,flags,start=u32(chunk,8),u32(chunk,16),u32(chunk,20)
    if count>100000 or 28+count*4>len(chunk) or start>len(chunk):raise ValueError('Invalid manifest string pool')
    result=[]
    for idx in range(count):
        pos=start+u32(chunk,28+idx*4)
        if pos>=len(chunk):raise ValueError('Invalid manifest string offset')
        if flags&0x100:
            _,pos=len8(chunk,pos);length,pos=len8(chunk,pos);end=pos+length;encoding='utf-8'
        else:
            length,pos=len16(chunk,pos);end=pos+2*length;encoding='utf-16le'
        if end>len(chunk):raise ValueError('Invalid manifest string length')
        result.append(chunk[pos:end].decode(encoding))
    return result

def parse_manifest(buf):
    if len(buf)<8 or u16(buf,0)!=3 or u32(buf,4)!=len(buf):raise ValueError('Invalid binary Android manifest')
    strings=None;tags=[];offset=u16(buf,2)
    def string(index):return None if index==0xffffffff else strings[index]
    while offset+8<=len(buf):
        kind,header,size=struct.unpack_from('<HHI',buf,offset)
        if size<header or size<8 or offset+size>len(buf):raise ValueError('Invalid manifest chunk')
        chunk=buf[offset:offset+size]
        if kind==1:strings=read_strings(chunk)
        if kind==0x0102:
            if not strings or header<16:raise ValueError('Missing manifest strings')
            tag=string(u32(chunk,20));start=u16(chunk,24);step=u16(chunk,26);count=u16(chunk,28)
            if step<20 or 16+start+step*count>len(chunk):raise ValueError('Invalid manifest attributes')
            attrs={}
            for idx in range(count):
                pos=16+start+idx*step;_,name,raw=struct.unpack_from('<III',chunk,pos);kind=chunk[pos+15];data=u32(chunk,pos+16)
                value=string(raw) if raw!=0xffffffff else (string(data) if kind==3 else bool(data) if kind==0x12 else data)
                attrs[string(name)]=value
            tags.append((tag,attrs))
        offset+=size
    if offset!=len(buf):raise ValueError('Trailing manifest bytes')
    return tags

def inspect(apk):
    digest=hashlib.sha256()
    with apk.open('rb') as data:
        for block in iter(lambda:data.read(1024*1024),b''):digest.update(block)
    with zipfile.ZipFile(apk) as archive:
        if archive.testzip() is not None:raise ValueError('APK archive integrity failed')
        if archive.getinfo('AndroidManifest.xml').file_size>1024*1024:raise ValueError('Manifest unexpectedly large')
        if archive.getinfo('assets/index.android.bundle').file_size>50*1024*1024:raise ValueError('Bundle unexpectedly large')
        tags=parse_manifest(archive.read('AndroidManifest.xml'))
        root=next(attrs for tag,attrs in tags if tag=='manifest')
        app=next(attrs for tag,attrs in tags if tag=='application')
        if root.get('package')!=PACKAGE or app.get('allowBackup') is not False or app.get('usesCleartextTraffic') is not True:
            raise ValueError('Unexpected fixture APK identity or settings')
        bundle=archive.read('assets/index.android.bundle')
        if b'Only synthetic test accounts can sign in here.' not in bundle:raise ValueError('Fixture account restriction not found')
        central=archive.start_dir
        with apk.open('rb') as data:
            if central<24:raise ValueError('APK has no signing-block trailer')
            data.seek(central-24);tail=data.read(24)
            if len(tail)!=24 or tail[8:]!=b'APK Sig Block 42':raise ValueError('APK signing block not identified')
            size=struct.unpack_from('<Q',tail,0)[0]
            if size<24 or size+8>central:raise ValueError('Invalid signing-block length')
            data.seek(central-size-8)
            if struct.unpack('<Q',data.read(8))[0]!=size:raise ValueError('Invalid signing-block structure')
        arch=sorted({p.split('/')[1] for p in archive.namelist() if p.startswith('lib/') and len(p.split('/'))>2})
        return {'sha256':digest.hexdigest(),'package':root['package'],'version':root.get('versionName'),
                'allowBackup':False,'fixtureCleartext':True,'architectures':arch,'archiveIntegrity':'ok',
                'signingBlock':'present; signature not verified'}

if __name__=='__main__':
    parser=argparse.ArgumentParser(description=__doc__);parser.add_argument('apk',type=Path);args=parser.parse_args()
    try:print(json.dumps(inspect(args.apk),indent=2))
    except (OSError,ValueError,IndexError,KeyError,StopIteration,struct.error,zipfile.BadZipFile) as error:
        parser.exit(1,f'Fixture APK check failed: {error}\n')

// Test APK only. Never copied into the real app or a production build.
import React, {useEffect,useState} from 'react';
import {Button, Text, View} from 'react-native';
import {requireNativeModule} from 'expo';

export default function FixtureRecoveryFault({scope, recoveryStatus}) {
  const [active,setActive]=useState(false),[message,setMessage]=useState('');
  useEffect(()=>{
    if(recoveryStatus!=='unavailable')return;
    let canceled=false;
    (async()=>{
      try{
        if(await requireNativeModule('FixtureRecoveryFault').hasSavedPermissions(scope) && !canceled)setActive(true);
      }catch{if(!canceled)setMessage('TEST: permission check failed');}
    })();
    return()=>{canceled=true;};
  },[scope,recoveryStatus]);
  if(recoveryStatus!=='pending' && !active && !message)return null;
  async function change(restore){
    try {
      const native=requireNativeModule('FixtureRecoveryFault');
      await (restore?native.restoreRead(scope):native.denyRead(scope));
      setActive(!restore);
      setMessage(restore?'TEST: recovery access restored':'TEST: recovery file is unreadable');
    } catch { setMessage('TEST: permission change failed'); }
  }
  return <View><Text>{message}</Text>{(active||recoveryStatus==='pending')&&
    <Button title={active?'TEST: Restore recovery access':'TEST: Make recovery unreadable'} onPress={()=>change(active)}/>}</View>;
}

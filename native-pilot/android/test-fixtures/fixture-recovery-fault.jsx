// Test APK only. Never copied into the real app or a production build.
import React, {useState} from 'react';
import {Button, Text, View} from 'react-native';
import {requireNativeModule} from 'expo';

export default function FixtureRecoveryFault({scope, recoveryStatus}) {
  const [active,setActive]=useState(false),[message,setMessage]=useState('');
  if(recoveryStatus!=='pending' && !active && !message)return null;
  async function change(restore){
    try {
      const native=requireNativeModule('FixtureRecoveryFault');
      await (restore?native.restoreRead(scope):native.denyRead(scope));
      setActive(!restore);
      setMessage(restore?'TEST: recovery access restored':'TEST: recovery file is unreadable');
    } catch { setMessage('TEST: permission change failed'); }
  }
  return <View><Text>{message}</Text><Button title={active?'TEST: Restore recovery access':'TEST: Make recovery unreadable'}
    onPress={()=>change(active)}/></View>;
}

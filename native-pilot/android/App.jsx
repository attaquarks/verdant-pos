import React, { useMemo, useState, useEffect, useRef } from 'react';
import { AppState, Button, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import * as Crypto from 'expo-crypto';
import { createVerdantClient } from './shared/verdant-client.js';
import { words } from './shared/words.js';

export default function App() {
  const [lang,setLang]=useState('en'),[night,setNight]=useState(false),[email,setEmail]=useState(''),[password,setPassword]=useState('');
  const [catalog,setCatalog]=useState(null),[selected,setSelected]=useState(null),[quantity,setQuantity]=useState('1');
  const [view,setView]=useState('home'),[busy,setBusy]=useState(false),[hidden,setHidden]=useState(false),[notice,setNotice]=useState('');
  const signed=useRef(false);const t=words[lang];const ink=night?'#f0f8f1':'#18392b';const bg=night?'#12241c':'#f2f7f3';const panel=night?'#20372b':'#ffffff';
  const client=useMemo(()=>createVerdantClient({platform:'android-emulator',newId:()=>Crypto.randomUUID(),
    onSessionEnd:()=>{signed.current=false;setCatalog(null);setSelected(null);setView('home');}}),[]);
  useEffect(()=>{const sub=AppState.addEventListener('change',state=>{
    if(state!=='active'){setHidden(true);return;}
    if(!signed.current){setHidden(false);return;}
    client.catalog().then(c=>{setCatalog(c);setHidden(false);}).catch(()=>{setNotice('Connection needed to continue.');});
  });return()=>sub.remove();},[client]);
  async function signIn(){setBusy(true);setNotice('');try{const c=await client.signIn(email,password);signed.current=true;setCatalog(c);setPassword('');}catch(err){setPassword('');setNotice(err.message);}finally{setBusy(false);}}
  async function refresh(){setBusy(true);try{const c=await client.catalog();setCatalog(c);setSelected(old=>c.items.find(x=>x.id===old?.id)||null);setHidden(false);}catch(err){setNotice(err.message);}finally{setBusy(false);}}
  async function sale(retry=false){setBusy(true);setNotice('');try{await(retry?client.retrySale():client.recordSale(selected,quantity));setNotice(t.confirmed);try{setCatalog(await client.catalog());}catch{}setSelected(null);}catch(err){setNotice(client.hasPendingSale()?t.retryNotice:err.message);}finally{setBusy(false);}}
  function signOut(){if(client.hasPendingSale()){setNotice(t.signOutPending);return;}client.signOut();setNotice('');}
  const text=(style={})=>[style,{color:ink,textAlign:lang==='ur'?'right':'left'}];
  return <SafeAreaView style={[s.safe,{backgroundColor:bg}]}><ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
    <Text accessibilityRole="header" style={text(s.title)}>{t.title}</Text><Text style={text(s.test)}>{t.test}</Text>
    <View style={s.toolbar}><Button title={t.language} onPress={()=>setLang(lang==='en'?'ur':'en')}/><Button title={night?t.day:t.night} onPress={()=>setNight(!night)}/>{catalog&&<Button title={t.signOut} onPress={signOut} disabled={busy}/>}</View>
    {!!notice&&<Text accessibilityLiveRegion="polite" style={text(s.notice)}>{notice}</Text>}
    {hidden&&catalog?<View style={[s.panel,{backgroundColor:panel}]}><Text style={text()}>Connection needed to continue.</Text><Button title={t.refresh} onPress={refresh} disabled={busy}/></View>:
    !catalog?<View style={[s.panel,{backgroundColor:panel}]}><Text accessibilityRole="header" style={text(s.heading)}>{t.signIn}</Text>
      <Text style={text()}>{t.email}</Text><TextInput accessibilityLabel={t.email} autoCapitalize="none" keyboardType="email-address" value={email} onChangeText={setEmail} style={[s.input,{color:ink,borderColor:ink}]} />
      <Text style={text()}>{t.password}</Text><TextInput accessibilityLabel={t.password} secureTextEntry value={password} onChangeText={setPassword} style={[s.input,{color:ink,borderColor:ink}]} />
      <Button title={busy?t.waiting:t.signIn} onPress={signIn} disabled={busy}/></View>:
      view==='home'?<View><Text accessibilityRole="header" style={text(s.heading)}>{t.question}</Text>
        <View style={[s.panel,{backgroundColor:panel}]}><Button title={t.sell} onPress={()=>setView('sale')}/></View>
        <View style={[s.panel,{backgroundColor:panel}]}><Button title={t.stock} onPress={()=>setView('stock')}/></View>
        <View style={[s.panel,{backgroundColor:panel}]}><Button title={`${t.collect} · ${t.soon}`} disabled/></View>
        <View style={[s.panel,{backgroundColor:panel}]}><Button title={`${t.expense} · ${t.soon}`} disabled/></View></View>:
      <View style={[s.panel,{backgroundColor:panel}]}><Button title={t.back} onPress={()=>{setView('home');setSelected(null)}}/><Text accessibilityRole="header" style={text(s.heading)}>{view==='sale'?t.sell:t.stock}</Text><Button title={t.refresh} onPress={refresh} disabled={busy}/>
        {client.hasPendingSale()&&<View><Text style={text(s.notice)}>{t.retryNotice}</Text><Button title={t.retry} onPress={()=>sale(true)} disabled={busy}/></View>}
        {catalog.items.map(item=><View key={item.id} style={s.item}><Text style={text(s.itemTitle)}>{item.name}</Text><Text style={text()}>{t.stock}: {item.stock} · {t.price}: {t.currency} {item.price}</Text>{view==='sale'&&<Button title={t.sell} onPress={()=>setSelected(item)} disabled={busy||client.hasPendingSale()}/>}</View>)}
        {selected&&view==='sale'&&<View style={s.item}><Text style={text(s.heading)}>{selected.name}</Text><Text style={text()}>{t.quantity}</Text><TextInput accessibilityLabel={t.quantity} keyboardType="decimal-pad" value={quantity} onChangeText={setQuantity} style={[s.input,{color:ink,borderColor:ink}]}/><Button title={busy?t.waiting:t.record} onPress={()=>sale()} disabled={busy}/></View>}</View>}
  </ScrollView></SafeAreaView>;
}
const s=StyleSheet.create({safe:{flex:1},content:{padding:18,paddingTop:40,gap:12},title:{fontSize:25,fontWeight:'700'},test:{fontSize:11,fontWeight:'700'},toolbar:{flexDirection:'row',flexWrap:'wrap',gap:7},panel:{padding:16,borderRadius:12,gap:10,marginVertical:5},heading:{fontSize:20,fontWeight:'700',marginVertical:8},input:{borderWidth:1,borderRadius:7,padding:10},item:{paddingVertical:14,gap:6,borderBottomWidth:1,borderColor:'#c7d7cb'},itemTitle:{fontSize:17,fontWeight:'700'},notice:{padding:10,fontWeight:'600'}});

import React, { useMemo, useState, useEffect, useRef } from 'react';
import { AppState, Button, SafeAreaView, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import * as Crypto from 'expo-crypto';
import { createVerdantClient, saleTotal } from './shared/verdant-client.js';
import { words } from './shared/words.js';
import { protectedRecovery } from './protected-recovery.js';

export default function App() {
  const [lang,setLang]=useState('en'),[night,setNight]=useState(false),[email,setEmail]=useState(''),[password,setPassword]=useState('');
  const [catalog,setCatalog]=useState(null),[selected,setSelected]=useState(null),[quantity,setQuantity]=useState('1'),[basket,setBasket]=useState([]);
  const [view,setView]=useState('home'),[busy,setBusy]=useState(false),[hidden,setHidden]=useState(false),[notice,setNotice]=useState('');
  const [description,setDescription]=useState(''),[category,setCategory]=useState(''),[amount,setAmount]=useState(''),[payment,setPayment]=useState('cash'),[customer,setCustomer]=useState('');
  const [creditPage,setCreditPage]=useState(null),[selectedCredit,setSelectedCredit]=useState(null),[received,setReceived]=useState('');
  const signed=useRef(false),viewRef=useRef(view);viewRef.current=view;const t=words[lang];const ink=night?'#f0f8f1':'#18392b';const bg=night?'#12241c':'#f2f7f3';const panel=night?'#20372b':'#ffffff';
  const client=useMemo(()=>createVerdantClient({platform:'android-emulator',newId:()=>Crypto.randomUUID(), recoveryAdapter:protectedRecovery,
    onSessionEnd:()=>{signed.current=false;setCatalog(null);setSelected(null);setBasket([]);setCreditPage(null);setSelectedCredit(null);setReceived('');setView('home');setDescription('');setCategory('');setAmount('');setPayment('cash');setCustomer('');setPassword('');}}),[]);
  useEffect(()=>{const sub=AppState.addEventListener('change',state=>{
    if(state!=='active'){setHidden(true);return;}
    if(!signed.current){setHidden(false);return;}
    client.catalog().then(async c=>{if(viewRef.current==='credits'){setCreditPage(await client.credits(1));setSelectedCredit(null);}setCatalog(c);setHidden(false);}).catch(()=>{setNotice('Connection needed to continue.');});
  });return()=>sub.remove();},[client]);
  async function signIn(){setBusy(true);setNotice('');try{const c=await client.signIn(email,password);signed.current=true;setCatalog(c);setPassword('');}catch(err){setPassword('');setNotice(err.message);}finally{setBusy(false);}}
  async function refresh(){setBusy(true);try{const c=await client.catalog();setCatalog(c);setSelected(old=>c.items.find(x=>x.id===old?.id)||null);setHidden(false);}catch(err){setNotice(err.message);}finally{setBusy(false);}}
  async function loadCredits(page=1){setBusy(true);try{setCreditPage(await client.credits(page));setSelectedCredit(null);setHidden(false);}catch(err){setNotice(err.message);}finally{setBusy(false);}}
  const success=task=>task==='expense'?t.expenseDone:task==='collection'?t.collectionDone:t.confirmed;
  async function afterConfirmed(task){
    setNotice(success(task));
    try{setCatalog(await client.catalog());if(task==='collection')setCreditPage(await client.credits(creditPage?.page||1));}catch{}
    setSelected(null);setPayment('cash');
    if(task==='sale'){setBasket([]);setCustomer('');}
    if(task==='collection'){setSelectedCredit(null);setReceived('');}
    if(task==='expense'){setDescription('');setCategory('');setAmount('');}
  }
  async function action(task){
    setBusy(true);setNotice('');
    try{
      await (task==='expense'?client.recordExpense(description,category,amount,payment):task==='collection'?client.collectPayment(selectedCredit,received,payment):client.recordSaleItems(basket,payment,customer));
      await afterConfirmed(task);
    }catch(err){setNotice(client.hasPendingAction()?(client.recoveryState().status==='pending'?t.recoveryPending:t.recoveryUnavailable):err.message);}
    finally{setBusy(false);}
  }
  async function recover(mode){
    setBusy(true);setNotice('');
    try{
      const state=await (mode==='ack'?client.acknowledgeRecovery():mode==='retry'?client.retryRecovery():client.checkRecovery());
      if(state.status==='confirmed')await afterConfirmed(state.kind);
      if(state.status==='pending')setNotice(t.recoveryStillUnknown);
    }catch{setNotice(t.recoveryUnavailable);}
    finally{setBusy(false);}
  }
  const recovery=client.recoveryState();
  const recoveryTitle=recovery.kind==='expense'?t.expense:recovery.kind==='collection'?t.collect:t.sell;
  function signOut(){client.signOut();setNotice('');}
  function addToSale(){try{const next=[...basket.filter(line=>line.item.id!==selected.id),{item:selected,quantity}];saleTotal(next);setBasket(next);setSelected(null);setQuantity('1');setNotice('');}catch(err){setNotice(err.message);}}
  const text=(style={})=>[style,{color:ink,textAlign:lang==='ur'?'right':'left'}];
  const paymentChoice=<View><Text style={text()}>{t.payment}: {payment==='cash'?t.cash:payment==='digital'?t.digital:t.credit}</Text><View style={s.toolbar}><Button title={t.cash} onPress={()=>setPayment('cash')} disabled={busy||client.hasPendingAction()}/><Button title={t.digital} onPress={()=>setPayment('digital')} disabled={busy||client.hasPendingAction()}/>{view==='sale'&&<Button title={t.credit} onPress={()=>setPayment('credit')} disabled={busy||client.hasPendingAction()}/>}</View></View>;
  return <SafeAreaView style={[s.safe,{backgroundColor:bg}]}><ScrollView contentContainerStyle={s.content} keyboardShouldPersistTaps="handled">
    <Text accessibilityRole="header" style={text(s.title)}>{t.title}</Text><Text style={text(s.test)}>{t.test}</Text>
    <View style={s.toolbar}><Button title={t.language} onPress={()=>setLang(lang==='en'?'ur':'en')}/><Button title={night?t.day:t.night} onPress={()=>setNight(!night)}/>{catalog&&<Button title={t.signOut} onPress={signOut} disabled={busy}/>}</View>
    {!hidden&&!!notice&&<Text accessibilityLiveRegion="polite" style={text(s.notice)}>{notice}</Text>}
    {!hidden&&catalog&&recovery.status!=='clear'&&<View style={[s.panel,{backgroundColor:panel}]}>
      <Text accessibilityRole="header" style={text(s.heading)}>{t.recoveryTitle}</Text>
      {recovery.status==='confirmed'?<>
        <Text style={text()}>{success(recovery.kind)}</Text><Text style={text()}>{t.recoveryReceipt}: {recovery.receiptId}</Text>
        <Button title={t.recoveryAcknowledge} onPress={()=>recover('ack')} disabled={busy}/></>:<>
        <Text style={text()}>{recovery.status==='pending'?`${recoveryTitle}: ${t.recoveryPending}`:t.recoveryUnavailable}</Text>
        <Button title={t.recoveryCheck} onPress={()=>recover('check')} disabled={busy}/>
        {recovery.status==='pending'&&<Button title={t.recoveryRetry} onPress={()=>recover('retry')} disabled={busy}/>}</>}
    </View>}
    {hidden&&catalog?<View style={[s.panel,{backgroundColor:panel}]}><Text style={text()}>Connection needed to continue.</Text><Button title={t.refresh} onPress={refresh} disabled={busy}/></View>:
    !catalog?<View style={[s.panel,{backgroundColor:panel}]}><Text accessibilityRole="header" style={text(s.heading)}>{t.signIn}</Text>
      <Text style={text()}>{t.email}</Text><TextInput accessibilityLabel={t.email} autoCapitalize="none" keyboardType="email-address" value={email} onChangeText={setEmail} style={[s.input,{color:ink,borderColor:ink}]} />
      <Text style={text()}>{t.password}</Text><TextInput accessibilityLabel={t.password} secureTextEntry value={password} onChangeText={setPassword} style={[s.input,{color:ink,borderColor:ink}]} />
      <Button title={busy?t.waiting:t.signIn} onPress={signIn} disabled={busy}/></View>:
      view==='home'?<View><Text accessibilityRole="header" style={text(s.heading)}>{t.question}</Text>
        <View style={[s.panel,{backgroundColor:panel}]}><Button title={t.sell} onPress={()=>setView('sale')}/></View>
        <View style={[s.panel,{backgroundColor:panel}]}><Button title={t.stock} onPress={()=>setView('stock')}/></View>
        <View style={[s.panel,{backgroundColor:panel}]}><Button title={t.collect} onPress={()=>{setPayment('cash');setView('credits');loadCredits()}}/></View>
        <View style={[s.panel,{backgroundColor:panel}]}><Button title={t.expense} onPress={()=>{setPayment('cash');setView('expense')}}/></View></View>:
      <View style={[s.panel,{backgroundColor:panel}]}><Button title={t.back} onPress={()=>{setView('home');setSelected(null)}}/><Text accessibilityRole="header" style={text(s.heading)}>{view==='sale'?t.sell:view==='expense'?t.expense:view==='credits'?t.outstanding:t.stock}</Text><Button title={t.refresh} onPress={()=>view==='credits'?loadCredits(creditPage?.page||1):refresh()} disabled={busy}/>
        {view==='credits'?<><View>{creditPage?.items.length?creditPage.items.map(c=><View style={s.item} key={c.id}><Text style={text(s.itemTitle)}>{c.customer}</Text><Text style={text()}>{c.reference} · {t.due}: {t.currency} {c.balance}</Text><Button title={t.collect} accessibilityLabel={`${t.collect} — ${c.customer}`} onPress={()=>setSelectedCredit(c)} disabled={busy||client.hasPendingAction()}/></View>):<Text style={text()}>{!busy&&creditPage?t.noCredits:t.waiting}</Text>}</View><View style={s.toolbar}><Button title={t.previous} onPress={()=>loadCredits(creditPage.page-1)} disabled={busy||!creditPage||creditPage.page<=1}/><Button title={t.next} onPress={()=>loadCredits(creditPage.page+1)} disabled={busy||!creditPage?.has_more}/></View>{selectedCredit&&<View style={s.item}><Text style={text(s.heading)}>{selectedCredit.customer}</Text><Text style={text()}>{t.due}: {t.currency} {selectedCredit.balance}</Text><Text style={text()}>{t.collectAmount}</Text><TextInput accessibilityLabel={t.collectAmount} keyboardType="decimal-pad" value={received} onChangeText={setReceived} style={[s.input,{color:ink,borderColor:ink}]}/>{paymentChoice}<Button title={busy?t.waiting:t.collectNow} onPress={()=>action('collection')} disabled={busy||client.hasPendingAction()}/></View>}</>:view==='expense'?<View style={s.item}><Text style={text()}>{t.description}</Text><TextInput accessibilityLabel={t.description} value={description} onChangeText={setDescription} maxLength={240} style={[s.input,{color:ink,borderColor:ink}]}/><Text style={text()}>{t.category}</Text><TextInput accessibilityLabel={t.category} value={category} onChangeText={setCategory} maxLength={80} style={[s.input,{color:ink,borderColor:ink}]}/><Text style={text()}>{t.amount}</Text><TextInput accessibilityLabel={t.amount} keyboardType="decimal-pad" value={amount} onChangeText={setAmount} style={[s.input,{color:ink,borderColor:ink}]}/>{paymentChoice}<Button title={busy?t.waiting:t.saveExpense} onPress={()=>action('expense')} disabled={busy||client.hasPendingAction()}/></View>:<>{catalog.items.map(item=><View key={item.id} style={s.item}><Text style={text(s.itemTitle)}>{item.name}</Text><Text style={text()}>{t.stock}: {item.stock} · {t.price}: {t.currency} {item.price}</Text>{view==='sale'&&<Button title={t.sell} accessibilityLabel={`${t.sell} — ${item.name}`} onPress={()=>{setNotice('');setSelected(item);setQuantity(basket.find(line=>line.item.id===item.id)?.quantity||'1')}} disabled={busy||client.hasPendingSale()}/>}</View>)}
        {selected&&view==='sale'&&<View style={s.item}><Text style={text(s.heading)}>{selected.name}</Text><Text style={text()}>{t.quantity}</Text><TextInput accessibilityLabel={`${t.quantity}: ${selected.name}`} keyboardType="decimal-pad" value={quantity} onChangeText={setQuantity} style={[s.input,{color:ink,borderColor:ink}]}/><Button title={t.addToSale} onPress={addToSale} disabled={busy||client.hasPendingAction()}/>{!!notice&&<Text accessibilityLiveRegion="polite" style={text(s.notice)}>{notice}</Text>}</View>}
        {view==='sale'&&<View style={s.item}><Text style={text(s.heading)}>{t.itemsInSale}</Text>{basket.length?basket.map(line=><View key={line.item.id} style={s.item}><Text style={text()}>{line.item.name} · {line.quantity} × {line.item.price}</Text><Button title={t.remove} onPress={()=>setBasket(basket.filter(x=>x.item.id!==line.item.id))} disabled={busy||client.hasPendingAction()}/></View>):<Text style={text()}>{t.emptySale}</Text>}{basket.length>0&&<Text style={text(s.heading)}>{t.total}: {t.currency} {saleTotal(basket)}</Text>}{paymentChoice}{payment==='credit'&&<View><Text style={text()}>{t.customer}</Text><TextInput accessibilityLabel={t.customer} value={customer} onChangeText={setCustomer} maxLength={160} style={[s.input,{color:ink,borderColor:ink}]}/></View>}<Button title={busy?t.waiting:t.record} onPress={()=>action('sale')} disabled={busy||!basket.length||client.hasPendingAction()}/></View>}</>}</View>}
  </ScrollView></SafeAreaView>;
}
const s=StyleSheet.create({safe:{flex:1},content:{padding:18,paddingTop:40,gap:12},title:{fontSize:25,fontWeight:'700'},test:{fontSize:11,fontWeight:'700'},toolbar:{flexDirection:'row',flexWrap:'wrap',gap:7},panel:{padding:16,borderRadius:12,gap:10,marginVertical:5},heading:{fontSize:20,fontWeight:'700',marginVertical:8},input:{borderWidth:1,borderRadius:7,padding:10},item:{paddingVertical:14,gap:6,borderBottomWidth:1,borderColor:'#c7d7cb'},itemTitle:{fontSize:17,fontWeight:'700'},notice:{padding:10,fontWeight:'600'}});

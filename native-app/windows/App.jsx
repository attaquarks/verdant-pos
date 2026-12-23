import React, { useEffect, useMemo, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { createVerdantClient, saleTotal } from '../shared/verdant-client.js';
import { words } from '../shared/words.js';

async function nativeFixtureFetch(url, init) {
  const response = await invoke('fixture_request', { request: {
    url, method: init.method || 'GET', body: init.body || null,
    authorization: init.headers?.Authorization || null,
    expectedScope: init.headers?.['X-Verdant-Fixture-Scope'] || null,
  }});
  return new Response(response.body, { status: response.status, headers: {'Content-Type':'application/json'} });
}

const protectedFixtureStorage = {
  read: scope => invoke('recovery_read', {scope}),
  compareAndSwap: (scope, expected, replacement) => invoke('recovery_replace', {scope, expected, replacement}),
};

export default function App() {
  const [lang,setLang]=useState('en'), [night,setNight]=useState(false), [email,setEmail]=useState(''), [password,setPassword]=useState('');
  const [catalog,setCatalog]=useState(null), [selected,setSelected]=useState(null), [quantity,setQuantity]=useState('1'), [basket,setBasket]=useState([]);
  const [view,setView]=useState('home'), [busy,setBusy]=useState(false), [notice,setNotice]=useState('');
  const [description,setDescription]=useState(''),[category,setCategory]=useState(''),[amount,setAmount]=useState(''),[payment,setPayment]=useState('cash'),[customer,setCustomer]=useState('');
  const [creditPage,setCreditPage]=useState(null),[selectedCredit,setSelectedCredit]=useState(null),[received,setReceived]=useState('');
  const t=words[lang];
  const native=!!window.__TAURI_INTERNALS__;
  useEffect(()=>{document.documentElement.lang=lang==='ur'?'ur':'en';},[lang]);
  const client=useMemo(()=>createVerdantClient({platform:'desktop-fixture',newId:()=>crypto.randomUUID(),
    fetcher:native ? nativeFixtureFetch : window.fetch.bind(window),
    recoveryAdapter:native ? protectedFixtureStorage : null,
    onSessionEnd:()=>{setCatalog(null);setSelected(null);setBasket([]);setCreditPage(null);setSelectedCredit(null);setReceived('');setView('home');setDescription('');setCategory('');setAmount('');setPayment('cash');setCustomer('');setPassword('');}}),[]);
  async function signIn(e){e.preventDefault();setBusy(true);setNotice('');try{setCatalog(await client.signIn(email,password));setPassword('');}catch(err){setPassword('');setNotice(err.message);}finally{setBusy(false);}}
  async function refresh(){setBusy(true);try{const c=await client.catalog();setCatalog(c);setSelected(old=>c.items.find(x=>x.id===old?.id)||null);}catch(err){setNotice(err.message);}finally{setBusy(false);}}
  async function loadCredits(page=1){setBusy(true);try{setCreditPage(await client.credits(page));setSelectedCredit(null);}catch(err){setNotice(err.message);}finally{setBusy(false);}}
  const success=task=>task==='expense'?t.expenseDone:task==='collection'?t.collectionDone:t.confirmed;
  async function afterConfirmed(task){
    setNotice(success(task));
    try{setCatalog(await client.catalog());if(task==='collection')setCreditPage(await client.credits(creditPage?.page||1));}catch{}
    setSelected(null);setPayment('cash');
    if(task==='sale'){setBasket([]);setCustomer('');}
    if(task==='collection'){setSelectedCredit(null);setReceived('');}
    if(task==='expense'){setDescription('');setCategory('');setAmount('');}
  }
  async function action(kind,retry=false){
    setBusy(true);setNotice('');const task=retry?client.pendingKind():kind;
    try{
      await (retry?client.retryAction():task==='expense'?client.recordExpense(description,category,amount,payment):task==='collection'?client.collectPayment(selectedCredit,received,payment):client.recordSaleItems(basket,payment,customer));
      await afterConfirmed(task);
    }catch(err){setNotice(!native&&client.hasPendingAction()?(client.pendingKind()==='expense'?t.expenseRetryNotice:client.pendingKind()==='collection'?t.collectionRetryNotice:t.retryNotice):err.message);}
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
  const paymentChoice=<label>{t.payment}<select value={payment} onChange={e=>setPayment(e.target.value)} disabled={busy||client.hasPendingAction()}><option value="cash">{t.cash}</option><option value="digital">{t.digital}</option>{view==='sale'&&<option value="credit">{t.credit}</option>}</select></label>;
  function addToSale(){try{const next=[...basket.filter(line=>line.item.id!==selected.id),{item:selected,quantity}];saleTotal(next);setBasket(next);setSelected(null);setQuantity('1');setNotice('');}catch(err){setNotice(err.message);}}
  function signOut(){if(!native&&client.hasPendingSale()){setNotice(t.signOutPending);return;}client.signOut();setNotice('');}
  return <main className={night?'app dark':'app'} dir={lang==='ur'?'rtl':'ltr'}>
    <header><div><strong>{t.title}</strong><small>{t.test}</small></div><nav><button onClick={()=>setLang(lang==='en'?'ur':'en')}>{t.language}</button><button onClick={()=>setNight(!night)}>{night?t.day:t.night}</button>{catalog&&<button onClick={signOut} disabled={busy}>{t.signOut}</button>}</nav></header>
    {notice&&<p role="status" className="notice">{notice}</p>}
    {catalog&&native&&recovery.status!=='clear'&&<section className="panel" aria-labelledby="recovery-title">
      <h2 id="recovery-title">{t.recoveryTitle}</h2>
      {recovery.status==='confirmed'?<><p>{success(recovery.kind)} {t.recoveryReceipt}: <bdi>{recovery.receiptId}</bdi></p><button onClick={()=>recover('ack')} disabled={busy}>{t.recoveryAcknowledge}</button></>:<>
        <p>{recovery.status==='pending'?`${recoveryTitle}: ${t.recoveryPending}`:t.recoveryUnavailable}</p>
        <button onClick={()=>recover('check')} disabled={busy}>{t.recoveryCheck}</button>{recovery.status==='pending'&&<button onClick={()=>recover('retry')} disabled={busy}>{t.recoveryRetry}</button>}</>}
    </section>}
    {!catalog?<section className="panel login"><h1>{t.signIn}</h1><form onSubmit={signIn}><label>{t.email}<input value={email} onChange={e=>setEmail(e.target.value)} autoComplete="off" type="email" required /></label><label>{t.password}<input value={password} onChange={e=>setPassword(e.target.value)} autoComplete="off" type="password" required /></label><button className="primary" disabled={busy}>{busy?t.waiting:t.signIn}</button></form></section>:
    <>{view==='home'?<section><h1>{t.question}</h1><div className="tasks"><button onClick={()=>setView('sale')}><strong>{t.sell}</strong></button><button onClick={()=>setView('stock')}><strong>{t.stock}</strong></button><button onClick={()=>{setPayment('cash');setView('credits');loadCredits()}}><strong>{t.collect}</strong></button><button onClick={()=>{setPayment('cash');setView('expense')}}><strong>{t.expense}</strong></button></div></section>:
      <section className="panel"><button onClick={()=>{setView('home');setSelected(null)}}>{t.back}</button><h1>{view==='sale'?t.sell:view==='expense'?t.expense:view==='credits'?t.outstanding:t.stock}</h1><button onClick={()=>view==='credits'?loadCredits(creditPage?.page||1):refresh()} disabled={busy}>{t.refresh}</button>
      {!native&&client.hasPendingAction()&&<div className="notice"><p>{client.pendingKind()==='expense'?t.expenseRetryNotice:client.pendingKind()==='collection'?t.collectionRetryNotice:t.retryNotice}</p><button onClick={()=>action('',true)} disabled={busy}>{client.pendingKind()==='expense'?t.expenseRetry:client.pendingKind()==='collection'?t.collectionRetry:t.retry}</button></div>}
      {view==='credits'?<><div className="products">{creditPage?.items.length?creditPage.items.map(c=><div className="product" key={c.id}><div><strong>{c.customer}</strong><span>{c.reference} · {t.due}: {t.currency} {c.balance}</span></div><button aria-label={`${t.collect} — ${c.customer}`} onClick={()=>setSelectedCredit(c)} disabled={busy||client.hasPendingAction()}>{t.collect}</button></div>):<p>{!busy&&creditPage?t.noCredits:t.waiting}</p>}</div><nav><button onClick={()=>loadCredits(creditPage.page-1)} disabled={busy||!creditPage||creditPage.page<=1}>{t.previous}</button><button onClick={()=>loadCredits(creditPage.page+1)} disabled={busy||!creditPage?.has_more}>{t.next}</button></nav>{selectedCredit&&<div className="sale"><h2>{selectedCredit.customer}</h2><strong>{t.due}: {t.currency} {selectedCredit.balance}</strong><label>{t.collectAmount}<input value={received} onChange={e=>setReceived(e.target.value)} inputMode="decimal"/></label>{paymentChoice}<button className="primary" onClick={()=>action('collection')} disabled={busy||client.hasPendingAction()}>{busy?t.waiting:t.collectNow}</button></div>}</>:view==='expense'?<div className="sale"><label>{t.description}<input value={description} onChange={e=>setDescription(e.target.value)} maxLength={240}/></label><label>{t.category}<input value={category} onChange={e=>setCategory(e.target.value)} maxLength={80}/></label><label>{t.amount}<input value={amount} onChange={e=>setAmount(e.target.value)} inputMode="decimal"/></label>{paymentChoice}<button className="primary" onClick={()=>action('expense')} disabled={busy||client.hasPendingAction()}>{busy?t.waiting:t.saveExpense}</button></div>:<><div className="products">{catalog.items.map(item=><div key={item.id} className="product"><div><strong>{item.name}</strong><span>{t.stock}: {item.stock} · {t.price}: {t.currency} {item.price}</span></div>{view==='sale'&&<button aria-label={`${t.sell} — ${item.name}`} onClick={()=>{setSelected(item);setQuantity(basket.find(line=>line.item.id===item.id)?.quantity||'1')}} disabled={busy||client.hasPendingSale()}>{t.sell}</button>}</div>)}</div>
      {selected&&view==='sale'&&<div className="sale"><h2>{selected.name}</h2><label>{t.quantity}<input type="text" inputMode="decimal" value={quantity} onChange={e=>setQuantity(e.target.value)}/></label><button onClick={addToSale} disabled={busy||client.hasPendingAction()}>{t.addToSale}</button></div>}
      {view==='sale'&&<div className="sale"><h2>{t.itemsInSale}</h2>{basket.length?basket.map(line=><div className="product" key={line.item.id}><span>{line.item.name} · {line.quantity} × {line.item.price}</span><button onClick={()=>setBasket(basket.filter(x=>x.item.id!==line.item.id))} disabled={busy||client.hasPendingAction()}>{t.remove}</button></div>):<p>{t.emptySale}</p>}{basket.length>0&&<strong>{t.total}: {t.currency} {saleTotal(basket)}</strong>}{paymentChoice}{payment==='credit'&&<label>{t.customer}<input value={customer} onChange={e=>setCustomer(e.target.value)} maxLength={160}/></label>}<button className="primary" onClick={()=>action('sale')} disabled={busy||!basket.length||client.hasPendingAction()}>{busy?t.waiting:t.record}</button></div>}</>}</section>}</>}
  </main>;
}

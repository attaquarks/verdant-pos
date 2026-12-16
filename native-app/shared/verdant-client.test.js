import test from 'node:test';
import assert from 'node:assert/strict';
import { createVerdantClient, saleTotal } from './verdant-client.js';
import Decimal from 'decimal.js';
const id='123e4567-e89b-42d3-a456-426614174000';
const item={id,name:'Fixture Rice',stock:'10.000',price:'50.00',version:null};
const state={user:id,shop:id,today:'2026-12-15',items:[item]};
const options={platform:'desktop-fixture',newId:()=>id};
const ok=x=>new Response(JSON.stringify(x),{status:200,headers:{'Content-Type':'application/json'}});
const signed={access_token:'header.payload.signature'};
const email='owner@verdant-fixture.test';
function fake(overrides={}) {
 const calls=[];
 const fetcher=async (url,init)=>{ calls.push({url,init});
   if(url.includes('/token?')) return ok(signed);
   if(url.endsWith('/catalog')) return overrides.catalog ? overrides.catalog() : ok(state);
   if(url.endsWith('/sales')) return overrides.sale ? overrides.sale(init) : ok({ok:true,data:{id}});
   if(url.endsWith('/expenses')) return overrides.expense ? overrides.expense(init) : ok({ok:true,data:{id}});
   if(url.includes('/credits')) return overrides.credits ? overrides.credits(url,init) : ok({ok:true,data:{id}});
   if(url.includes('/transactions/')) return overrides.status ? overrides.status() : ok({status:'unknown'});
   throw new Error('unexpected URL'); };
 return {client:createVerdantClient({...options,fetcher}),calls};
}
test('rejects real accounts before network and rejects unknown platforms',async()=>{
 let called=0; const client=createVerdantClient({...options,fetcher:async()=>{called++}});
 await assert.rejects(client.signIn('shop@example.com','secret'),{code:'FIXTURE_ONLY'});
 assert.equal(called,0);
 assert.throws(()=>createVerdantClient({...options,platform:'production'}));
});
test('signs in and retrieves the server-derived shop without persisting credentials',async()=>{
 const {client,calls}=fake(); assert.deepEqual(await client.signIn(email,'fixture'),state);
 assert.equal(calls.length,2);assert.equal(calls[1].init.headers.Authorization,'Bearer header.payload.signature');
 assert.equal(calls[1].init.credentials,'omit');assert.equal(calls[1].init.redirect,'error');
 assert.equal(calls[0].url,'http://127.0.0.1:54321/auth/v1/token?grant_type=password');
});
test('an ambiguous sale retries precisely the same request and blocks a new one',async()=>{
 let attempts=0;const bodies=[];const {client}=fake({sale:async init=>{bodies.push(init.body);if(!attempts++)throw new Error('network dropped');return ok({ok:true,data:{id}})}});
 await client.signIn(email,'fixture');await assert.rejects(client.recordSale(item,'2'));
 assert.equal(client.hasPendingSale(),true);await assert.rejects(client.recordSale(item,'1'),{code:'SALE_PENDING'});
 assert.equal((await client.retrySale()).data.id,id);assert.deepEqual(bodies,[bodies[0],bodies[0]]);
 assert.equal(JSON.parse(bodies[0]).request_id,id);assert.equal(client.hasPendingSale(),false);
});
test('simultaneous new transactions cannot race past a sale awaiting stock recheck',async()=>{
 let release;let count=0;const gate=new Promise(r=>{release=r});
 const {client,calls}=fake({catalog:async()=>{if(count++===0)return ok(state);await gate;return ok(state)}});
 await client.signIn(email,'fixture');
 const first=client.recordSale(item,'1');
 await assert.rejects(client.recordSale(item,'1'),{code:'SALE_PENDING'});
 await assert.rejects(client.recordExpense('Fixture rent','Rent','2.00'),{code:'SALE_PENDING'});
 release();await first;
 assert.equal(calls.filter(x=>x.url.endsWith('/sales')).length,1);
 assert.equal(calls.filter(x=>x.url.endsWith('/expenses')).length,0);
});
test('concurrent retries cannot send the same pending sale twice',async()=>{
 let resolve;let count=0;const {client}=fake({sale:()=>{count++;return new Promise(r=>{resolve=r})}});
 await client.signIn(email,'fixture');const first=client.recordSale(item,'1');
 await assert.rejects(client.retrySale(),{code:'SALE_IN_PROGRESS'});
 while(!resolve)await new Promise(r=>setImmediate(r));assert.equal(count,1);
 resolve(ok({ok:true,data:{id}}));await first;
});
test('access denial signs out and clears pending sale',async()=>{
 let denied=false,ended=0;const {client}=fake({sale:()=>Promise.reject(new Error('offline')),catalog:()=>denied?new Response('',{status:403}):ok(state)});
 await client.signIn(email,'fixture');await assert.rejects(client.recordSale(item,'1'));denied=true;
 await assert.rejects(client.catalog(),{code:'ACCESS_ENDED'});assert.equal(client.hasPendingSale(),false);
 await assert.rejects(client.catalog(),{code:'SIGNED_OUT'});assert.equal(ended,0);
});
test('late responses cannot restore a signed-out session',async()=>{
 let resolve;const {client}=fake({catalog:()=>new Promise(r=>{resolve=r})});
 const login=client.signIn(email,'fixture');while(!resolve)await new Promise(r=>setImmediate(r));
 client.signOut();resolve(ok(state));await assert.rejects(login,{code:'SESSION_CHANGED'});
 await assert.rejects(client.catalog(),{code:'SIGNED_OUT'});
});
test('calculates multi-product totals exactly like the existing ledger',()=>{
 const other={...item,id:'123e4567-e89b-42d3-a456-426614174001',price:'1.01'};
 assert.equal(saleTotal([{item:{...item,price:'0.05'},quantity:'0.100'},{item:other,quantity:'1.000'}]),'1.02');
 assert.equal(saleTotal([{item:{...item,price:'999999999999.99'},quantity:'1'}]),'999999999999.99');
 assert.equal(saleTotal([{item:{...item,price:'0.01',stock:'999999999.999'},quantity:'999999999.999'}]),'10000000.00');
 assert.throws(()=>saleTotal([{item,quantity:'10.001'}]),{code:'INSUFFICIENT_STOCK'});
 assert.throws(()=>saleTotal([{item:{...item,price:'999999999999.99'},quantity:'1.001'}]),{code:'INVALID_SALE'});
 assert.throws(()=>saleTotal([{item,quantity:'1'},{item,quantity:'1'}]),{code:'INVALID_SALE'});
 const D=Decimal.clone({precision:40,rounding:Decimal.ROUND_HALF_UP});let seed=17;
 const rnd=n=>{seed=(seed*48271)%2147483647;return seed%n};
 for(let n=0;n<500;n++){
  const q=(rnd(999999)+1).toString(), p=rnd(999999).toString();
  const quantity=`${q.slice(0,-3)||'0'}.${q.slice(-3).padStart(3,'0')}`;
  const price=`${p.slice(0,-2)||'0'}.${p.slice(-2).padStart(2,'0')}`;
  const expected=new D(quantity).mul(price).toDecimalPlaces(2).toFixed(2);
  assert.equal(saleTotal([{item:{...item,price,stock:'999999999.999'},quantity}]),expected);
 }
});
test('records multiple products in one transaction',async()=>{
 const other={...item,id:'123e4567-e89b-42d3-a456-426614174001'};
 const {client,calls}=fake({catalog:()=>ok({...state,items:[item,other]})});await client.signIn(email,'fixture');
 await client.recordSaleItems([{item,quantity:'2'},{item:other,quantity:'1'}],'digital');
 const body=JSON.parse(calls.find(x=>x.url.endsWith('/sales')).init.body);
 assert.equal(body.items.length,2);assert.equal(body.payment_method,'digital');
 assert.equal(body.items[0].product_id,item.id);assert.equal(body.items[1].product_id,other.id);
});
test('credit sales require a customer and never send one for cash',async()=>{
 const {client,calls}=fake();await client.signIn(email,'fixture');
 await assert.rejects(client.recordSale(item,'1','credit','  '),{code:'CUSTOMER_REQUIRED'});
 assert.equal(calls.filter(x=>x.url.endsWith('/sales')).length,0);
 await client.recordSale(item,'1','credit',' Fixture Customer ');
 let body=JSON.parse(calls.filter(x=>x.url.endsWith('/sales'))[0].init.body);
 assert.equal(body.payment_method,'credit');assert.equal(body.customer_name,'Fixture Customer');
 await client.recordSale(item,'1','cash','ignored customer');
 body=JSON.parse(calls.filter(x=>x.url.endsWith('/sales'))[1].init.body);assert.equal(body.customer_name,null);
});
test('refuses changed prices or reduced stock before sending any sale',async()=>{
 for(const changed of [{...item,price:'55.00'},{...item,stock:'0.500'}]){
  let count=0;const {client,calls}=fake({catalog:()=>ok({...state,items:[count++?changed:item]})});
  await client.signIn(email,'fixture');await assert.rejects(client.recordSale(item,'1'));
  assert.equal(calls.filter(x=>x.url.endsWith('/sales')).length,0);assert.equal(client.hasPendingAction(),false);
 }
});
test('validates quantities and prevents accidental local sales without an ID',async()=>{
 const {client}=fake();await client.signIn(email,'fixture');
 for(const value of ['0','-1','1e2','1.0001','NaN'])await assert.rejects(client.recordSale(item,value),{code:'INVALID_SALE'});
 assert.equal(client.hasPendingSale(),false);
});
test('udhaar collection rejects overpayment and retries the unchanged transaction',async()=>{
 const credit={id,reference:'S-FIXTURE',customer:'Fixture Customer',balance:'7.00',occurred_at:'2026-12-15T00:00:00Z'};
 let attempts=0;const bodies=[];const {client}=fake({credits:(url,init)=>{
  if(init.method!=='POST')return ok({page:1,has_more:false,items:[credit]});
  bodies.push(init.body);if(!attempts++)throw Error('connection lost');return ok({ok:true,data:{id}});
 }});
 await client.signIn(email,'fixture');assert.deepEqual((await client.credits()).items,[credit]);
 await assert.rejects(client.collectPayment(credit,'7.01'),{code:'INVALID_COLLECTION'});
 await assert.rejects(client.collectPayment(credit,'2.50','digital'));
 assert.equal(client.pendingKind(),'collection');await client.retryAction();assert.equal(bodies[0],bodies[1]);
 assert.equal(JSON.parse(bodies[0]).amount,'2.50');assert.equal(client.hasPendingAction(),false);
});
test('checks transaction status without treating an unknown request as failed',async()=>{
 const {client,calls}=fake();await client.signIn(email,'fixture');
 assert.deepEqual(await client.transactionStatus(id),{status:'unknown'});
 await assert.rejects(client.transactionStatus('invalid'),{code:'INVALID_REQUEST_ID'});
 assert.equal(calls.filter(x=>x.url.includes('/transactions/')).length,1);
 const confirmed=fake({status:()=>ok({status:'confirmed',operation:'post_sale',data:{id}})}).client;
 await confirmed.signIn(email,'fixture');assert.equal((await confirmed.transactionStatus(id)).status,'confirmed');
 const malformed=fake({status:()=>ok({status:'failed'})}).client;
 await malformed.signIn(email,'fixture');await assert.rejects(malformed.transactionStatus(id),{code:'INVALID_RESPONSE'});
});
test('records an expense using the shop date and retries the unchanged request',async()=>{
 let count=0;const attempts=[];const {client}=fake({expense:async init=>{attempts.push(init.body);if(!count++)throw Error('lost');return ok({ok:true,data:{id}})}});
 await client.signIn(email,'fixture');await assert.rejects(client.recordExpense('Shop rent','Rent','100.50'));
 await assert.rejects(client.recordSale(item,'1'),{code:'SALE_PENDING'});
 await client.retryAction();assert.equal(attempts.length,2);assert.equal(attempts[0],attempts[1]);
 const request=JSON.parse(attempts[0]);assert.equal(request.occurred_on,'2026-12-15');assert.equal(request.amount,'100.50');
 assert.equal(client.hasPendingAction(),false);
});
test('rejects invalid expense amounts and requires a shop date',async()=>{
 const {client}=fake();await client.signIn(email,'fixture');
 for(const value of ['0','-1','1.001','1e2'])await assert.rejects(client.recordExpense('Shop rent','Rent',value),{code:'INVALID_EXPENSE'});
 assert.equal(client.hasPendingAction(),false);
 const noDate=fake({catalog:()=>ok({user:id,shop:id,items:[item]})}).client;await noDate.signIn(email,'fixture');
 await assert.rejects(noDate.recordExpense('Shop rent','Rent','20'),{code:'DATE_UNAVAILABLE'});
});

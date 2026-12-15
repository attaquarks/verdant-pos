import test from 'node:test';
import assert from 'node:assert/strict';
import { createVerdantClient } from './verdant-client.js';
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
test('concurrent retries cannot send the same pending sale twice',async()=>{
 let resolve;let count=0;const {client}=fake({sale:()=>{count++;return new Promise(r=>{resolve=r})}});
 await client.signIn(email,'fixture');const first=client.recordSale(item,'1');
 await assert.rejects(client.retrySale(),{code:'SALE_IN_PROGRESS'});assert.equal(count,1);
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
test('validates quantities and prevents accidental local sales without an ID',async()=>{
 const {client}=fake();await client.signIn(email,'fixture');
 for(const value of ['0','-1','1e2','1.0001','NaN'])await assert.rejects(client.recordSale(item,value),{code:'INVALID_SALE'});
 assert.equal(client.hasPendingSale(),false);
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

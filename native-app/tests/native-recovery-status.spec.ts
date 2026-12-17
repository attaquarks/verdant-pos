import { expect, test } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import { createVerdantClient } from '../../native-app/shared/verdant-client.js';
import { createRecoveryJournal, type RecoveryMarker, type RecoveryStorage } from '../../native-app/shared/recovery-journal.js';
import { APP_ORIGIN, FIXTURE_CONTROL_HEADER, FIXTURE_CONTROL_VALUE, FIXTURE_ORIGIN, FIXTURE_CREDENTIALS, FIXTURE_PUBLISHABLE_KEY } from '../../tests/e2e/fixture-config';

test('transaction status only confirms the original user and treats missing as unknown',async({request})=>{
 const headers={ [FIXTURE_CONTROL_HEADER]:FIXTURE_CONTROL_VALUE };
 const before=await (await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`,{headers})).json();
 const opts={auth:{persistSession:false,autoRefreshToken:false}};
 const owner=createClient(FIXTURE_ORIGIN,FIXTURE_PUBLISHABLE_KEY,opts),staff=createClient(FIXTURE_ORIGIN,FIXTURE_PUBLISHABLE_KEY,opts),other=createClient(FIXTURE_ORIGIN,FIXTURE_PUBLISHABLE_KEY,opts);
 const [o,s,x]=await Promise.all([owner.auth.signInWithPassword(FIXTURE_CREDENTIALS.owner),staff.auth.signInWithPassword(FIXTURE_CREDENTIALS.staff),other.auth.signInWithPassword(FIXTURE_CREDENTIALS.other)]);
 expect([o.error,s.error,x.error]).toEqual([null,null,null]);
 const ownerAuth={Authorization:`Bearer ${o.data.session!.access_token}`};
 const staffAuth={Authorization:`Bearer ${s.data.session!.access_token}`};
 const otherAuth={Authorization:`Bearer ${x.data.session!.access_token}`};
 const id=randomUUID(),path=`${APP_ORIGIN}/api/native/v1/transactions/${id}`;
 const saved=new Map<string,RecoveryMarker>();
 const adapter:RecoveryStorage={
   async read(scope){return saved.get(scope)??null;},
   async reserve(scope,marker){if(saved.has(scope))return false;saved.set(scope,marker);return true;},
   async release(scope,marker){const current=saved.get(scope);return current?.requestId===marker.requestId && current.operation===marker.operation && saved.delete(scope);},
 };
 const first=createVerdantClient({platform:'desktop-fixture',newId:randomUUID});
 const firstIdentity=await first.signIn(FIXTURE_CREDENTIALS.owner.email,FIXTURE_CREDENTIALS.owner.password);
 const opened=createRecoveryJournal({identity:firstIdentity,adapter,lookup:first.transactionStatus});
 expect(await opened.reserve(id,'post_sale')).toBe('reserved');
 expect(await opened.reconcile()).toEqual({status:'unknown',operation:'post_sale'});
 expect(await opened.reserve(randomUUID(),'record_expense')).toBe('blocked');
 const beforeStatus=await request.get(path,{headers:ownerAuth});await expect(beforeStatus).toBeOK();expect(await beforeStatus.json()).toEqual({status:'unknown'});
 const sale=await request.post(`${APP_ORIGIN}/api/native/v1/sales`,{headers:{...ownerAuth,'Content-Type':'application/json'},data:{request_id:id,items:[{product_id:before.fixture.products.rice,quantity:'1',unit_price:'5.00',discount:'0'}],payment_method:'cash',customer_name:null,customer_contact:null,note:null}});
 await expect(sale).toBeOK();const posted=await sale.json();
 first.signOut(); // The original client never receives the posted receipt.
 const status=await request.get(path,{headers:ownerAuth});await expect(status).toBeOK();
 expect(status.headers()['cache-control']).toBe('private, no-store');expect(status.headers()['vary'].toLowerCase()).toContain('authorization');
 expect(await status.json()).toMatchObject({status:'confirmed',operation:'post_sale',data:{id:posted.data.id}});
 const native=createVerdantClient({platform:'desktop-fixture',newId:randomUUID});
 const identity=await native.signIn(FIXTURE_CREDENTIALS.owner.email,FIXTURE_CREDENTIALS.owner.password);
 const reopened=createRecoveryJournal({identity,adapter,lookup:native.transactionStatus});
 expect(await reopened.reconcile()).toEqual({status:'confirmed',operation:'post_sale',receiptId:posted.data.id});
 expect(await reopened.reconcile()).toEqual({status:'clear'});
 expect(await native.transactionStatus(id)).toMatchObject({status:'confirmed',data:{id:posted.data.id}});
 expect(await native.transactionStatus(randomUUID())).toEqual({status:'unknown'});
 native.signOut();
 for(const credential of [staffAuth,otherAuth]){const hidden=await request.get(path,{headers:credential});await expect(hidden).toBeOK();expect(await hidden.json()).toEqual({status:'unknown'});}
 expect((await request.get(path)).status()).toBe(401);
 expect((await request.get(path,{headers:{...ownerAuth,Cookie:'fixture=mixed'}})).status()).toBe(400);
 expect((await request.get(`${APP_ORIGIN}/api/native/v1/transactions/not-a-uuid`,{headers:ownerAuth})).status()).toBe(400);
});

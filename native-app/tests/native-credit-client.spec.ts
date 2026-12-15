import { expect, test } from '@playwright/test';
import { createClient } from '@supabase/supabase-js';
import { randomUUID } from 'node:crypto';
import { createVerdantClient } from '../../native-app/shared/verdant-client.js';
import { APP_ORIGIN, FIXTURE_CONTROL_HEADER, FIXTURE_CONTROL_VALUE, FIXTURE_ORIGIN, FIXTURE_CREDENTIALS, FIXTURE_PUBLISHABLE_KEY } from '../../tests/e2e/fixture-config';

test('udhaar collection is shop-scoped, bounded and idempotent',async({request})=>{
 const headers={ [FIXTURE_CONTROL_HEADER]:FIXTURE_CONTROL_VALUE };
 const before=await(await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`,{headers})).json();
 let dropped=false;const bodies:string[]=[];
 const interrupted:typeof fetch=async(url,init)=>{
  if(String(url).endsWith('/credits') && init?.method==='POST'){
   bodies.push(String(init.body));const res=await fetch(url,init);
   if(!dropped){dropped=true;throw Error('synthetic lost collection response');}return res;
  }return fetch(url,init);
 };
 const collectionRequestId=randomUUID();
 const native=createVerdantClient({platform:'desktop-fixture',fetcher:interrupted,newId:()=>collectionRequestId});
 await native.signIn(FIXTURE_CREDENTIALS.owner.email,FIXTURE_CREDENTIALS.owner.password);
 const page=await native.credits();const credit=page.items.find(x=>x.id===before.fixture.sales.credit);
 if(!credit)throw Error('Fixture credit was not found');expect(credit.balance).toBe('7.00');
 await expect(native.collectPayment(credit,'7.01')).rejects.toMatchObject({code:'INVALID_COLLECTION'});
 await expect(native.collectPayment(credit,'2.50','digital')).rejects.toThrow('synthetic lost collection response');
 const result=await native.retryAction();expect(result.ok).toBe(true);expect(bodies[0]).toBe(bodies[1]);
 expect(await native.transactionStatus(collectionRequestId)).toMatchObject({status:'confirmed',operation:'collect_payment',data:{id:result.data.id}});
 const after=await(await request.get(`${FIXTURE_ORIGIN}/__fixture/state`,{headers})).json();
 expect(after.counts.sales).toBe(before.counts.sales);expect(after.counts.payments).toBe(before.counts.payments+1);
 expect(after.counts.cashbook).toBe(before.counts.cashbook+1);
 const row=(await native.credits()).items.find(x=>x.id===credit.id);expect(row?.balance).toBe('4.50');
 const opts={auth:{persistSession:false,autoRefreshToken:false}};
 const other=createClient(FIXTURE_ORIGIN,FIXTURE_PUBLISHABLE_KEY,opts);
 const login=await other.auth.signInWithPassword(FIXTURE_CREDENTIALS.other);expect(login.error).toBeNull();
 const auth={Authorization:`Bearer ${login.data.session!.access_token}`};
 const otherCredits=await request.get(`${APP_ORIGIN}/api/native/v1/credits?page=1`,{headers:auth});await expect(otherCredits).toBeOK();
 expect(otherCredits.headers()['cache-control']).toBe('private, no-store');expect(otherCredits.headers().vary.toLowerCase()).toContain('authorization');
 expect((await otherCredits.json()).items.some((x:{id:string})=>x.id===credit.id)).toBe(false);
 const forbidden=await request.post(`${APP_ORIGIN}/api/native/v1/credits`,{headers:{...auth,'Content-Type':'application/json'},data:{request_id:randomUUID(),sale_id:credit.id,amount:'1.00',method:'cash',note:null}});
 expect(forbidden.status()).toBeGreaterThanOrEqual(400);
 const invalid=await request.get(`${APP_ORIGIN}/api/native/v1/credits?page=0`,{headers:auth});expect(invalid.status()).toBe(400);
 const anonymous=await request.get(`${APP_ORIGIN}/api/native/v1/credits?page=1`);expect(anonymous.status()).toBe(401);expect(anonymous.headers()['cache-control']).toBe('private, no-store');
 native.signOut();
});

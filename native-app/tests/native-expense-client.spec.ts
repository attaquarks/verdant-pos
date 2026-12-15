import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { createVerdantClient } from '../../native-app/shared/verdant-client.js';
import { APP_ORIGIN, FIXTURE_CONTROL_HEADER, FIXTURE_CONTROL_VALUE, FIXTURE_ORIGIN, FIXTURE_CREDENTIALS, FIXTURE_PUBLISHABLE_KEY } from '../../tests/e2e/fixture-config';

test('native expense uses the existing isolated ledger exactly once and stays in its shop', async ({request})=>{
  const headers={ [FIXTURE_CONTROL_HEADER]:FIXTURE_CONTROL_VALUE };
  const beforeResponse=await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`,{headers});
  await expect(beforeResponse).toBeOK();const before=await beforeResponse.json();
  let dropped=false;const bodies:string[]=[];
  const interrupted:typeof fetch=async(url,init)=>{
    if(String(url).endsWith('/expenses')){bodies.push(String(init?.body));const res=await fetch(url,init);if(!dropped){dropped=true;throw Error('synthetic lost expense response');}return res;}
    return fetch(url,init);
  };
  const native=createVerdantClient({platform:'desktop-fixture',fetcher:interrupted,newId:randomUUID});
  const catalog=await native.signIn(FIXTURE_CREDENTIALS.owner.email,FIXTURE_CREDENTIALS.owner.password);
  expect(catalog.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  await expect(native.recordExpense('Fixture shop rent','Rent','125.50')).rejects.toThrow('synthetic lost expense response');
  const result=await native.retryAction();expect(result.ok).toBe(true);expect(bodies[0]).toBe(bodies[1]);
  const after=await(await request.get(`${FIXTURE_ORIGIN}/__fixture/state`,{headers})).json();
  expect(after.counts.cashbook).toBe(before.counts.cashbook+1);
  expect(after.counts.requests).toBe(before.counts.requests+1);
  const options={auth:{persistSession:false,autoRefreshToken:false}};
  const owner=createClient(FIXTURE_ORIGIN,FIXTURE_PUBLISHABLE_KEY,options);
  const other=createClient(FIXTURE_ORIGIN,FIXTURE_PUBLISHABLE_KEY,options);
  const [o,x]=await Promise.all([owner.auth.signInWithPassword(FIXTURE_CREDENTIALS.owner),other.auth.signInWithPassword(FIXTURE_CREDENTIALS.other)]);
  expect(o.error).toBeNull();expect(x.error).toBeNull();
  const [ownExpense,otherExpense]=await Promise.all([owner.from('expenses').select('id,shop_id,amount').eq('id',result.data.id),other.from('expenses').select('id').eq('id',result.data.id)]);
  expect(ownExpense.error).toBeNull();expect(ownExpense.data).toHaveLength(1);
  expect(ownExpense.data?.[0].shop_id).toBe(before.fixture.shopId);expect(Number(ownExpense.data?.[0].amount)).toBe(125.5);
  expect(otherExpense.error).toBeNull();expect(otherExpense.data).toHaveLength(0);
  const anonymous=await request.post(`${APP_ORIGIN}/api/native/v1/expenses`,{data:{},headers:{'Content-Type':'application/json'}});
  expect(anonymous.status()).toBe(401);expect(anonymous.headers()['cache-control']).toBe('private, no-store');
  const authHeaders={'Content-Type':'application/json',Authorization:`Bearer ${o.data.session!.access_token}`};
  const valid={request_id:randomUUID(),description:'Fixture transport',category:'Transport',amount:'20.00',method:'cash',occurred_on:catalog.today};
  const wrongShop=await request.post(`${APP_ORIGIN}/api/native/v1/expenses`,{data:{...valid,shop_id:before.fixture.otherShopId},headers:authHeaders});
  expect(wrongShop.status()).toBe(400);
  const future=await request.post(`${APP_ORIGIN}/api/native/v1/expenses`,{data:{...valid,occurred_on:'9999-12-31'},headers:authHeaders});
  expect(future.status()).toBe(400);
  const zero=await request.post(`${APP_ORIGIN}/api/native/v1/expenses`,{data:{...valid,amount:'0'},headers:authHeaders});
  expect(zero.status()).toBe(400);
  const final=await(await request.get(`${FIXTURE_ORIGIN}/__fixture/state`,{headers})).json();
  expect(final.counts.cashbook).toBe(before.counts.cashbook+1);
  native.signOut();
});

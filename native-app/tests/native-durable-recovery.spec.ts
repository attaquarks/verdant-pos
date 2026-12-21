import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { createVerdantClient, type DurableRecoveryAdapter } from '../../native-app/shared/verdant-client.js';
import { APP_ORIGIN, FIXTURE_CONTROL_HEADER, FIXTURE_CONTROL_VALUE, FIXTURE_ORIGIN, FIXTURE_CREDENTIALS } from '../../tests/e2e/fixture-config';

const headers = {[FIXTURE_CONTROL_HEADER]:FIXTURE_CONTROL_VALUE};
const fixtures = ['sale','collection','expense'] as const;
for (const kind of fixtures) for (const interruption of ['before-send','after-commit'] as const) {
  test(`${kind}: ${interruption} recovers on reopened client against the isolated ledger`, async ({request}) => {
    const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`,{headers});
    await expect(reset).toBeOK(); const before=await reset.json();
    const rows=new Map<string,string>(); // Synthetic integration harness, not an OS storage test.
    const adapter:DurableRecoveryAdapter={
      async read(scope){return rows.get(scope)??null;},
      async compareAndSwap(scope,expected,replacement){
        if((rows.get(scope)??null)!==expected)return false;
        if(replacement===null)rows.delete(scope);else rows.set(scope,replacement);
        return true;
      },
    };
    const writes:string[]=[];
    let auth='';
    const fetcher:typeof fetch=async(url,init)=>{
      if(String(url).includes('/recovery/')&&init?.method==='POST'){
        const h=new Headers(init.headers);auth=h.get('authorization')??'';
        const body=String(init.body); writes.push(body);
        expect(JSON.parse([...rows.values()][0]).body).toBe(body); // reserve then send
        if(writes.length===1 && interruption==='before-send')throw Error('synthetic interruption');
        const response=await fetch(url,init);
        expect(response.ok).toBeTruthy();
        if(writes.length===1)throw Error('synthetic interruption');
        return response;
      }
      return fetch(url,init);
    };
    const open=()=>createVerdantClient({platform:'desktop-fixture',fetcher,newId:randomUUID,recoveryAdapter:adapter});
    const login=(client:ReturnType<typeof open>, who:{email:string;password:string}=FIXTURE_CREDENTIALS.owner)=>client.signIn(who.email,who.password);
    const first=open(), catalog=await login(first);
    const item=catalog.items.find(x=>x.id===before.fixture.products.rice)!;
    const credit=(await first.credits()).items.find(x=>x.id===before.fixture.sales.credit)!;
    const action=()=>kind==='sale'?first.recordSale(item,'1','digital'):kind==='collection'?first.collectPayment(credit,'2.50','digital'):first.recordExpense('Synthetic rent','Rent','12.50','digital');
    await expect(action()).rejects.toThrow('synthetic interruption');
    first.signOut();
    const requestId=JSON.parse(writes[0]).request_id;
    // Check the backend refuses both unbound and mis-bound recovery requests.
    const route=kind==='sale'?'sales':kind==='collection'?'credits':'expenses';
    const writeHeaders={Authorization:auth,'Content-Type':'application/json'};
    const scoped=`${APP_ORIGIN}/api/native/v1/recovery`;
    expect((await request.post(`${scoped}/${route}`,{headers:writeHeaders,data:JSON.parse(writes[0])})).status()).toBe(400);
    expect((await request.post(`${scoped}/${route}`,{headers:{...writeHeaders,'X-Verdant-Fixture-Scope':`${catalog.user}:${before.fixture.otherShopId}`},data:JSON.parse(writes[0])})).status()).toBe(409);
    expect((await request.get(`${scoped}/${requestId}`,{headers:{Authorization:auth,'X-Verdant-Fixture-Scope':`${randomUUID()}:${catalog.shop}`}})).status()).toBe(409);
    const other=open();await login(other,FIXTURE_CREDENTIALS.other);expect(other.recoveryState()).toEqual({status:'clear'});
    const reopened=open();await login(reopened);
    expect(reopened.recoveryState()).toEqual({status:'pending',kind});
    expect(writes).toHaveLength(1);
    if(interruption==='before-send') {
      expect(await reopened.checkRecovery()).toEqual({status:'pending',kind});expect(writes).toHaveLength(1);
      expect(await reopened.retryRecovery()).toMatchObject({status:'confirmed',kind});
      expect(writes).toEqual([writes[0],writes[0]]);
    } else {
      expect(await reopened.checkRecovery()).toMatchObject({status:'confirmed',kind});expect(writes).toHaveLength(1);
    }
    const receipt = reopened.recoveryState();reopened.signOut();
    const visible=open();await login(visible);expect(visible.recoveryState()).toEqual(receipt);
    expect(JSON.parse([...rows.values()][0])).not.toHaveProperty('body');
    await expect(visible.recordSale(item,'1')).rejects.toMatchObject({code:'SALE_PENDING'});
    expect(await visible.acknowledgeRecovery()).toEqual({status:'clear'});
    const after=await (await request.get(`${FIXTURE_ORIGIN}/__fixture/state`,{headers})).json();
    expect(after.counts.requests).toBe(before.counts.requests+1);
    expect(after.counts.sales).toBe(before.counts.sales+(kind==='sale'?1:0));
    expect(after.counts.payments).toBe(before.counts.payments+(kind==='expense'?0:1));
    expect(after.counts.cashbook).toBe(before.counts.cashbook+1);
    if(kind==='collection')expect((await visible.credits()).items.find(x=>x.id===credit.id)?.balance).toBe('4.50');
    if(kind==='sale')expect((await visible.catalog()).items.find(x=>x.id===item.id)?.stock).toBe((Number(item.stock)-1).toFixed(3));
  });
}

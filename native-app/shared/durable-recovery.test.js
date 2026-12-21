import assert from 'node:assert/strict';
import test from 'node:test';
import { createVerdantClient } from './verdant-client.js';

const uuid = n => `123e4567-e89b-42d3-a456-42661417400${n}`;
const item = {id:uuid(4),name:'Synthetic jar',stock:'5.000',price:'3.50'};
const credit = {id:uuid(5),balance:'7.00'};
const actions = {
  sale: c => c.recordSale(item, '2', 'credit', 'Synthetic customer'),
  collection: c => c.collectPayment(credit, '2.50', 'digital'),
  expense: c => c.recordExpense('Synthetic rent', 'Rent', '1.00'),
};
const ops = {sales:'post_sale', credits:'collect_payment', expenses:'record_expense'};
const ok = x => Response.json(x);
function setup() {
  const rows = new Map(), receipts = new Map(), attempts = [];
  const state = {protocol: true, shop:uuid(2), user:uuid(1), mode:'ok', storageFails:false, confirmFails:false};
  const adapter = {
    async read(scope) { if(state.storageFails) throw Error('test store unavailable'); return rows.get(scope)??null; },
    async compareAndSwap(scope, expected, replacement) {
      if(state.storageFails || (state.confirmFails && replacement && JSON.parse(replacement).state==='confirmed')) throw Error('test store unavailable');
      if((rows.get(scope)??null)!==expected) return false;
      if(replacement===null) rows.delete(scope); else rows.set(scope,replacement);
      return true;
    },
  };
  const fetcher = async (url, init) => {
    if(url.includes('/token?'))return ok({access_token:'header.payload.signature'});
    if(url.endsWith('/catalog'))return ok({user:state.user,shop:state.shop,items:[item],today:'2026-12-20',recovery_protocol:state.protocol?'scoped-v1':undefined});
    assert.match(url,/\/recovery\//);
    if(init.headers['X-Verdant-Fixture-Scope']!==`${state.user}:${state.shop}`)return new Response('',{status:409});
    const route=url.split('/').at(-1);
    if(init.method!=='POST')return ok(receipts.get(route)??{status:'unknown'});
    attempts.push(init.body);
    if(state.mode==='before')throw Error('simulated before delivery');
    const {request_id}=JSON.parse(init.body);
    const receipt={status:'confirmed',operation:ops[route],data:{id:uuid(9)}};
    receipts.set(request_id,receipt);
    if(state.mode==='after')throw Error('simulated lost reply');
    if(state.mode==='denied')return new Response('',{status:403});
    return ok({ok:true,data:receipt.data});
  };
  const client = (id=uuid(3))=>createVerdantClient({platform:'desktop-fixture',newId:()=>id,fetcher,recoveryAdapter:adapter});
  return {client, rows, receipts, attempts, state, adapter};
}
const login = c => c.signIn('test@verdant-fixture.test','synthetic');

for(const [kind, action] of Object.entries(actions)) {
  test(`${kind}: interruption before delivery is resolved by one explicit, byte-identical retry`,async()=>{
    const {client,state,attempts,rows}=setup();
    const first=client(); await login(first); state.mode='before';
    await assert.rejects(action(first),/before delivery/); first.signOut();
    const next=client(uuid(6)); await login(next);
    assert.deepEqual(next.recoveryState(),{status:'pending',kind});
    assert.deepEqual(await next.checkRecovery(),{status:'pending',kind});
    assert.equal(attempts.length,1,'sign-in and Check must never POST');
    await assert.rejects(actions.sale(next),{code:'SALE_PENDING'});
    state.mode='ok';
    assert.deepEqual(await next.retryRecovery(),{status:'confirmed',kind,receiptId:uuid(9)});
    assert.deepEqual(attempts,[attempts[0],attempts[0]]);
    assert.equal('body' in JSON.parse([...rows.values()][0]),false);
    next.signOut();
    const shown=client(uuid(7));await login(shown);
    assert.equal(shown.recoveryState().status,'confirmed');
    await assert.rejects(actions.expense(shown),{code:'SALE_PENDING'});
    assert.deepEqual(await shown.acknowledgeRecovery(),{status:'clear'});
    assert.equal(rows.size,0);
  });
  test(`${kind}: a server commit with a lost reply recovers without another POST`,async()=>{
    const {client,state,attempts}=setup();
    const first=client(); await login(first); state.mode='after';
    await assert.rejects(action(first),/lost reply/);
    const next=client();await login(next);
    assert.deepEqual(await next.retryRecovery(),{status:'confirmed',kind,receiptId:uuid(9)});
    assert.equal(attempts.length,1);
  });
}

test('no unprotected fallback on storage errors, corruption, or an old fixture server',async()=>{
  const {client,state,attempts,rows}=setup();
  const c=client();state.protocol=false;await login(c);
  await assert.rejects(actions.sale(c),{code:'SALE_PENDING'});
  await assert.rejects(c.checkRecovery(),{code:'RECOVERY_UNSUPPORTED'});
  state.protocol=true;state.storageFails=true;await login(c);
  assert.equal(c.recoveryState().status,'unavailable');
  await assert.rejects(actions.collection(c),{code:'SALE_PENDING'});
  state.storageFails=false;
  rows.set(`${state.user}:${state.shop}`,'not JSON');
  await assert.rejects(c.checkRecovery(),{code:'RECOVERY_STORAGE'});
  assert.equal(attempts.length,0);
});

test('loss of access or receipt-storage failure does not erase a committed transaction',async()=>{
  for(const deny of [false,true]) {
    const {client,state,attempts,rows}=setup();
    const first=client();await login(first); state.confirmFails=!deny;state.mode=deny?'denied':'ok';
    await assert.rejects(actions.sale(first),{code:deny?'ACCESS_ENDED':'RECOVERY_STORAGE'});
    assert.equal(JSON.parse([...rows.values()][0]).state,'pending');
    const next=client();state.confirmFails=false;await login(next);
    assert.equal((await next.checkRecovery()).status,'confirmed');assert.equal(attempts.length,1);
  }
});

test('storage reservation is atomic and a stale retry cannot submit a replacement',async()=>{
  const {client,state,attempts,rows}=setup();state.mode='before';
  const a=client(), b=client(uuid(6));await Promise.all([login(a),login(b)]);
  const result=await Promise.allSettled([actions.sale(a),actions.collection(b)]);
  assert.equal(result.filter(r=>r.status==='rejected'&&r.reason.code==='RECOVERY_STORAGE').length,1);
  assert.equal(attempts.length,1);
  await a.checkRecovery();const previous=[...rows.values()][0];
  const key=[...rows.keys()][0]; const entry=JSON.parse(previous);
  entry.requestId=uuid(7);entry.body=JSON.stringify({...JSON.parse(entry.body),request_id:uuid(7)});
  rows.set(key,JSON.stringify(entry));
  await assert.rejects(a.retryRecovery(),{code:'RECOVERY_CHANGED'});
  assert.equal(attempts.length,1);
});

test('original scope is required and pending state cannot follow a shop or user switch',async()=>{
  const {client,state,attempts}=setup();state.mode='before';const c=client();await login(c);
  await assert.rejects(actions.expense(c));state.shop=uuid(7);
  await assert.rejects(c.retryRecovery(),{code:'REQUEST_FAILED'});
  assert.equal(attempts.length,1);
  await assert.rejects(c.catalog(),{code:'SHOP_CHANGED'});
  const other=client();await login(other);assert.equal(other.recoveryState().status,'clear');
  state.shop=uuid(2);state.user=uuid(8);await login(other);assert.equal(other.recoveryState().status,'clear');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRecoveryJournal } from './recovery-journal.js';

const uuid = suffix => `123e4567-e89b-42d3-a456-42661417400${suffix}`;
const identity = { user: uuid(0), shop: uuid(1) };
const requestId = uuid(2), nextId = uuid(3), receiptId = uuid(4);
const confirmed = operation => ({ status:'confirmed', operation, data:{id:receiptId} });

// Fake protected adapter; re-opening a journal reuses this adapter, not its JS state.
function storage() {
  const rows = new Map();
  return { rows,
    async read(scope) { return rows.get(scope) ?? null; },
    async reserve(scope, marker) {
      if (rows.has(scope)) return false;
      rows.set(scope, { ...marker }); return true;
    },
    async release(scope, expected) {
      const saved = rows.get(scope);
      if (saved?.requestId !== expected.requestId || saved?.operation !== expected.operation) return false;
      return rows.delete(scope);
    },
  };
}
function open(adapter, lookup, scope=identity) { return createRecoveryJournal({ adapter, lookup, identity:scope }); }

for (const operation of ['post_sale','record_expense','collect_payment']) {
  test(`${operation}: after reopening, an unknown result stays blocked until a confirmed receipt arrives`, async () => {
    const adapter=storage(), first=open(adapter, async () => ({status:'unknown'}));
    assert.equal(await first.reserve(requestId,operation),'reserved');
    assert.deepEqual([...adapter.rows.values()],[{requestId,operation}]);
    const calls=[];
    let known=false;
    const reopened=open(adapter, async id => { calls.push(id); return known ? confirmed(operation) : {status:'unknown'}; });
    assert.deepEqual(await reopened.reconcile(),{status:'unknown',operation});
    assert.equal(await reopened.reserve(nextId,operation),'blocked');
    known=true;
    assert.deepEqual(await reopened.reconcile(),{status:'confirmed',operation,receiptId});
    assert.deepEqual(calls,[requestId,requestId]);
    assert.deepEqual(await reopened.reconcile(),{status:'clear'});
    assert.equal(await reopened.reserve(nextId,operation),'reserved');
  });
}

test('another shop or user does not see or clear the pending marker', async () => {
  const adapter=storage(), noLookup=() => assert.fail('cross-scope lookup attempted');
  await open(adapter,noLookup).reserve(requestId,'post_sale');
  assert.deepEqual(await open(adapter,noLookup,{ ...identity, shop:uuid(6) }).reconcile(),{status:'clear'});
  assert.deepEqual(await open(adapter,noLookup,{ ...identity, user:uuid(7) }).reconcile(),{status:'clear'});
  assert.equal(adapter.rows.size,1);
});

test('network, access, or incorrect operation cannot clear the pending marker', async () => {
  const adapter=storage();
  await open(adapter,async()=>({status:'unknown'})).reserve(requestId,'post_sale');
  for (const lookup of [async()=>{throw Error('offline');},async()=>{throw Error('not authorized');},async()=>confirmed('record_expense'),async()=>({status:'failed'})]) {
    const client=open(adapter,lookup);
    await assert.rejects(client.reconcile());
    assert.equal(await client.reserve(nextId,'post_sale'),'blocked');
  }
  assert.equal(adapter.rows.size,1);
});

test('concurrent reservations allow only one transaction per scope', async () => {
  const adapter=storage(), client=open(adapter,async()=>({status:'unknown'}));
  const results=await Promise.all([client.reserve(requestId,'post_sale'),client.reserve(nextId,'record_expense')]);
  assert.deepEqual(results.sort(),['blocked','reserved']);
});

test('a missing compare-and-remove match never deletes a newer marker', async () => {
  const adapter=storage();
  const client=open(adapter,async()=>{
    adapter.rows.set(`${identity.user}:${identity.shop}`,{requestId:nextId,operation:'record_expense'});
    return confirmed('post_sale');
  });
  await client.reserve(requestId,'post_sale');
  assert.deepEqual(await client.reconcile(),{status:'recheck'});
  assert.deepEqual([...adapter.rows.values()],[{requestId:nextId,operation:'record_expense'}]);
});

test('storage failures and invalid markers fail closed', async () => {
  const adapter=storage();
  const client=open({...adapter, reserve:async()=>{throw new Error('storage unavailable');}},async()=>assert.fail('unexpected lookup'));
  await assert.rejects(client.reserve(requestId,'post_sale'),/storage unavailable/);
  await assert.rejects(client.reserve('not-a-request-id','post_sale'),/Invalid recovery reference/);
  adapter.rows.set(`${identity.user}:${identity.shop}`,{requestId,operation:'post_sale',unexpected:true});
  await assert.rejects(client.reconcile(),/could not be read/);
});

import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { createVerdantClient } from '../../native-app/shared/verdant-client.js';
import { FIXTURE_CONTROL_HEADER, FIXTURE_CONTROL_VALUE, FIXTURE_ORIGIN, FIXTURE_CREDENTIALS } from '../../tests/e2e/fixture-config';

test('Windows and Android shared client use one isolated stock and sales ledger', async ({ request }) => {
  const headers = { [FIXTURE_CONTROL_HEADER]: FIXTURE_CONTROL_VALUE };
  const reset = await request.post(`${FIXTURE_ORIGIN}/__fixture/reset`, { headers });
  await expect(reset).toBeOK();
  const before = await reset.json();
  let dropped = false; const saleBodies: string[] = [];
  const interruptedFetch: typeof fetch = async (url, init) => {
    if (String(url).endsWith('/sales')) {
      saleBodies.push(String(init?.body));
      const response = await fetch(url, init);
      if (!dropped) { dropped = true; throw new Error('synthetic lost response after commit'); }
      return response;
    }
    return fetch(url, init);
  };
  const windows = createVerdantClient({ platform:'desktop-fixture', fetcher:interruptedFetch, newId:randomUUID });
  // In this host-level contract test both clients use loopback; this is not an emulator test.
  const mobile = createVerdantClient({ platform:'desktop-fixture', newId:randomUUID });
  const desktopCatalog = await windows.signIn(FIXTURE_CREDENTIALS.owner.email, FIXTURE_CREDENTIALS.owner.password);
  await mobile.signIn(FIXTURE_CREDENTIALS.staff.email, FIXTURE_CREDENTIALS.staff.password);
  const rice = desktopCatalog.items.find((p: {id:string}) => p.id === before.fixture.products.rice);
  if (!rice) throw new Error('Fixture rice was not found');
  expect(rice.stock).toBe('10.000');
  await expect(windows.recordSale(rice,'2')).rejects.toThrow('synthetic lost response');
  expect(windows.hasPendingSale()).toBe(true);
  const receipt = await windows.retrySale();
  expect(receipt.ok).toBe(true);
  expect(saleBodies[0]).toBe(saleBodies[1]);
  const mobileRice = (await mobile.catalog()).items.find((p: {id:string}) => p.id === rice.id);
  if (!mobileRice) throw new Error('Fixture rice is missing from the second client');
  expect(mobileRice.stock).toBe('8.000');
  const afterResponse = await request.get(`${FIXTURE_ORIGIN}/__fixture/state`, { headers });
  const after = await afterResponse.json();
  for (const key of ['sales','payments','movements','cashbook']) expect(after.counts[key]).toBe(before.counts[key] + 1);
  const soap = (await mobile.catalog()).items.find((p: {id:string}) => p.id === before.fixture.products.soap);
  if (!soap) throw new Error('Fixture soap was not found');
  const digital = await mobile.recordSaleItems([{item:mobileRice,quantity:'1'},{item:soap,quantity:'1'}],'digital');
  expect(digital.ok).toBe(true);
  expect(digital.data.total).toBe('8.50');
  const final = await (await request.get(`${FIXTURE_ORIGIN}/__fixture/state`, {headers})).json();
  expect(final.counts.sales).toBe(before.counts.sales+2);
  expect(final.counts.payments).toBe(before.counts.payments+2);
  expect(final.counts.cashbook).toBe(before.counts.cashbook+2);
  expect(final.counts.movements).toBe(before.counts.movements+3);
  expect(final.sales.find((s:{id:string})=>s.id===digital.data.id).payment_method).toBe('digital');
  const finalCatalog=await windows.catalog();
  expect(finalCatalog.items.find((p:{id:string})=>p.id===rice.id)?.stock).toBe('7.000');
  expect(finalCatalog.items.find((p:{id:string})=>p.id===soap.id)?.stock).toBe('2.000');
  const tea=finalCatalog.items.find((p:{id:string})=>p.id===before.fixture.products.tea);
  if (!tea) throw new Error('Fixture tea was not found');
  await expect(windows.recordSale(tea,'1','credit','')).rejects.toMatchObject({code:'CUSTOMER_REQUIRED'});
  const credit=await windows.recordSale(tea,'1','credit','Fixture Customer');
  const creditState=await(await request.get(`${FIXTURE_ORIGIN}/__fixture/state`,{headers})).json();
  expect(creditState.counts.sales).toBe(before.counts.sales+3);
  expect(creditState.counts.payments).toBe(before.counts.payments+2);
  expect(creditState.counts.cashbook).toBe(before.counts.cashbook+2);
  const posted=creditState.sales.find((s:{id:string})=>s.id===credit.data.id);
  expect(posted.payment_method).toBe('credit');expect(posted.customer_name).toBe('Fixture Customer');
  expect(Number(posted.balance_due)).toBe(7);
  windows.signOut(); mobile.signOut();
  await expect(windows.catalog()).rejects.toMatchObject({code:'SIGNED_OUT'});
});

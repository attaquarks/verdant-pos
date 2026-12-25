// Runs inside the isolated Docker network, not against a configurable URL.
import { randomUUID } from 'node:crypto';

const auth = 'http://fixture-auth:9999';
const rest = 'http://fixture-rest:3000';
const email = role => `qa-verdant-disposable-${role}@verdant-fixture.test`;
const password = process.env.VERDANT_SYNTHETIC_PASSWORD;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const note = message => console.log(`::notice title=Verdant disposable Linux::${message}`);
class FixtureFailure extends Error {}
const check = (ok, message) => { if (!ok) throw new FixtureFailure(message); };

function request(origin, path, { method='GET', body, token }={}) {
  return fetch(`${origin}${path}`, {method, body:body === undefined ? undefined : JSON.stringify(body), redirect:'error',
    headers:{...(body === undefined ? {} : {'content-type':'application/json'}), ...(token ? {authorization:`Bearer ${token}`} : {})},
    signal:AbortSignal.timeout(5000)});
}
async function json(origin, path, options, label) {
  const reply = await request(origin, path, options);
  check(reply.ok, `${label}: HTTP ${reply.status}`);
  return reply.json();
}
async function ready(origin, path, stage) {
  for (let i=0; i<50; i++) {
    try { if ((await request(origin,path)).ok) return; } catch { /* still starting */ }
    await new Promise(resolve=>setTimeout(resolve,1000));
  }
  throw new FixtureFailure(`${stage} not ready`);
}
async function session(role, create=false) {
  const body={email:email(role),password};
  if (create) await json(auth,'/signup',{method:'POST',body},'create synthetic account');
  const {access_token:token,user}=await json(auth,'/token?grant_type=password',{method:'POST',body},'sign in as ordinary synthetic user');
  check(typeof token==='string' && uuid.test(user?.id) && user.role==='authenticated','Expected an ordinary authenticated identity');
  const verified=await json(auth,'/user',{token},'read signed-in user');
  check(verified.id===user.id,'Signed-in user did not match Auth');
  return {token,id:user.id};
}
const rpc=(actor,name,body)=>json(rest,`/rpc/${name}`,{method:'POST',token:actor.token,body},name);
const table=(actor,name,filter)=>json(rest,`/${name}?${filter}`,{token:actor.token},name);
async function rejected(actor,path,method,body,status,code) {
  const reply=await request(rest,path,{method,body,token:actor?.token});
  const data=await reply.json();
  check(reply.status===status && data.code===code,`Unexpected authorization or validation result for ${path.split('?')[0]}: HTTP ${reply.status}`);
}
async function shopOf(actor) {
  const rows=await table(actor,'shops','select=id,name');
  check(rows.length===1 && uuid.test(rows[0].id),'Each owner must see exactly one shop');
  return rows[0].id;
}
const product=(name,stock,price)=>({name,category_id:null,sku:null,barcode:null,unit:'bag',cost_price:60,selling_price:price,opening_stock:stock,low_stock_threshold:1,is_active:true});
const saleBody=(shop,productId,quantity,method,requestId=randomUUID())=>({
  p_shop_id:shop,p_items:[{product_id:productId,quantity,unit_price:100,discount:0}],p_payment_method:method,
  p_customer_name:method==='credit'?'Synthetic customer':null,p_customer_contact:null,p_note:null,p_request_id:requestId,
});
const day=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Karachi',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const reportWindow=()=>({p_from:new Date(Date.now()-86400000).toISOString(),p_to:new Date(Date.now()+86400000).toISOString()});

async function seed() {
  const ownerA=await session('owner-a',true), ownerB=await session('owner-b',true), staff=await session('staff-a',true);
  const createShop=(owner,name)=>rpc(owner,'create_shop',{p_name:name,p_currency:'PKR',p_time_zone:'Asia/Karachi',p_request_id:randomUUID()});
  const a=await createShop(ownerA,'Synthetic Shop A');
  const b=await createShop(ownerB,'Synthetic Shop B');
  check(uuid.test(a.id) && uuid.test(b.id) && a.id!==b.id,'Expected two distinct synthetic shops');
  console.log(`${a.id} ${staff.id}`); // Only setup IDs, never a password or token.
}
async function verify() {
  const a=await session('owner-a'), b=await session('owner-b'), staff=await session('staff-a');
  const shopA=await shopOf(a), shopB=await shopOf(b);
  check(shopA!==shopB,'Synthetic data must be split across different shops');
  await rejected(null,'/products?select=id','GET',undefined,401,'42501');
  const save=(actor,shop,p)=>rpc(actor,'save_product',{p_shop_id:shop,p_product_id:null,p_product:p,p_request_id:randomUUID()});
  const {id:rice}=await save(a,shopA,product('Synthetic Rice',10,100));
  const {id:flour}=await save(b,shopB,product('Synthetic Flour',4,150));
  const products=actor=>table(actor,'products','select=id,current_stock');
  const stock=async(actor,id,amount)=>{
    const rows=await products(actor);
    check(rows.length===1 && rows[0].id===id && Number(rows[0].current_stock)===amount,'Wrong stock or a product from another shop was visible');
  };
  await stock(a,rice,10);await stock(b,flour,4);await stock(staff,rice,10);
  await rejected(b,'/rpc/post_sale','POST',saleBody(shopA,rice,1,'cash'),403,'42501');
  await rejected(b,'/rpc/report_shop','POST',{p_shop_id:shopA,...reportWindow()},403,'42501');
  note('Real Supabase Auth signed in ordinary users; each shop could see only its own products.');

  const cash=saleBody(shopA,rice,2,'cash');
  const first=await rpc(a,'post_sale',cash);
  const retry=await rpc(a,'post_sale',cash);
  check(uuid.test(first.id) && first.id===retry.id,'Identical sale retry must return the original receipt');
  const credit=await rpc(a,'post_sale',saleBody(shopA,rice,1,'credit'));
  const receive={p_shop_id:shopA,p_sale_id:credit.id,p_amount:40,p_method:'cash',p_note:null,p_request_id:randomUUID()};
  const paid=await rpc(a,'collect_payment',receive);
  const paidAgain=await rpc(a,'collect_payment',receive);
  check(uuid.test(paid.id) && paid.id===paidAgain.id && Number(paid.balance_due)===60,'Payment retry must retain receipt and outstanding balance');
  await rpc(a,'record_expense',{p_shop_id:shopA,p_description:'Synthetic expense',p_category:'Supplies',p_amount:30,p_method:'cash',p_occurred_on:day(),p_request_id:randomUUID()});
  await rejected(a,'/rpc/post_sale','POST',saleBody(shopA,rice,8,'cash'),400,'23514');
  await rejected(a,'/rpc/collect_payment','POST',{...receive,p_amount:61,p_request_id:randomUUID()},400,'23514');
  await rejected(a,`/sales?id=eq.${first.id}`,'PATCH',{total:1},403,'42501');
  await stock(a,rice,7);await stock(b,flour,4);
  const ledger=await table(a,'sales_ledger','select=id,total,balance_due');
  check(ledger.length===2 && Number(ledger.find(row=>row.id===first.id)?.total)===200 &&
        Number(ledger.find(row=>row.id===credit.id)?.balance_due)===60,'Wrong sales count, cash sale or credit balance');
  for (const name of ['sales_ledger','payments','expenses','cashbook_entries','audit_records','idempotency_keys'])
    check((await table(b,name,`shop_id=eq.${shopA}&select=shop_id`)).length===0,'A different shop read financial or audit history');
  const p=await table(a,'payments','select=id');
  check(p.length===2 && p.some(row=>row.id===paid.id),'Expected one sale payment and one collection');
  const {summary}=await rpc(a,'report_shop',{p_shop_id:shopA,...reportWindow()});
  check(Number(summary.revenue)===300 && Number(summary.expenses)===30 && Number(summary.cash_received)===240 && Number(summary.sales_count)===2,'Report disagrees with sales, collections or expenses');
  await rpc(a,'adjust_stock',{p_shop_id:shopA,p_product_id:rice,p_quantity_delta:3,p_kind:'correction',p_note:'Synthetic stock count correction',p_request_id:randomUUID()});
  await stock(a,rice,10);
  const changes=await table(a,'inventory_movements','kind=eq.correction&select=quantity_delta,note');
  check(changes.length===1 && Number(changes[0].quantity_delta)===3 && changes[0].note==='Synthetic stock count correction','Stock adjustment was not traceable');
  note('Ledger verified: original receipts on retries, no extra writes, correct stock, sales, expenses and udhaar.');

  const revoked=await rpc(a,'revoke_staff',{p_shop_id:shopA,p_user_id:staff.id,p_reason:'Synthetic end-of-test access removal',p_request_id:randomUUID()});
  check(revoked.is_active===false,'Staff revocation was not recorded');
  // Same, still-valid Auth token, but only its own inactive membership is readable.
  check((await json(auth,'/user',{token:staff.token},'verify existing Auth session')).id===staff.id,'Revocation check lost the original session');
  for (const name of ['shops','products','sales_ledger','payments','expenses','cashbook_entries'])
    check((await table(staff,name,'select=id')).length===0,'Revoked user could still read shop data');
  const membership=await table(staff,'shop_memberships','select=is_active');
  check(membership.length===1 && membership[0].is_active===false,'Missing inactive staff marker');
  await rejected(staff,'/rpc/post_sale','POST',saleBody(shopA,rice,1,'cash'),403,'42501');
  await rejected(staff,'/rpc/report_shop','POST',{p_shop_id:shopA,...reportWindow()},403,'42501');
  await stock(a,rice,10);
  note('Shop access removal blocked reads and writes even though the old login token was still valid.');
}

try {
  check(typeof password==='string' && /^[a-f0-9]{64}$/.test(password),'Expected only the runner-generated synthetic fixture password');
  const mode=process.argv[2];
  if(mode==='auth-ready')await ready(auth,'/health','Supabase Auth');
  else if(mode==='rest-ready')await ready(rest,'/','PostgREST');
  else if(mode==='seed')await seed();
  else if(mode==='verify')await verify();
  else throw new FixtureFailure('Unexpected disposable test mode');
} catch (error) {
  // The checked function messages contain no input, bodies, or token data.
  const safe=error instanceof FixtureFailure ? error.message : 'The isolated service request failed';
  console.error(`Disposable Linux check failed: ${safe}`);
  process.exitCode=1;
}

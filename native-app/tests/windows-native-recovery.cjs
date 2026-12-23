/* Disposable Windows runner only: real Tauri WebView, OS-protected recovery,
 * loopback auth + PGlite fixture, with a loopback interruption relay.
 * No app test hooks, mocked native bridge, production endpoints, or real data.
 */
const { execFile, spawn, spawnSync } = require('node:child_process');
const { createServer, request } = require('node:http');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

if (require.main === module && (process.platform !== 'win32' || process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_OS !== 'Windows' ||
    process.env.GITHUB_REPOSITORY !== 'attaquarks/verdant-pos' || process.env.GITHUB_REF !== 'refs/heads/pilot/native-cloud-20261212'))
  throw Error('This test is restricted to a disposable GitHub Windows runner.');
const root = path.resolve(__dirname, '../..');
const env = {...process.env, CI:'1', NEXT_TELEMETRY_DISABLED:'1',
  NEXT_PUBLIC_SUPABASE_URL:'http://127.0.0.1:54321', NEXT_PUBLIC_EXPECTED_SUPABASE_ORIGIN:'http://127.0.0.1:54321',
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY:'sb_publishable_verdant_e2e_local_only', NEXT_PUBLIC_SUPABASE_ANON_KEY:'',
  APP_URL:'http://127.0.0.1:3000', SUPABASE_EXPECTED_ORIGIN:'http://127.0.0.1:54321', R2_TEST_FIXTURE:'local-only',
  R2_ENDPOINT:'http://127.0.0.1:54321', R2_APPROVED_ENDPOINT:'http://127.0.0.1:54321',
  R2_BUCKET:'synthetic-private-bucket', R2_APPROVED_BUCKET:'synthetic-private-bucket',
  R2_APPROVED_SUPABASE_ORIGIN:'http://127.0.0.1:54321', R2_ACCESS_KEY_ID:'synthetic-access',
  R2_SECRET_ACCESS_KEY:'synthetic-secret', R2_MACHINE_EMAIL:'machine@verdant-fixture.test',
  R2_MACHINE_PASSWORD:'fixture-machine-password', R2_MACHINE_USER_ID:'20000000-0000-4000-8000-000000000001',
  R2_OPERATOR_CONFIG_CONFIRMED:'yes', R2_EXCLUSIVE_WRITER_CONFIRMED:'yes'};
delete env.VERCEL;
delete env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS;
delete env.WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER;
let phase='starting fixture';
let nativeStage=null;
const note = text => console.log(`::notice title=Verdant Windows recovery::${text}`);
const pause = ms => new Promise(resolve=>setTimeout(resolve,ms));
const withTimeout = (promise, ms, description) => new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error(description)),ms);
  promise.then(value=>{clearTimeout(timer);resolve(value)},error=>{clearTimeout(timer);reject(error)});
});
function cmd(program,args,opts={}) {
  const p=spawnSync(program,args,{cwd:root,env,stdio:'inherit',...opts});
  if(p.error || p.status!==0)throw Error('Disposable fixture preparation failed: '+path.basename(program));
}
function startNode(args, options={}) {
  const proc=spawn(process.execPath,args,{cwd:root,env:{...env,...options},stdio:'ignore',windowsHide:true});
  proc.on('error',()=>{});
  return proc;
}
function terminate(proc) {
  if(!proc || !proc.pid || proc.exitCode!==null || proc.signalCode!==null)return;
  // Only terminate the process tree we created for this disposable test.
  spawnSync('taskkill',['/PID',String(proc.pid),'/T','/F'],{stdio:'ignore',windowsHide:true,timeout:15000});
}
async function ready(url, timeout=120000) {
  const end=Date.now()+timeout;
  while(Date.now()<end) {
    try { const res=await fetch(url,{signal:AbortSignal.timeout(3000)}); if(res.ok)return; } catch {}
    await pause(500);
  }
  throw Error('Disposable local fixture did not start.');
}
async function state(endpoint,method='GET') {
  const response=await fetch(`http://127.0.0.1:54321/__fixture/${endpoint}`,{
    method,headers:{'x-verdant-fixture':'local-tests-only'},signal:AbortSignal.timeout(20000)});
  if(!response.ok)throw Error('Synthetic ledger unavailable.');
  return response.json();
}
function assertDelta(baseline, current, wanted={}) {
  for(const name of ['sales','payments','movements','cashbook','requests'])
    assert.equal(current.counts[name]-baseline.counts[name],wanted[name]||0,`Unexpected synthetic ${name} change`);
}

// Hold the first chosen write before forwarding, or after its ledger reply.
// The app is stopped while the request is held. No request body is logged.
function createRelay() {
  let gate=null;
  const calls=[];
  const server=createServer(async (req,res)=>{
    if(!req.url?.startsWith('/api/native/v1/')) { res.writeHead(404).end(); return; }
    const chunks=[];let size=0;
    req.on('data',c=>{size+=c.length;if(size>32768)req.destroy();else chunks.push(c)});
    req.on('error',()=>{});res.on('error',()=>{});
    try { await once(req,'end'); } catch { return; }
    const body=Buffer.concat(chunks);
    let selected=null;
    if(req.method==='POST') {
      calls.push({path:req.url,body});
      if(gate?.route===req.url){selected=gate;gate=null;}
    }
    if(selected?.when==='before') { selected.response=res; selected.resolve({}); return; }
    const headers={host:'127.0.0.1:3000'};
    for(const key of ['authorization','content-type','x-verdant-fixture-scope'])if(req.headers[key])headers[key]=req.headers[key];
    const upstream=request({hostname:'127.0.0.1',port:3001,path:req.url,method:req.method,headers},up=>{
      const result=[];let bytes=0;
      up.on('data',c=>{bytes+=c.length;if(bytes>262144)up.destroy();else result.push(c)});
      up.on('error',()=>{if(selected)selected.reject(Error('Synthetic backend response failed.'));else res.destroy()});
      up.on('end',()=>{
        if(selected?.when==='after'){selected.response=res;selected.resolve({status:up.statusCode});return;}
        res.writeHead(up.statusCode||502,{'Content-Type':'application/json','Cache-Control':'no-store'}).end(Buffer.concat(result));
      });
    });
    upstream.on('error',()=>{if(selected)selected.reject(Error('Synthetic backend request failed.'));else res.destroy()});
    upstream.end(body);
  });
  return {
    async start(){server.listen(3000,'127.0.0.1');await once(server,'listening')},
    arm(route,when){
      if(gate)throw Error('Interruption already armed.');
      const item={route,when,response:null};
      item.reached=new Promise((resolve,reject)=>{item.resolve=resolve;item.reject=reject});
      gate=item;return item;
    },
    release(item){item.response?.destroy()},
    attempts(route){return calls.filter(x=>x.path===route).map(x=>x.body)},
    close(){server.closeAllConnections();server.close()},
  };
}
// Use Windows UI Automation against the real app window; nothing listens on
// a debugging port and we never inject browser state or bypass app sign-in.
function control(app, action, name, kind='any', value='', timeout=20000) {
  return new Promise((resolve,reject)=>{
    const args=['-NoProfile','-NonInteractive','-STA','-File',path.join(__dirname,'windows-fixture-accessibility.ps1'),
      '-FixturePid',String(app.pid),'-Action',action,'-Kind',kind,'-Name',name,'-TimeoutMs',String(timeout)];
    if(action==='fill')args.push('-InputValue',value);
    execFile('powershell.exe',args,{cwd:root,env,windowsHide:true,timeout:timeout+10000},error=>{
      if(error) {
        const failure=Error('Windows fixture control failed.');
        failure.name=error.code===2?'ControlUnavailable':error.killed?'ControlTimedOut':'ControlAutomationError';
        failure.fixtureControl=`${action} ${name}`; // Only fixed control labels, never entered values.
        reject(failure);
      } else resolve();
    });
  });
}
const wait=(app,name,kind='any',timeout=20000)=>control(app,'wait',name,kind,'',timeout);
const gone=(app,name)=>control(app,'absent',name);
const press=(app,name)=>control(app,'press',name,'button');
const fill=(app,name,value)=>control(app,'fill',name,'edit',value);
async function openApp() {
  nativeStage='locate recovery test executable';
  const target=process.env.CARGO_TARGET_DIR;
  if(!target)throw Error('Expected the test build output directory.');
  const exe=path.join(target,'release','verdant-pos-desktop-test.exe');
  if(!fs.existsSync(exe))throw Error('Recovery-enabled fixture executable was not built.');
  nativeStage='launch the Windows fixture and find its accessible sign-in form';
  const app=spawn(exe,[],{cwd:root,env,stdio:'ignore',windowsHide:false});
  app.once('error',()=>{});
  try {
    if(!app.pid)throw Error('Native fixture app did not start.');
    await wait(app,'Email address','edit',45000);
    nativeStage=null;
    return app;
  } catch(error) { terminate(app);throw error; }
}
async function stopApp(app) {
  terminate(app);
  await withTimeout(new Promise(resolve=>{
    if(app.exitCode!==null||app.signalCode!==null)resolve();
    else app.once('exit',resolve);
  }),15000,'Native app did not terminate.');
}
const dashboard=app=>wait(app,'What do you need to do?', 'any',45000);
async function login(app) {
  nativeStage='enter synthetic email';
  await fill(app,'Email address','owner@verdant-fixture.test');
  nativeStage='enter synthetic password';
  await fill(app,'Password','Verdant-fixture-owner-2026!');
  nativeStage='submit the synthetic sign-in form';
  await press(app,'Sign in');
  nativeStage='load the synthetic dashboard after native sign-in';
  await dashboard(app);
  nativeStage=null;
}
async function main() {
  const appDir=path.join(process.env.LOCALAPPDATA||'', 'com.verdantpos.fixture.desktop');
  if(!process.env.LOCALAPPDATA||fs.existsSync(appDir))throw Error('Fixture app data already exists; refusing to replace it.');
  phase='apply fixture-only patches';
  for(const name of ['ledger','expenses','credits','recovery','durable-recovery']){
    cmd('git',['apply','--check',`native-pilot/${name}-proof.patch`]);cmd('git',['apply',`native-pilot/${name}-proof.patch`]);
  }
  phase='build isolated ledger server';
  cmd(process.execPath,['node_modules/next/dist/bin/next','build'],{timeout:600000});
  const fixture=startNode(['--import','tsx','tests/e2e/fixture-server.ts'],{NODE_ENV:'test'});
  const next=startNode(['node_modules/next/dist/bin/next','start','--hostname','127.0.0.1','--port','3001']);
  const relay=createRelay();let instance;
  try{
    phase='start isolated auth and ledger servers';
    await ready('http://127.0.0.1:54321/__fixture/ready');
    await ready('http://127.0.0.1:3001/login');await relay.start();
    const before=await state('reset','POST');
    phase='open and sign into the native Windows fixture';
    instance=await openApp();await login(instance);
    phase='stage a synthetic sale before ledger delivery';
    const saleRoute='/api/native/v1/recovery/sales',sale=relay.arm(saleRoute,'before');
    await press(instance,'Sell to a customer');
    await press(instance,'Sell to a customer — Fixture Rice');
    await press(instance,'Add to sale');
    await press(instance,'Record sale');
    await withTimeout(sale.reached,10000,'Sale did not reach the pre-ledger interruption point.');
    assertDelta(before,await state('state'));
    phase='stop and restart the native app with a pending sale';
    await stopApp(instance);instance=null;relay.release(sale);
    instance=await openApp();await login(instance);
    await wait(instance,'Retry the saved transaction','button');
    assert.equal(relay.attempts(saleRoute).length,1,'Sign-in repeated the sale.');
    phase='check and retry the original pending sale';
    await press(instance,'Check saved transaction');
    await wait(instance,'The result is still unknown. Do not enter a new transaction for the same sale or payment.');
    assertDelta(before,await state('state'));assert.equal(relay.attempts(saleRoute).length,1,'Status check repeated the sale.');
    await press(instance,'Retry the saved transaction');
    await wait(instance,'Acknowledge receipt','button',30000);
    const attempts=relay.attempts(saleRoute);assert.equal(attempts.length,2);assert.ok(attempts[0].equals(attempts[1]),'Retry body differs.');
    assert.equal(JSON.parse(attempts[0]).items[0].product_id,before.fixture.products.rice);
    assertDelta(before,await state('state'),{sales:1,payments:1,movements:1,cashbook:1,requests:1});
    await press(instance,'Acknowledge receipt');
    await gone(instance,'Acknowledge receipt');
    note('Before-ledger native stop: an explicit identical retry recorded exactly one synthetic sale.');

    phase='record synthetic udhaar before withholding the response';
    const creditRoute='/api/native/v1/recovery/credits',credit=relay.arm(creditRoute,'after');
    // Native restart returns to the dashboard, not to the sale screen.
    await dashboard(instance);
    await press(instance,'Collect udhaar');
    await press(instance,'Collect udhaar — Fixture Credit Customer');
    await fill(instance,'Amount received','2.50');await press(instance,'Record payment');
    const result=await withTimeout(credit.reached,10000,'Payment did not reach the post-ledger interruption point.');
    assert.equal(result.status,200);assertDelta(before,await state('state'),{sales:1,payments:2,movements:1,cashbook:2,requests:2});
    phase='stop and restart after payment is recorded';
    await stopApp(instance);instance=null;relay.release(credit);
    instance=await openApp();await login(instance);
    await press(instance,'Check saved transaction');
    await wait(instance,'Acknowledge receipt','button',30000);
    assert.equal(relay.attempts(creditRoute).length,1,'Already-recorded payment was sent twice.');
    phase='verify receipt survives another native restart';
    await stopApp(instance);instance=null;
    instance=await openApp();await login(instance);
    await wait(instance,'Acknowledge receipt','button');
    assert.equal(relay.attempts(creditRoute).length,1,'Payment was resent during receipt restart.');
    await press(instance,'Acknowledge receipt');
    await gone(instance,'Acknowledge receipt');
    const final=await state('state');assertDelta(before,final,{sales:1,payments:2,movements:1,cashbook:2,requests:2});
    assert.equal(Number(final.products.find(x=>x.id===before.fixture.products.rice).current_stock),9);
    assert.equal(Number(final.sales.find(x=>x.id===before.fixture.sales.credit).balance_due),4.5);
    note('After-ledger native stop: payment was not repeated; receipt survived restart and balances matched.');
    console.log('PASS: real Windows Tauri WebView, OS-protected recovery and isolated synthetic ledger.');
  } finally {
    if(instance)await stopApp(instance).catch(()=>{});
    relay.close();terminate(next);terminate(fixture);
  }
}
if(require.main===module)main().catch(error=>{
  // Only fixed test labels and error classes, never tokens, request payloads or full screen text.
  const detail=(error?.name||'Error').replace(/[^A-Za-z]/g,'').slice(0,40);
  const stage=nativeStage?`${phase}: ${nativeStage}`:phase;
  const control=error?.fixtureControl?` [${error.fixtureControl}]`:'';
  console.log(`::error title=Verdant Windows recovery::Failure during ${stage}${control} (${detail}).`);
  process.exitCode=1;
});
module.exports={createRelay};

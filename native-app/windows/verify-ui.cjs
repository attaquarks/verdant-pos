const { chromium, expect } = require('@playwright/test');
const { AxeBuilder } = require('@axe-core/playwright');
const http = require('node:http'), fs = require('node:fs/promises'), path = require('node:path');
const dist=path.join(__dirname,'dist');
const server=http.createServer(async(req,res)=>{try{const u=new URL(req.url,'http://localhost').pathname;const f=u==='/'?'index.html':/^\/assets\/[\w.\-]+$/.test(u)?u.slice(1):null;if(!f)return res.writeHead(404).end();const b=await fs.readFile(path.join(dist,f));res.writeHead(200,{'Content-Type':f.endsWith('.js')?'application/javascript':f.endsWith('.css')?'text/css':'text/html'}).end(b);}catch{res.writeHead(404).end();}});
async function main(){await new Promise((r,j)=>{server.once('error',j);server.listen(0,'127.0.0.1',r)});let browser;try{
 let opts={};if(process.platform==='linux'){const mod=require('@sparticuz/chromium'),sc=mod.default||mod;opts={executablePath:await sc.executablePath(),args:sc.args.filter(a=>!['--single-process','--disable-web-security','--allow-running-insecure-content','--disable-site-isolation-trials'].includes(a))};}
 browser=await chromium.launch(opts);const context=await browser.newContext();const page=await context.newPage();
 async function audit(label){const report=await new AxeBuilder({page}).withTags(['wcag2a','wcag2aa','wcag21a','wcag21aa']).analyze();const problems=report.violations.filter(x=>['critical','serious'].includes(x.impact));if(problems.length)throw Error(label+' accessibility: '+problems.map(p=>p.id+' '+JSON.stringify(p.nodes.map(n=>({target:n.target,summary:n.failureSummary})))).join(', '));}
 await page.addInitScript(()=>{let calls=0,collectionCalls=0,balance='7.00';window.__saleBodies=[];window.__collectionBodies=[];window.fetch=async(url,init={})=>{
 const payload=x=>new Response(JSON.stringify(x),{status:200,headers:{'Content-Type':'application/json'}});
 const item={id:'123e4567-e89b-42d3-a456-426614174000',name:'Fixture Rice',stock:calls?'8.000':'10.000',price:'50.00',version:null};
 const other={...item,id:'123e4567-e89b-42d3-a456-426614174001',name:'Fixture Soap',price:'3.50'};
 if(String(url).endsWith('/token?grant_type=password'))return payload({access_token:'header.payload.signature'});
 if(String(url).endsWith('/catalog'))return payload({user:item.id,shop:item.id,today:'2026-12-15',items:[item,other]});
 if(String(url).endsWith('/sales')){window.__saleBodies.push(init.body);calls++;if(calls===1)throw Error('synthetic network interruption');return payload({ok:true,data:{id:item.id}})}
 if(String(url).endsWith('/expenses'))return payload({ok:true,data:{id:item.id}});
 if(String(url).includes('/credits?page='))return payload({page:1,has_more:false,items:[{id:item.id,reference:'S-FIXTURE',customer:'Fixture Customer',balance,occurred_at:'2026-12-15T00:00:00Z'}]});
 if(String(url).endsWith('/credits')){window.__collectionBodies.push(init.body);collectionCalls++;if(collectionCalls===1){balance='4.50';throw Error('synthetic network interruption')}return payload({ok:true,data:{id:item.id}})}
 throw Error('Unexpected endpoint');};});
 await page.goto(`http://127.0.0.1:${server.address().port}`);
 await audit('Sign-in');
 await page.getByLabel('Email address').fill('owner@verdant-fixture.test');await page.getByLabel('Password').fill('fixture');
 await page.getByRole('button',{name:'Sign in',exact:true}).click();
 await expect(page.getByRole('heading',{name:'What do you need to do?'})).toBeVisible();await audit('Dashboard');
 await expect(page.getByRole('button',{name:'Collect udhaar'})).toBeEnabled();
 await expect(page.getByRole('button',{name:'Record a daily expense'})).toBeEnabled();
 await page.getByRole('button',{name:'Sell to a customer'}).click();
 await expect(page.getByText('Fixture Rice')).toBeVisible();
 await page.locator('.product').filter({hasText:'Fixture Rice'}).getByRole('button',{name:'Sell to a customer'}).click();
 await page.getByLabel('Quantity').fill('2');await page.getByRole('button',{name:'Add to sale'}).click();
 await page.locator('.product').filter({hasText:'Fixture Soap'}).getByRole('button',{name:'Sell to a customer'}).click();await page.getByRole('button',{name:'Add to sale'}).click();
 await expect(page.getByText('Total: Rs 103.50')).toBeVisible();await page.getByLabel('Payment method').selectOption('digital');await page.getByRole('button',{name:'Record sale'}).click();
 await expect(page.getByRole('button',{name:'Retry the same sale'})).toBeVisible();
 await page.getByRole('button',{name:'Retry the same sale'}).click();
 await expect(page.getByRole('status')).toHaveText('Sale confirmed.');
 const bodies=await page.evaluate(()=>window.__saleBodies);if(bodies.length!==2||bodies[0]!==bodies[1])throw Error('Sale retry changed the request');if(JSON.parse(bodies[0]).payment_method!=='digital'||JSON.parse(bodies[0]).items.length!==2)throw Error('Digital multi-item payment was not selected');
 await page.locator('.product').filter({hasText:'Fixture Soap'}).getByRole('button',{name:'Sell to a customer'}).click();await page.getByRole('button',{name:'Add to sale'}).click();
 await page.getByLabel('Payment method').selectOption('credit');await page.getByRole('button',{name:'Record sale'}).click();await expect(page.getByRole('status')).toHaveText('Enter a customer name for udhaar.');
 await page.getByLabel('Customer name').fill('Fixture Customer');await page.getByRole('button',{name:'Record sale'}).click();await expect(page.getByRole('status')).toHaveText('Sale confirmed.');
 const creditBody=JSON.parse((await page.evaluate(()=>window.__saleBodies)).at(-1));if(creditBody.payment_method!=='credit'||creditBody.customer_name!=='Fixture Customer')throw Error('Credit customer details incorrect');
 await page.getByRole('button',{name:'Back'}).click();await page.getByRole('button',{name:'Collect udhaar'}).click();
 await page.locator('.product').filter({hasText:'Fixture Customer'}).getByRole('button',{name:'Collect udhaar'}).click();await page.getByLabel('Amount received').fill('7.01');await page.getByRole('button',{name:'Record payment'}).click();await expect(page.getByRole('status')).toHaveText('Check the amount and balance due.');
 await page.getByLabel('Amount received').fill('2.50');await page.getByRole('button',{name:'Record payment'}).click();await expect(page.getByRole('button',{name:'Retry the same payment'})).toBeVisible();await page.getByRole('button',{name:'Retry the same payment'}).click();await expect(page.getByRole('status')).toHaveText('Payment confirmed.');
 const collectionBodies=await page.evaluate(()=>window.__collectionBodies);if(collectionBodies.length!==2||collectionBodies[0]!==collectionBodies[1])throw Error('Collection retry changed request');await expect(page.getByText(/Balance due: Rs 4.50/)).toBeVisible();
 await page.getByRole('button',{name:'Back'}).click();await page.getByRole('button',{name:'Record a daily expense'}).click();
 await page.getByLabel('What was the expense?').fill('Fixture rent');await page.getByLabel('Expense category').fill('Rent');await page.getByLabel('Amount').fill('125.50');
 await page.getByRole('button',{name:'Record expense'}).click();await expect(page.getByRole('status')).toHaveText('Expense confirmed.');
 await page.getByRole('button',{name:'Night mode'}).click();await expect(page.locator('main.dark')).toBeVisible();
 await page.getByRole('button',{name:'اردو'}).click();await expect(page.getByRole('button',{name:'سائن آؤٹ'})).toBeVisible();await expect(page.locator('html')).toHaveAttribute('lang','ur');await audit('Urdu night mode');
 await page.getByRole('button',{name:'سائن آؤٹ'}).click();await expect(page.getByLabel('ای میل پتہ')).toBeVisible();
 // A separate renderer session exercises the app's Tauri bridge call shape.
 // The Rust command and Windows WebView remain mocked here; native end-to-end is still required.
 const bridgePage=await context.newPage();
 await bridgePage.addInitScript(()=>{
   const id='123e4567-e89b-42d3-a456-426614174000';
   const item={id,name:'Fixture Rice',stock:'10.000',price:'5.00',version:null};
   const scope=`${id}:${id}`;
   window.fetch=()=>{throw Error('Renderer must use the native bridge');};
   window.__TAURI_INTERNALS__={invoke:async(command,args)=>{
     // Test-only synthetic stand-in for DPAPI; production code has no web storage fallback.
     if(command==='recovery_read'||command==='recovery_replace'){
       if(args.scope!==scope)throw Error('Unexpected recovery scope');
       const stored=sessionStorage.getItem('mockRecovery');
       if(command==='recovery_read')return stored;
       if(stored!==args.expected)return false;
       if(args.replacement===null)sessionStorage.removeItem('mockRecovery');else sessionStorage.setItem('mockRecovery',args.replacement);
       return true;
     }
     if(command!=='fixture_request')throw Error('Unexpected command');
     const request=args.request;
     const result=data=>({status:200,body:JSON.stringify(data)});
     if(request.url==='http://127.0.0.1:54321/auth/v1/token?grant_type=password'&&request.method==='POST'&&!request.authorization)return result({access_token:'header.payload.signature'});
     if(request.authorization!=='Bearer header.payload.signature')throw Error('Missing fixture authorization');
     if(request.url==='http://127.0.0.1:3000/api/native/v1/catalog'&&request.method==='GET')return result({user:id,shop:id,today:'2026-12-15',recovery_protocol:'scoped-v1',items:[item]});
     if(request.expectedScope!==scope)throw Error('Recovery bridge missed original scope');
     if(request.url==='http://127.0.0.1:3000/api/native/v1/recovery/sales'&&request.method==='POST'){
       if(JSON.parse(sessionStorage.getItem('mockRecovery')).body!==request.body)throw Error('Did not reserve before POST');
       if(sessionStorage.getItem('mockPosted'))throw Error('POST repeated a confirmed transaction');
       sessionStorage.setItem('mockPosted',request.body);
       throw Error('Synthetic lost response');
     }
     if(request.method==='GET'&&request.url.endsWith(`/recovery/${JSON.parse(sessionStorage.getItem('mockPosted')).request_id}`))return result({status:'confirmed',operation:'post_sale',data:{id}});
     throw Error('Unexpected bridge endpoint');
   }};
 });
 await bridgePage.goto(`http://127.0.0.1:${server.address().port}`);
 async function bridgeSignIn(){
   await bridgePage.getByLabel('Email address').fill('owner@verdant-fixture.test');await bridgePage.getByLabel('Password').fill('fixture');
   await bridgePage.getByRole('button',{name:'Sign in',exact:true}).click();await expect(bridgePage.getByRole('heading',{name:'What do you need to do?'})).toBeVisible();
 }
 await bridgeSignIn();
 await bridgePage.getByRole('button',{name:'Sell to a customer'}).click();await bridgePage.locator('.product').filter({hasText:'Fixture Rice'}).getByRole('button',{name:'Sell to a customer'}).click();
 await bridgePage.getByRole('button',{name:'Add to sale'}).click();await bridgePage.getByLabel('Payment method').selectOption('digital');await bridgePage.getByRole('button',{name:'Record sale'}).click();
 await expect(bridgePage.getByRole('button',{name:'Retry the saved transaction'})).toBeVisible();
 await expect(bridgePage.getByRole('button',{name:'Record sale'})).toBeDisabled();
 const sale=await bridgePage.evaluate(()=>JSON.parse(sessionStorage.getItem('mockPosted')));
 if(sale.payment_method!=='digital'||sale.items.length!==1)throw Error('Fixture bridge sale request mismatch');
 await bridgePage.reload();await bridgeSignIn();
 await expect(bridgePage.getByRole('button',{name:'Check saved transaction'})).toBeVisible();
 await bridgePage.getByRole('button',{name:'Retry the saved transaction'}).click();
 await expect(bridgePage.getByRole('button',{name:'Acknowledge receipt'})).toBeVisible();
 await bridgePage.reload();await bridgeSignIn();
 await expect(bridgePage.getByRole('button',{name:'Acknowledge receipt'})).toBeVisible();
 await bridgePage.getByRole('button',{name:'Acknowledge receipt'}).click();
 await expect(bridgePage.getByRole('heading',{name:'Transaction recovery'})).toHaveCount(0);
 await bridgePage.close();
 console.log('PASS: Windows screens, sales, collections, expenses, Urdu, night mode, automated accessibility, and mocked native bridge calls.');
 if(process.env.GITHUB_ACTIONS==='true' && process.env.RUNNER_OS==='Windows' && path.basename(__dirname)==='desktop'){
   // Only a disposable hosted runner installs the fixture app; never a user's PC.
   await browser.close();browser=null;
   const result=require('node:child_process').spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-File',path.join(__dirname,'verify-installer.ps1')],{cwd:__dirname,stdio:'inherit',timeout:25*60*1000});
   if(result.error || result.status!==0)throw Error('Fixture installer smoke failed.');
 }
 }finally{if(browser)await browser.close();server.close()}}
main().catch(e=>{console.error(e);process.exitCode=1});

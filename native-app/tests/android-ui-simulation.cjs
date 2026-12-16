// React DOM simulation of Android UI behavior; this does not replace a native device test.
const esbuild=require('esbuild');
const {chromium,expect}=require('@playwright/test');
const path=require('node:path'),fs=require('node:fs'),http=require('node:http');
const root=path.resolve(__dirname,'../android');
const stub=`import React from 'react';
export const View=({children})=><div>{children}</div>;
export const SafeAreaView=View;export const ScrollView=View;
export const Text=({children,accessibilityRole,accessibilityLiveRegion})=>React.createElement(accessibilityRole==='header'?'h2':'div',{'aria-live':accessibilityLiveRegion},children);
export const TextInput=({accessibilityLabel,value,onChangeText,secureTextEntry})=><input aria-label={accessibilityLabel} type={secureTextEntry?'password':'text'} value={value} onChange={e=>onChangeText(e.target.value)}/>;
export const Button=({title,onPress,accessibilityLabel,disabled})=><button aria-label={accessibilityLabel||title} onClick={onPress} disabled={disabled}>{title}</button>;
export const StyleSheet={create:x=>x};export const AppState={addEventListener:()=>({remove(){}})};`;
const entry=`import React from 'react';import {createRoot} from 'react-dom/client';import App from ${JSON.stringify(path.join(root,'App.jsx'))};
window.__sales=[];window.__attempts=[];const id='123e4567-e89b-42d3-a456-426614174000';
const products=[{id:'123e4567-e89b-42d3-a456-426614174001',name:'Fixture Empty Jar',stock:'0.000',price:'1.00'}, {id,name:'Fixture Rice',stock:'10.000',price:'5.00'}];
const out=x=>new Response(JSON.stringify(x),{status:200,headers:{'Content-Type':'application/json'}});
window.fetch=async(url,init={})=>{if(String(url).includes('/token?'))return out({access_token:'header.payload.signature'});if(String(url).endsWith('/catalog'))return out({user:id,shop:id,today:'2026-12-16',items:products});if(String(url).endsWith('/sales')){window.__sales.push(JSON.parse(init.body));return out({ok:true,data:{id}})}throw Error('Unexpected fixture request')};
createRoot(document.getElementById('root')).render(<App/>);`;
async function main(){const result=await esbuild.build({stdin:{contents:entry,resolveDir:root,loader:'jsx'},bundle:true,write:false,platform:'browser',format:'iife',plugins:[{name:'test-only-native',setup(build){build.onResolve({filter:/^(react-native|expo-crypto)$/},a=>({path:a.path,namespace:'stubs'}));build.onLoad({filter:/.*/,namespace:'stubs'},a=>({contents:a.path==='react-native'?stub:`export const randomUUID=()=>globalThis.crypto.randomUUID();`,loader:'jsx'}));build.onResolve({filter:/^react$/},()=>({path:require.resolve('react')}));}}]});
const js=result.outputFiles[0].text;const server=http.createServer((req,res)=>{if(req.url==='/app.js'){res.writeHead(200,{'Content-Type':'application/javascript'});return res.end(js)}res.writeHead(200,{'Content-Type':'text/html'});res.end('<div id="root"></div><script src="/app.js"></script>')});await new Promise(r=>server.listen(0,'127.0.0.1',r));let browser;
try{const scm=require('@sparticuz/chromium');const sc=scm.default||scm;browser=await chromium.launch({executablePath:await sc.executablePath(),args:sc.args.filter(a=>!['--single-process','--disable-web-security','--allow-running-insecure-content','--disable-site-isolation-trials'].includes(a))});const page=await browser.newPage();await page.goto(`http://127.0.0.1:${server.address().port}`);
await page.getByLabel('Email address').fill('owner@verdant-fixture.test');await page.getByLabel('Password').fill('fixture');await page.getByRole('button',{name:'Sign in',exact:true}).click();await page.getByRole('button',{name:'Sell to a customer',exact:true}).click();
await page.getByRole('button',{name:'Sell to a customer — Fixture Empty Jar'}).click();await page.getByRole('button',{name:'Add to sale'}).click();await expect(page.getByText('The quantity is greater than the available stock.').first()).toBeVisible();
await page.getByRole('button',{name:'Sell to a customer — Fixture Rice'}).click();await expect(page.getByLabel('Quantity: Fixture Rice')).toHaveValue('1');await page.getByRole('button',{name:'Add to sale'}).click();await expect(page.getByText('Total: Rs 5.00')).toBeVisible();await page.getByRole('button',{name:'Digital',exact:true}).click();await page.getByRole('button',{name:'Record sale'}).click();await expect(page.getByText('Sale confirmed.')).toBeVisible();const sales=await page.evaluate(()=>window.__sales);if(sales.length!==1||sales[0].items[0].product_id!=='123e4567-e89b-42d3-a456-426614174000'||sales[0].payment_method!=='digital')throw Error('Wrong product or payment in fixture sale');console.log('PASS: simulated Android screen rejects empty product and sells the specifically selected rice.');
}finally{if(browser)await browser.close();server.close()}}
main().catch(e=>{console.error(e);process.exitCode=1});

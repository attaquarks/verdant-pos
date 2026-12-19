// Process termination proof with disposable PLAINTEXT storage; not native security.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const worker=fileURLToPath(new URL('./recovery-process-fixture.mjs',import.meta.url));
test('a synthetic pending marker survives process termination and blocks until confirmation',()=>{
 const dir=mkdtempSync(join(tmpdir(),'verdant-recovery-fixture-'));
 const db=join(dir,'synthetic.sqlite');
 const run=phase=>spawnSync(process.execPath,[worker,db,phase],{encoding:'utf8',timeout:20000});
 try {
  const crashed=run('crash');assert.equal(crashed.signal,'SIGKILL');
  const unknown=run('unknown');assert.equal(unknown.status,0,unknown.stderr);
  assert.deepEqual(JSON.parse(unknown.stdout),{recovery:{status:'unknown',operation:'post_sale'},next:'blocked'});
  const confirmed=run('confirmed');assert.equal(confirmed.status,0,confirmed.stderr);
  assert.deepEqual(JSON.parse(confirmed.stdout),{recovery:{status:'confirmed',operation:'post_sale',receiptId:'123e4567-e89b-42d3-a456-426614174004'},next:'reserved'});
 }finally{rmSync(dir,{recursive:true,force:true});}
});

test('two separate processes cannot reserve the same synthetic shop simultaneously',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'verdant-recovery-race-'));
 const db=join(dir,'synthetic.sqlite');
 const init=spawnSync(process.execPath,[worker,db,'init'],{encoding:'utf8',timeout:20000});
 const launch=()=>new Promise((resolve,reject)=>{
  const child=spawn(process.execPath,[worker,db,'reserve'],{stdio:['ignore','pipe','pipe']});let out='',err='';
  child.stdout.on('data',data=>out+=data);child.stderr.on('data',data=>err+=data);
  child.on('error',reject);child.on('close',code=>code===0?resolve(JSON.parse(out)):reject(Error(`Fixture process failed (${code}): ${err}`)));
 });
 try{
  assert.equal(init.status,0,init.stderr);
  assert.deepEqual((await Promise.all([launch(),launch()])).sort(),['blocked','reserved']);
 }finally{rmSync(dir,{recursive:true,force:true});}
});

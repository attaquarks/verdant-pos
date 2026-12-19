// Disposable plaintext fixture adapter and worker, NEVER application storage.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRecoveryJournal } from '../shared/recovery-journal.js';
const [dbPath,phase]=process.argv.slice(2);
const python=fileURLToPath(new URL('./recovery-sqlite-fixture.py',import.meta.url));
const call=(op,args)=>JSON.parse(execFileSync('python3',[python,dbPath,op,JSON.stringify(args)],{encoding:'utf8',timeout:15000}));
const adapter={read:scope=>call('read',{scope}),reserve:(scope,marker)=>call('reserve',{scope,marker}),release:(scope,marker)=>call('release',{scope,marker})};
const identity={user:'123e4567-e89b-42d3-a456-426614174000',shop:'123e4567-e89b-42d3-a456-426614174001'};
const id='123e4567-e89b-42d3-a456-426614174002',receipt='123e4567-e89b-42d3-a456-426614174004';
const lookup=async()=>phase==='confirmed'?{status:'confirmed',operation:'post_sale',data:{id:receipt}}:{status:'unknown'};
const journal=createRecoveryJournal({identity,adapter,lookup});
if(phase==='init'){
 console.log(JSON.stringify(await journal.reconcile()));
}else if(phase==='reserve'){
 console.log(JSON.stringify(await journal.reserve(id,'post_sale')));
}else if(phase==='crash'){
 if(await journal.reserve(id,'post_sale')!=='reserved')throw Error('Fixture could not reserve');
 process.kill(process.pid,'SIGKILL');
}else if(phase==='unknown'){
 console.log(JSON.stringify({recovery:await journal.reconcile(),next:await journal.reserve('123e4567-e89b-42d3-a456-426614174003','record_expense')}));
}else if(phase==='confirmed'){
 console.log(JSON.stringify({recovery:await journal.reconcile(),next:await journal.reserve('123e4567-e89b-42d3-a456-426614174003','record_expense')}));
}else throw Error('Unsupported fixture phase');

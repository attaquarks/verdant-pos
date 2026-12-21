// Copy only reviewed platform-neutral source into the Expo build archive.
const fs=require('node:fs'); const path=require('node:path');
const base=path.resolve(__dirname,'..'); const dest=path.join(base,'android','shared');
fs.mkdirSync(dest,{recursive:true});
for(const name of ['verdant-client.js','durable-recovery.js','words.js','package.json']) {
  fs.copyFileSync(path.join(base,'shared',name),path.join(dest,name));
}
console.log('Copied the reviewed shared client into the Android test build.');

// Keep the Android package built by the approved free GitHub job aligned with the source app.
const fs=require('node:fs');
const path=require('node:path');
const root=path.resolve(__dirname,'../..');
const source=path.join(root,'native-app');
const target=path.join(root,'native-pilot/android');
const check=process.argv[2]==='--check';
const moduleFiles=['expo-module.config.json','android/build.gradle','android/src/main/AndroidManifest.xml','android/src/main/java/expo/modules/verdantrecovery/VerdantRecoveryModule.kt'];
const paths=[
  ...['App.jsx','protected-recovery.js',...moduleFiles.map(f=>'modules/verdant-recovery/'+f)].map(f=>[path.join('android',f),f]),
  ...['verdant-client.js','durable-recovery.js','words.js','package.json'].map(f=>['shared/'+f,'shared/'+f]),
];
for(const [from,to] of paths){
  const expected=fs.readFileSync(path.join(source,from));
  const out=path.join(target,to);
  if(check){if(!expected.equals(fs.readFileSync(out)))throw Error(`Outdated Android snapshot: ${to}`);}
  else{fs.mkdirSync(path.dirname(out),{recursive:true});fs.writeFileSync(out,expected);}
}
console.log('Android emulator snapshot matches source.');

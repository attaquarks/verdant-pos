// Disposable GitHub emulator build only. No fault-control UI or native module
// is copied into Expo builds, other workflows, the source app or production.
const fs=require('node:fs');
const path=require('node:path');
const project=__dirname;
const enabled=()=>process.env.GITHUB_ACTIONS==='true' &&
  process.env.GITHUB_REPOSITORY==='attaquarks/verdant-pos' &&
  process.env.GITHUB_REF==='refs/heads/pilot/native-cloud-20261212' &&
  process.env.GITHUB_WORKFLOW==='Verdant Android synthetic emulator';
function overlay(original){
  const marker='    {hidden&&catalog?<View';
  if(original.split(marker).length!==2)throw Error('Android fixture overlay anchor changed');
  return "import FixtureRecoveryFault from './fixture-recovery-fault.jsx';\n"+
    original.replace(marker,'    {!hidden&&catalog&&<FixtureRecoveryFault scope={`${catalog.user.toLowerCase()}:${catalog.shop.toLowerCase()}`} recoveryStatus={recovery.status}/>}\n'+marker);
}
function copyExact(src,dest){
  const s=fs.statSync(src);
  if(s.isDirectory()){
    if(!fs.existsSync(dest))fs.mkdirSync(dest,{recursive:true});
    if(!fs.statSync(dest).isDirectory())throw Error('Fixture test target is not a directory');
    for(const child of fs.readdirSync(src))copyExact(path.join(src,child),path.join(dest,child));
  } else if(fs.existsSync(dest)){
    if(!fs.readFileSync(src).equals(fs.readFileSync(dest)))throw Error('Existing fixture file differs; refusing to overwrite');
  } else fs.copyFileSync(src,dest,fs.constants.COPYFILE_EXCL);
}
module.exports=function withFixtureFaultControls(config){
  if(!enabled())return config;
  const app=path.join(project,'App.jsx');
  const original=fs.readFileSync(path.join(project,'../../native-app/android/App.jsx'),'utf8');
  const expected=overlay(original),current=fs.readFileSync(app,'utf8');
  if(current!==original && current!==expected)throw Error('Android snapshot differs; refusing fixture overlay');
  if(current===original)fs.writeFileSync(app,expected);
  copyExact(path.join(project,'test-fixtures/fixture-recovery-fault.jsx'),path.join(project,'fixture-recovery-fault.jsx'));
  copyExact(path.join(project,'test-fixtures/fixture-recovery-fault'),path.join(project,'modules/fixture-recovery-fault'));
  return config;
};
module.exports.enabled=enabled;
module.exports.overlay=overlay;

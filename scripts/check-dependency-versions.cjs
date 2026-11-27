'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
async function main(){
  assert.equal(process.versions.node.split('.')[0],'26','Node 26 is the only supported runtime');
  const lock=JSON.parse(fs.readFileSync(path.join(root,'package-lock.json'),'utf8'));
  const installed=new Map();
  for(const [p,m]of Object.entries(lock.packages)){
    if(!p.includes('node_modules/')||m.link||!m.version)continue;
    const name=p.slice(p.lastIndexOf('node_modules/')+13);
    if(name.startsWith('@solo-pool/'))continue;
    const versions=installed.get(name)||new Set();versions.add(m.version);installed.set(name,versions);
  }
  const violations=[];const entries=[];const names=[...installed.keys()];
  for(let i=0;i<names.length;i+=12){await Promise.all(names.slice(i,i+12).map(async name=>{
    const response=await fetch('https://registry.npmjs.org/'+encodeURIComponent(name)+'/latest',{signal:AbortSignal.timeout(30000)});
    if(!response.ok)throw new Error(name+': registry HTTP '+response.status);
    const info=await response.json();const versions=[...installed.get(name)];
    const forbidden=/^@angular\//.test(name)||/typescript[56]|ts-jest|ts-node/.test(name)||name==='@nestjs/cli'||name.startsWith('@typescript-eslint/');
    const valid=!forbidden&&versions.every(v=>v===info.version)&&!(name==='typescript'&&!info.version.startsWith('7.'));
    const item={name,versions,latest:info.version,valid,...(forbidden?{forbidden:true}:{})};entries.push(item);if(!valid)violations.push(item);
  }));}
  const report={queriedAt:new Date().toISOString(),node:process.version,status:violations.length?'failed':'passed',packageNames:entries.length,violations,packages:entries.sort((a,b)=>a.name.localeCompare(b.name))};
  const directory=path.join(root,'artifacts');fs.mkdirSync(directory,{recursive:true});fs.writeFileSync(path.join(directory,'dependency-version-audit.json'),JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({status:report.status,packageNames:report.packageNames,violations},null,2));
  assert.equal(violations.length,0,'The dependency tree must contain only latest stable packages and no old TypeScript compiler');
}
main().catch(e=>{console.error(e);process.exitCode=1;});

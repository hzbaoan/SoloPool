'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
function compile(config){
  assert.equal(process.versions.node.split('.')[0],'26','Build requires Node 26');
  const version=require('../node_modules/typescript/package.json').version;
  assert.equal(version.split('.')[0],'7','Build requires the native TypeScript 7 compiler');
  const result=spawnSync(process.execPath,[path.join(root,'node_modules/typescript/bin/tsc'),'-p',config],{cwd:root,windowsHide:true,stdio:'inherit'});
  if(result.error)throw result.error;if(result.status!==0)process.exit(result.status||1);
}
const kind=process.argv[2]||'server';
if(kind==='shared')compile('packages/shared/tsconfig.json');
else if(kind==='server'){
  compile('packages/shared/tsconfig.json');
  fs.rmSync(path.join(root,'dist'),{recursive:true,force:true});
  compile('tsconfig.build.json');
  fs.cpSync(path.join(root,'src/assets'),path.join(root,'dist/assets'),{recursive:true});
}else if(kind==='tests'){
  compile('packages/shared/tsconfig.json');
  fs.rmSync(path.join(root,'.test-dist'),{recursive:true,force:true});
  compile('tsconfig.test.json');
  fs.cpSync(path.join(root,'src/assets'),path.join(root,'.test-dist/src/assets'),{recursive:true});
}else throw new Error('Unknown build kind: '+kind);

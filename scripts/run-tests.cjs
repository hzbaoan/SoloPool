'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const files=[];
function visit(p){for(const item of fs.readdirSync(p,{withFileTypes:true})){const f=path.join(p,item.name);if(item.isDirectory())visit(f);else if(/\.(spec|e2e-spec)\.js$/.test(item.name))files.push(f);}}
visit(path.join(root,'.test-dist/src'));visit(path.join(root,'.test-dist/test'));
if(!files.length)throw new Error('No compiled regression tests found');
const result=spawnSync(process.execPath,['--require',path.join(root,'test/helpers/native-test-kit.cjs'),'--test','--test-concurrency=1',...files.sort()],{cwd:root,windowsHide:true,stdio:'inherit'});
if(result.error)throw result.error;process.exitCode=result.status||0;

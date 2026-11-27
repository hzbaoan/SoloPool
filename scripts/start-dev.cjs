'use strict';
const {spawnSync}=require('node:child_process');
const result=spawnSync(process.execPath,['scripts/build.cjs','server'],{stdio:'inherit',windowsHide:true});
if(result.status!==0)process.exit(result.status||1);
require('../dist/main.js');

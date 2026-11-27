'use strict';
const {spawn}=require('node:child_process');
const path=require('node:path');
const {findNpmCli}=require('./npm-cli.cjs');
const children=[spawn(process.execPath,['--watch','scripts/start-dev.cjs'],{stdio:'inherit',windowsHide:true}),spawn(process.execPath,[findNpmCli(),'run','dev:ui'],{stdio:'inherit',windowsHide:true})];
let stopping=false;function stop(){if(stopping)return;stopping=true;for(const p of children)p.kill();}
for(const signal of ['SIGINT','SIGTERM'])process.on(signal,stop);
for(const p of children)p.once('exit',code=>{if(!stopping){stop();process.exitCode=code||0;}});

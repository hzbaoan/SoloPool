'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawnSync}=require('node:child_process');
function verifyCompiledSource(versionRoot,configName='tsconfig.build.json'){
  assert.equal(process.versions.node.split('.')[0],'26','Verification requires Node 26');
  const config=path.resolve(versionRoot,configName),temporary=fs.mkdtempSync(path.join(os.tmpdir(),'solo-ts7-verify-'));
  const compiler=path.resolve(__dirname,'../node_modules/typescript/bin/tsc');
  try{
    const result=spawnSync(process.execPath,[compiler,'-p',config,'--outDir',temporary,'--incremental','false','--noEmit','false'],{cwd:path.resolve(versionRoot),windowsHide:true,encoding:'utf8',timeout:120000,maxBuffer:8*1024*1024});
    if(result.error)throw result.error;
    assert.equal(result.status,0,'Native TypeScript 7 verification failed: '+result.stdout+result.stderr);
    let compared=0;
    function walk(directory){for(const item of fs.readdirSync(directory,{withFileTypes:true})){const emitted=path.join(directory,item.name);if(item.isDirectory())walk(emitted);else if(item.name.endsWith('.js')){
      const expected=path.join(versionRoot,'dist',path.relative(temporary,emitted));
      assert(fs.existsSync(expected),'Compiled output missing: '+expected);
      assert.equal(fs.readFileSync(expected,'utf8'),fs.readFileSync(emitted,'utf8'),'Compiled output does not match source: '+expected);compared++;
    }}}
    walk(temporary);assert(compared>0,'No JavaScript checked');
    return{method:'native-typescript7-cli-temporary-emit-byte-comparison',config:configName,comparedJavaScriptFiles:compared,diagnosticsErrors:0,writesToComparedTree:false,temporaryOutput:true};
  }finally{assert(path.dirname(temporary)===os.tmpdir()&&path.basename(temporary).startsWith('solo-ts7-verify-'));fs.rmSync(temporary,{recursive:true,force:true});}
}
module.exports={verifyCompiledSource};

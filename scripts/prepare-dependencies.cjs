'use strict';
// A versioned import-path rewrite, not an older cryptographic implementation.
// Noble 2 uses explicit .js exports; BitcoinJS 7 still names Noble 1 subpaths.
const fs=require('node:fs');
const path=require('node:path');
const root=path.resolve(__dirname,'../node_modules');
const mappings={'@noble/hashes/sha256':'@noble/hashes/sha2.js','@noble/hashes/sha512':'@noble/hashes/sha2.js','@noble/hashes/sha1':'@noble/hashes/legacy.js','@noble/hashes/ripemd160':'@noble/hashes/legacy.js','@noble/hashes/utils':'@noble/hashes/utils.js'};
const files=[];
function walk(p){if(!fs.existsSync(p))return;for(const d of fs.readdirSync(p,{withFileTypes:true})){const f=path.join(p,d.name);if(d.isDirectory())walk(f);else if(/\.(c?js|mjs)$/.test(d.name))files.push(f);}}
for(const p of ['bitcoinjs-lib/src','bs58check/src'])walk(path.join(root,p));
let changed=0;
for(const file of files){const before=fs.readFileSync(file,'utf8');let after=before;for(const [from,to]of Object.entries(mappings)){after=after.replaceAll('"'+from+'"','"'+to+'"').replaceAll("'"+from+"'","'"+to+"'");}if(after!==before){fs.writeFileSync(file,after);changed++;}}
const routeDetector=path.join(root,'@nestjs/core/router/route-conflict-detector.js');
if(fs.existsSync(routeDetector)){
  const before=fs.readFileSync(routeDetector,'utf8');
  // path-to-regexp 9 exposes TokenData as a structural type, not a runtime class.
  const after=before.replace('stringify, TokenData,','stringify,').replaceAll('new TokenData(tokens)','{ tokens }').replaceAll('new TokenData(variant)','{ tokens: variant }');
  if(after!==before){fs.writeFileSync(routeDetector,after);changed++;}
}
console.log(JSON.stringify({latestDependencyImportRewrite:true,filesChanged:changed}));

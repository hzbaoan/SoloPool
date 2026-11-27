'use strict';
const assert=require('node:assert/strict');
function bytes(value){return Buffer.isBuffer(value)?value:Buffer.from(value);}
function satoshis(value){const number=Number(value);assert(Number.isSafeInteger(number)&&number>=0,'Satoshi amount exceeds the JSON integer contract');assert.equal(BigInt(number),BigInt(value),'Satoshi conversion lost precision');return number;}
module.exports={bytes,satoshis};

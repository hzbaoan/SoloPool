'use strict';
// Migration-only assertion vocabulary for the retained regression cases.
// Execution, test isolation and failure reporting are owned by node:test.
const assert=require('node:assert/strict');
const {isDeepStrictEqual,inspect,format}=require('node:util');
const native=require('node:test');
assert.equal(process.versions.node.split('.')[0],'26','Regression tests require Node 26');
const {createRequire}=require('node:module');
const asymmetric=Symbol('asymmetric assertion');
const mocks=new Set();const restorers=new Set();
function match(actual,expected){
  if(expected&&expected[asymmetric])return expected.check(actual);
  if(actual instanceof Uint8Array&&expected instanceof Uint8Array)return Buffer.from(actual).equals(Buffer.from(expected));
  if(Array.isArray(expected))return Array.isArray(actual)&&actual.length===expected.length&&expected.every((x,i)=>match(actual[i],x));
  if(expected&&typeof expected==='object'&&Object.getPrototypeOf(expected)===Object.prototype){
    if(!actual||typeof actual!=='object')return false;
    const keys=Object.keys(expected);if(keys.length!==Object.keys(actual).length)return false;
    return keys.every(k=>Object.hasOwn(actual,k)&&match(actual[k],expected[k]));
  }
  return isDeepStrictEqual(actual,expected);
}
function partial(actual,expected){
  if(expected&&expected[asymmetric])return expected.check(actual);
  if(Array.isArray(expected))return Array.isArray(actual)&&actual.length===expected.length&&expected.every((x,i)=>partial(actual[i],x));
  if(expected&&typeof expected==='object')return actual!=null&&Object.keys(expected).every(k=>Object.hasOwn(actual,k)&&partial(actual[k],expected[k]));
  return match(actual,expected);
}
function matcher(check,label){return {[asymmetric]:true,check,toString:()=>label};}
function calls(fn){assert(fn&&fn.mock&&Array.isArray(fn.mock.calls),'Expected a recorded mock function');return fn.mock.calls;}
function assertions(actual,negated=false){
  const verify=(ok,name,expected)=>assert(negated?!ok:ok,`${negated?'not ':''}${name}\nactual: ${inspect(actual,{depth:4})}\nexpected: ${inspect(expected,{depth:4})}`);
  const api={
    toBe:v=>verify(Object.is(actual,v),'toBe',v),
    toEqual:v=>verify(match(actual,v),'toEqual',v),
    toStrictEqual:v=>verify(match(actual,v),'toStrictEqual',v),
    toMatchObject:v=>verify(partial(actual,v),'toMatchObject',v),
    toHaveLength:v=>verify(actual!=null&&actual.length===v,'toHaveLength',v),
    toBeNull:()=>verify(actual===null,'toBeNull',null),
    toBeUndefined:()=>verify(actual===undefined,'toBeUndefined',undefined),
    toBeDefined:()=>verify(actual!==undefined,'toBeDefined','defined'),
    toBeTruthy:()=>verify(Boolean(actual),'toBeTruthy',true),
    toBeFalsy:()=>verify(!actual,'toBeFalsy',false),
    toBeNaN:()=>verify(Number.isNaN(actual),'toBeNaN',NaN),
    toBeInstanceOf:v=>verify(actual instanceof v,'toBeInstanceOf',v),
    toContain:v=>verify(actual!=null&&actual.includes(v),'toContain',v),
    toContainEqual:v=>verify(Array.isArray(actual)&&actual.some(x=>match(x,v)),'toContainEqual',v),
    toMatch:v=>verify(typeof actual==='string'&&(v instanceof RegExp?v.test(actual):actual.includes(v)),'toMatch',v),
    toBeGreaterThan:v=>verify(actual>v,'toBeGreaterThan',v),
    toBeGreaterThanOrEqual:v=>verify(actual>=v,'toBeGreaterThanOrEqual',v),
    toBeLessThan:v=>verify(actual<v,'toBeLessThan',v),
    toBeLessThanOrEqual:v=>verify(actual<=v,'toBeLessThanOrEqual',v),
    toBeCloseTo:(v,digits=2)=>verify(Number.isFinite(actual)&&Math.abs(actual-v)<Math.pow(10,-digits)/2,'toBeCloseTo',v),
    toHaveBeenCalled:()=>verify(calls(actual).length>0,'toHaveBeenCalled',true),
    toHaveBeenCalledTimes:n=>verify(calls(actual).length===n,'toHaveBeenCalledTimes',n),
    toHaveBeenCalledWith:(...v)=>verify(calls(actual).some(args=>match(args,v)),'toHaveBeenCalledWith',v),
    toHaveBeenLastCalledWith:(...v)=>verify(match(calls(actual).at(-1),v),'toHaveBeenLastCalledWith',v),
    toHaveBeenNthCalledWith:(n,...v)=>verify(match(calls(actual)[n-1],v),'toHaveBeenNthCalledWith',v),
    toThrow:v=>{
      let thrown=false,error;
      if(typeof actual==='function'){try{actual();}catch(e){thrown=true;error=e;}}else if(actual instanceof Error){thrown=true;error=actual;}
      const ok=thrown&&(v===undefined||v instanceof RegExp&&v.test(String(error?.message??error))||typeof v==='string'&&String(error?.message??error).includes(v)||typeof v==='function'&&error instanceof v||v instanceof Error&&error?.message===v.message);
      verify(ok,'toThrow',v);
    },
  };
  Object.defineProperty(api,'not',{get:()=>assertions(actual,!negated)});
  for(const [name,rejection]of [['resolves',false],['rejects',true]])Object.defineProperty(api,name,{get:()=>new Proxy({}, {get:(_,method)=>{
    if(method==='not')return new Proxy({}, {get:(_x,m)=>(...args)=>Promise.resolve(actual).then(value=>{assert(!rejection,'Expected rejection');return assertions(value,!negated)[m](...args);},error=>{assert(rejection,'Expected resolution');return assertions(error,!negated)[m](...args);})});
    return (...args)=>Promise.resolve(actual).then(value=>{assert(!rejection,'Expected promise to reject');return assertions(value,negated)[method](...args);},error=>{assert(rejection,'Expected promise to resolve');return assertions(error,negated)[method](...args);});
  }})});
  return api;
}
const expect=Object.assign(assertions,{
  any:ctor=>matcher(v=>ctor===String?typeof v==='string'||v instanceof String:ctor===Number?typeof v==='number'||v instanceof Number:ctor===Boolean?typeof v==='boolean':ctor===Function?typeof v==='function':ctor===Object?v!==null&&(typeof v==='object'||typeof v==='function'):v instanceof ctor,'any'),
  anything:()=>matcher(v=>v!==undefined&&v!==null,'anything'),
  objectContaining:v=>matcher(a=>partial(a,v),'objectContaining'),
  arrayContaining:v=>matcher(a=>Array.isArray(a)&&v.every(x=>a.some(y=>match(y,x))),'arrayContaining'),
  stringContaining:v=>matcher(a=>typeof a==='string'&&a.includes(v),'stringContaining'),
  stringMatching:v=>matcher(a=>typeof a==='string'&&(v instanceof RegExp?v:new RegExp(v)).test(a),'stringMatching'),
});
function fn(initial){
  let implementation=initial;let once=[];
  const recorded=function(...args){
    recorded.mock.calls.push(args);recorded.mock.contexts.push(this);recorded.mock.instances.push(this);
    const impl=once.length?once.shift():implementation;
    try{const value=impl?.apply(this,args);recorded.mock.results.push({type:'return',value});return value;}catch(value){recorded.mock.results.push({type:'throw',value});throw value;}
  };
  recorded.mock={calls:[],contexts:[],instances:[],results:[]};
  recorded.mockImplementation=v=>{implementation=v;return recorded;};
  recorded.mockImplementationOnce=v=>{once.push(v);return recorded;};
  recorded.mockReturnValue=v=>recorded.mockImplementation(()=>v);
  recorded.mockReturnValueOnce=v=>recorded.mockImplementationOnce(()=>v);
  recorded.mockResolvedValue=v=>recorded.mockImplementation(()=>Promise.resolve(v));
  recorded.mockResolvedValueOnce=v=>recorded.mockImplementationOnce(()=>Promise.resolve(v));
  recorded.mockRejectedValue=v=>recorded.mockImplementation(()=>Promise.reject(v));
  recorded.mockRejectedValueOnce=v=>recorded.mockImplementationOnce(()=>Promise.reject(v));
  recorded.mockClear=()=>{for(const k of Object.keys(recorded.mock))recorded.mock[k]=[];return recorded;};
  recorded.mockReset=()=>{recorded.mockClear();once=[];implementation=undefined;return recorded;};
  recorded.mockRestore=()=>recorded.mockReset();
  recorded.getMockName=()=> 'nativeRecordedFunction';recorded.getMockImplementation=()=>implementation;mocks.add(recorded);return recorded;
}
const real={Date:global.Date,performance:global.performance,setTimeout:global.setTimeout,clearTimeout:global.clearTimeout,setInterval:global.setInterval,clearInterval:global.clearInterval,setImmediate:global.setImmediate,clearImmediate:global.clearImmediate};
let clock;
function useRealTimers(){
  if(clock){for(const k of Object.keys(real))global[k]=real[k];clock=undefined;}
  return jest;
}
function useFakeTimers(options={}){
  useRealTimers();clock={now:Number(options.now??real.Date.now()),nextId:1,scheduled:new Map()};
  function schedule(callback,delay,interval,args){
    const state=clock;const ms=Math.max(1,Number(delay)||0);const id=state.nextId++;
    const handle={id,ref(){return this;},unref(){return this;},hasRef(){return false;},refresh(){const t=state.scheduled.get(id);if(t)t.at=state.now+ms;return this;},[Symbol.toPrimitive](){return id;}};
    state.scheduled.set(id,{id,handle,at:state.now+ms,callback,args,interval:interval?ms:0});return handle;
  }
  function remove(handle){clock?.scheduled.delete(typeof handle==='object'?handle?.id:Number(handle));}
  global.setTimeout=(f,ms,...args)=>schedule(f,ms,false,args);
  global.setInterval=(f,ms,...args)=>schedule(f,ms,true,args);
  global.clearTimeout=remove;global.clearInterval=remove;
  const OriginalDate=real.Date;
  function FakeDate(...args){if(!new.target)return new OriginalDate(clock.now).toString();return Reflect.construct(OriginalDate,args.length?args:[clock.now],new.target);}
  Object.setPrototypeOf(FakeDate,OriginalDate);FakeDate.prototype=OriginalDate.prototype;FakeDate.now=()=>clock.now;
  const started=clock.now;
  global.performance=new Proxy(real.performance,{get:(target,key)=>key==='now'?()=>clock.now-started:typeof target[key]==='function'?target[key].bind(target):Reflect.get(target,key,target)});
  global.Date=FakeDate;return jest;
}
function nextTimer(end){return [...clock.scheduled.values()].filter(t=>t.at<=end).sort((a,b)=>a.at-b.at||a.id-b.id)[0];}
function fire(timer){clock.now=timer.at;if(timer.interval)timer.at+=timer.interval;else clock.scheduled.delete(timer.id);timer.callback(...timer.args);}
function advanceTimersByTime(ms){assert(clock,'Fake timers not enabled');const end=clock.now+ms;let timer,n=0;while((timer=nextTimer(end))){assert(++n<100000,'Unbounded timer loop');fire(timer);}clock.now=end;}
async function advanceTimersByTimeAsync(ms){
  assert(clock,'Fake timers not enabled');const end=clock.now+ms;let timer,n=0;
  for(let i=0;i<8;i++)await Promise.resolve();
  while((timer=nextTimer(end))){assert(++n<100000,'Unbounded timer loop');fire(timer);for(let i=0;i<16;i++)await Promise.resolve();await new Promise(real.setImmediate);}
  clock.now=end;for(let i=0;i<16;i++)await Promise.resolve();
}
const jest={fn,spyOn:(object,key)=>{
  const descriptor=Object.getOwnPropertyDescriptor(object,key);const original=object[key];assert.equal(typeof original,'function','spyOn requires a function');
  const spy=fn(function(...args){return original.apply(this,args);});
  Object.defineProperty(object,key,{configurable:true,writable:true,enumerable:descriptor?.enumerable??true,value:spy});
  const restore=()=>{if(descriptor)Object.defineProperty(object,key,descriptor);else delete object[key];restorers.delete(restore);};
  spy.mockRestore=restore;restorers.add(restore);return spy;
},restoreAllMocks:()=>{for(const restore of [...restorers])restore();},clearAllMocks:()=>{for(const m of mocks)m.mockClear();},resetAllMocks:()=>{for(const m of mocks)m.mockReset();},
useFakeTimers,useRealTimers,advanceTimersByTime,advanceTimersByTimeAsync,getTimerCount:()=>clock?.scheduled.size??0,
setSystemTime:value=>{assert(clock,'Fake timers not enabled');const now=Number(value),delta=now-clock.now;clock.now=now;for(const t of clock.scheduled.values())t.at+=delta;},
mock:(name,factory)=>{const local=createRequire(__filename);const resolved=local.resolve(name);require.cache[resolved]={id:resolved,filename:resolved,loaded:true,exports:factory()};},
};
function suiteName(pattern,args){let i=0;const named=args[0];return pattern.replace(/%[sdipfj]|\$\w+/g,s=>s[0]==='$'?String(named?.[s.slice(1)]):s==='%p'?inspect(args[i++]):format(s,args[i++]));}
function testWrapper(method){
  const run=(name,callback,timeout)=>method(name,{timeout:timeout||15000},()=>callback());
  run.each=rows=>(name,callback,timeout)=>{for(const row of rows){const args=Array.isArray(row)?row:[row];run(suiteName(name,args),()=>callback(...args),timeout);}};
  run.skip=(name,callback)=>native.it.skip(name,callback);run.only=(name,callback)=>native.it.only(name,callback);return run;
}
const it=testWrapper(native.it);
Object.assign(global,{expect,jest,describe:native.describe,it,test:it,beforeEach:native.beforeEach,afterEach:native.afterEach,beforeAll:native.before,afterAll:native.after});
module.exports={expect,jest,match,partial,useRealTimers};

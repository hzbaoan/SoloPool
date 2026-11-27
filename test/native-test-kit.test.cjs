const assert=require('node:assert/strict');
const {test}=require('node:test');
const {expect:check,jest:recording}=require('./helpers/native-test-kit.cjs');
test('ported assertion vocabulary rejects incorrect values, shapes, calls, exceptions and promises',async()=>{
  const negative=[()=>check(1).toBe(2),()=>check(1).not.toBe(1),()=>check({a:1}).toEqual({a:2}),()=>check({a:1}).toMatchObject({a:2}),()=>check([]).toHaveLength(1),()=>check('abc').toContain('x'),()=>check(1).toBeGreaterThan(2),()=>check(1).toBeLessThan(0),()=>check(2).toBeCloseTo(3),()=>check(()=>{}).toThrow(),()=>check(()=>{throw new Error('x');}).toThrow('y'),()=>check(recording.fn()).toHaveBeenCalled(),()=>check({a:'x'}).toEqual(check.objectContaining({a:check.any(Number)}))];
  for(const fail of negative)assert.throws(fail,assert.AssertionError);
  check(Buffer.from([1,2])).toEqual(new Uint8Array([1,2]));
  assert.throws(()=>check(Buffer.from([1,2])).toEqual(new Uint8Array([1,3])));
  await assert.rejects(()=>check(Promise.resolve(1)).rejects.toThrow());
  await assert.rejects(()=>check(Promise.reject(new Error('x'))).resolves.toBe(1));
  await assert.rejects(()=>check(Promise.reject(new Error('x'))).rejects.toThrow('wrong'));
});
test('ported mocks preserve calls, this, once ordering, return values and thrown exceptions',async()=>{
  const f=recording.fn(v=>v+1).mockReturnValueOnce(10).mockRejectedValueOnce(new Error('bad'));
  assert.equal(f(3),10);await assert.rejects(f(4),/bad/);assert.equal(f(5),6);
  check(f).toHaveBeenCalledTimes(3);check(f).toHaveBeenLastCalledWith(5);
  assert.throws(()=>check(f).toHaveBeenCalledWith(8));
  f.mockClear();check(f).not.toHaveBeenCalled();
});
test('ported fake clock orders callbacks, drains asynchronous work, cancels timers and restores the real clock',async()=>{
  const DateBefore=Date;recording.useFakeTimers({now:1000});const seen=[];
  setTimeout(()=>seen.push(Date.now()),20);const stopped=setTimeout(()=>seen.push('wrong'),10);clearTimeout(stopped);
  setTimeout(async()=>{await Promise.resolve();seen.push(Date.now());setTimeout(()=>seen.push(Date.now()),5);},5);
  await recording.advanceTimersByTimeAsync(20);assert.deepEqual(seen,[1005,1010,1020]);assert.equal(recording.getTimerCount(),0);
  recording.useRealTimers();assert.equal(Date,DateBefore);
});

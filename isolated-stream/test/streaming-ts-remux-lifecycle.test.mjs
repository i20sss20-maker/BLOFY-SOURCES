import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createStreamingTsRemux} from '../src/streaming-ts-remux.mjs';

function fixture(){
 const child=new EventEmitter();
 child.stdin=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();
 let callback,kills=0;
 child.stdin.write=(_chunk,cb)=>{callback=cb;return false};
 child.stdin.end=()=>{};
 child.kill=signal=>{kills++;queueMicrotask(()=>child.emit('close',null,signal));return true};
 const worker=createStreamingTsRemux({spawnImpl:()=>child});
 return {child,worker,late:()=>callback?.(),kills:()=>kills};
}
for(const mode of ['stop','exit','spawn-error']){
 test('remux pending write settles promptly on '+mode,{timeout:1500},async()=>{
  const f=fixture();
  const pending=f.worker.write(Buffer.alloc(188));
  const rejected=assert.rejects(pending,/remux_write_failed/);
  if(mode==='stop')void f.worker.stop();
  else if(mode==='exit')f.child.emit('close',1,null);
  else {f.child.emit('error',Error('private error'));f.child.emit('close',-2,null);}
  await rejected;
  const result=await f.worker.completed;
  f.late();
  await assert.rejects(f.worker.write(Buffer.alloc(188)),/remux_not_writable/);
  assert.equal(result.spawnFailed,mode==='spawn-error');
  assert.equal(f.kills(),mode==='stop'?1:0);
  assert.ok(!JSON.stringify(result).includes('private error'));
 });
}
test('successful remux writes remain sequential and stop is idempotent',async()=>{
 const f=fixture();
 const p=f.worker.write(Buffer.alloc(188));
 await assert.rejects(f.worker.write(Buffer.alloc(188)),/remux_not_writable/);
 f.late();await p;
 const q=f.worker.write(Buffer.alloc(188));f.late();await q;
 await Promise.all([f.worker.stop(),f.worker.stop()]);
 assert.equal(f.kills(),1);
});

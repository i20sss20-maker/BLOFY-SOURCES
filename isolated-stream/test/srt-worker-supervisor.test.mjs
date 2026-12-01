import test from 'node:test';
import assert from 'node:assert/strict';
import {createOriginEdgeGrants} from '../src/origin-edge-grants.mjs';
import {createSrtSessionRegistry} from '../src/srt-session-registry.mjs';
import {createSrtWorkerSupervisor} from '../src/srt-worker-supervisor.mjs';
function harness(factory){
 let mode='active',epoch=7,now=10000;
 const owner=()=>({mode,epoch,engineId:'hostbrr',observedAt:now});
 const grants=createOriginEdgeGrants({secret:Buffer.alloc(32,7),engines:['hostbrr','linode'],clock:()=>now});
 const registry=createSrtSessionRegistry({localOrigin:'hostbrr',grants,readOwner:async()=>owner(),clock:()=>now,maxSessions:1});
 const supervisor=createSrtWorkerSupervisor({registry,createWorker:factory,pollMs:1000});
 const reserve=()=>registry.reserve({authenticatedEdge:'linode',content:'channel_42',
  grant:grants.issue({owner:owner(),edge:'linode',content:'channel_42'}),latencyMs:400});
 return {registry,supervisor,reserve,flip:()=>{mode='draining';epoch++}};
}
const tick=()=>new Promise(r=>setImmediate(r));
test('V6.3 supervisor stops revoked worker and holds slot until native closure',async()=>{
 let resolve,stops=0,seen;
 const h=harness(session=>{seen=session;return {stop(){stops++},completed:new Promise(r=>{resolve=r})}});
 try{
  const a=await h.reserve();
  const started=await h.supervisor.start({sessionId:a.sessionId,authenticatedEdge:'linode'});
  assert.deepEqual(started,{sessionId:a.sessionId,epoch:7});
  assert.equal(seen.passphrase,a.passphrase);
  h.flip();await h.supervisor.poll();
  assert.equal(stops,1);assert.equal(seen.signal.aborted,true);
  assert.equal(h.supervisor.stats().registry.retiring,1);
  h.supervisor.close();assert.equal(stops,1);
  assert.equal(h.supervisor.stats().registry.occupied,1);
  resolve();await tick();assert.equal(h.supervisor.stats().registry.occupied,0);
 }finally{h.supervisor.close()}
});
test('V6.3 ambiguous worker failure never authorizes replacement',async()=>{
 let reject;
 const h=harness(()=>({stop(){},completed:new Promise((_,r)=>{reject=r})}));
 try{
  const a=await h.reserve();await h.supervisor.start({sessionId:a.sessionId,authenticatedEdge:'linode'});
  reject(Error('unknown native close'));await tick();
  assert.equal(h.supervisor.stats().uncertainClosures,1);
  assert.equal(h.supervisor.stats().registry.retiring,1);
  assert.equal(await h.reserve(),null);
 }finally{h.supervisor.close()}
});
test('V6.3 ambiguous synchronous factory failure also quarantines slot',async()=>{
 const h=harness(()=>{throw Error('unknown spawn outcome')});
 try{
  const a=await h.reserve();
  assert.equal(await h.supervisor.start({sessionId:a.sessionId,authenticatedEdge:'linode'}),null);
  assert.equal(h.supervisor.stats().registry.retiring,1);
  assert.equal(await h.reserve(),null);
 }finally{h.supervisor.close()}
});

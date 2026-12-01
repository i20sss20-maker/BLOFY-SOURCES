import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createOriginEdgeGrants} from '../src/origin-edge-grants.mjs';
import {createSrtSessionRegistry} from '../src/srt-session-registry.mjs';
import {createSrtWorkerSupervisor} from '../src/srt-worker-supervisor.mjs';
import {createSrtNegotiationHandler} from '../src/srt-negotiation-handler.mjs';
async function harness(run,{revokeDuringBind=false}={}){
 const edge='linode',key='p'.repeat(40),owner=()=>({mode:'active',engineId:'hostbrr',epoch:7,observedAt:Date.now()});
 const grants=createOriginEdgeGrants({secret:Buffer.alloc(32,7),engines:['hostbrr',edge]});
 const registry=createSrtSessionRegistry({localOrigin:'hostbrr',grants,readOwner:async()=>owner()});
 let worker,seen,stops=0;
 const supervisor=createSrtWorkerSupervisor({registry,createWorker:s=>{
  seen=s;let resolve;const completed=new Promise(r=>{resolve=r});
  worker={stop(){stops++;resolve()},completed};return worker
 }});
 const h=createSrtNegotiationHandler({edge,peerSecret:key,registry,supervisor,getBound:async()=>{if(revokeDuringBind)registry.requestStop(seen.sessionId);return 12345}});
 const server=http.createServer((req,res)=>void h.handle(req,res));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const url='http://127.0.0.1:'+server.address().port+'/internal/v6/srt-session/';
 const grant=grants.issue({owner:owner(),edge,content:'channel_42'});
 const request=(path='channel_42',method='POST',auth=key)=>fetch(url+path,{method,headers:{
  authorization:'Bearer '+auth,'x-blofy-edge-id':edge,'x-blofy-edge-grant':grant,'x-blofy-srt-latency-ms':'400'}});
 try{await run({request,registry,grant,seen:()=>seen,stops:()=>stops})}
 finally{h.close();server.closeAllConnections();await new Promise(r=>server.close(r))}
}
test('V6.3 authenticated negotiation binds grant to worker and returns no-store session',async()=>{
 await harness(async h=>{
  const denied=await h.request('channel_42','POST','wrong');assert.equal(denied.status,403);await denied.text();
  const mismatch=await h.request('other');assert.equal(mismatch.status,503);await mismatch.text();
  assert.equal(h.registry.stats().occupied,0);
  const ok=await h.request();assert.equal(ok.status,200);assert.equal(ok.headers.get('cache-control'),'no-store');
  const s=await ok.json();assert.equal(s.port,12345);assert.equal(s.epoch,7);assert.equal(h.seen().grant,h.grant);
  assert.equal(h.seen().passphrase,s.passphrase);
  const duplicate=await h.request();assert.equal(duplicate.status,503);await duplicate.text();
  const stopped=await h.request(s.sessionId,'DELETE');assert.equal(stopped.status,202);
  assert.deepEqual(await stopped.json(),{ok:true,closureConfirmed:false});assert.equal(h.stops(),1);
 });
});

test('V6 SRT negotiation never issues a key after a worker was retired during bind',async()=>{
 await harness(async h=>{
  const reply=await h.request();assert.equal(reply.status,503);
  assert.deepEqual(await reply.json(),{ok:false});
  assert.equal(h.stops(),1);
 },{revokeDuringBind:true});
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createOriginEdgeGrants} from '../src/origin-edge-grants.mjs';
import {createOriginEdgeMediaHandler} from '../src/origin-edge-media.mjs';
import {createRelayBroker} from '../src/relay-broker.mjs';
const localOrigin='engine-02',edge='engine-01',key='edge-auth-test-012345678901234567890123456789';
const ts=Buffer.alloc(188*3,0x31);for(let i=0;i<ts.length;i+=188)ts[i]=0x47;
const row={sourceUrl:'https://licensed.example/live/channel.ts',
 licensedSourceId:'12345678-1234-4234-8234-123456789abc',providerMaxConcurrentFeeds:1};
async function until(fn){const start=Date.now();while(Date.now()-start<4000){
 if(fn())return;await new Promise(r=>setTimeout(r,10))}throw Error('edge_test_timeout')}
async function harness(run,options={}){
 let epoch=7,mode='active',gets=0,resolves=0,controller;
 const owner=()=>({engineId:localOrigin,epoch,mode,observedAt:Date.now()});
 const grants=createOriginEdgeGrants({secret:Buffer.alloc(32,17),engines:[localOrigin,edge]});
 const broker=createRelayBroker({sharedToken:'broker-test-token-012345678901234567890123456789',
 sharedLiveEnabled:true,runtimeLeaseEnv:{},allowIngress:async()=>true,
 acquireIngressHold:async()=>({ok:true,close:async()=>true}),
 lookup:async()=>[{address:'8.8.8.8',family:4}],
 fetchImpl:async()=>{gets++;return new Response(new ReadableStream({start(c){
  controller=c;c.enqueue(new Uint8Array(ts));
 }}),{headers:{'content-type':'video/mp2t'}})}});
 const handler=createOriginEdgeMediaHandler({localOrigin,edgeSecrets:{[edge]:key},grants,
  readOwner:async()=>owner(),resolveContent:async id=>{resolves++;return id==='channel_42'?row:null},
  broker,pollMs:100,ownerTimeoutMs:200,...options});
 const server=http.createServer((req,res)=>void handler.handle(req,res));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:'+server.address().port,readers=[];
 const token=()=>grants.issue({owner:owner(),edge,content:'channel_42'});
 async function open({id='channel_42',grant=token(),auth=key,method='GET'}={}){
  const r=await fetch(base+'/internal/v6/edge-media/'+id,{method,
   headers:{'x-blofy-edge-id':edge,authorization:'Bearer '+auth,'x-blofy-edge-grant':grant||''}});
  return r;
 }
 try{await run({open,token,handler,broker,gets:()=>gets,resolves:()=>resolves,
  flip:()=>{epoch++;mode='draining'},read(r){const reader=r.body.getReader();readers.push(reader);return reader},
  emit:()=>controller.enqueue(new Uint8Array(ts))})}
 finally{
  handler.close();broker.drain();
  await Promise.allSettled(readers.map(r=>r.cancel()));
  server.closeAllConnections();await new Promise(r=>server.close(r));
 }
}
test('V6.1 origin endpoint shares a single provider feed and revokes in-flight old ownership', {timeout:12000},async()=>{
 await harness(async h=>{
  const a=await h.open();assert.equal(a.status,200);
  const ar=h.read(a);assert.equal((await ar.read()).done,false);
  const second=h.open();
  await until(()=>h.broker.stats().fanout.viewers===2);
  h.emit();
  const b=await second;assert.equal(b.status,200);
  const br=h.read(b);assert.equal((await br.read()).done,false);
  assert.equal(h.gets(),1);assert.equal(h.handler.stats().activeSessions,2);
  h.flip();
  await until(()=>h.handler.stats().revoked===2&&h.broker.stats().fanout.viewers===0);
  assert.equal(h.gets(),1);
 });
});
test('V6.1 edge media rejects invalid peer identity or grant before resolving provider',async()=>{
 await harness(async h=>{
  for(const options of [{auth:'wrong'},{grant:'invalid'},{id:'channel_43'}]){
   const r=await h.open(options);assert.equal(r.status,403);await r.text();
  }
  const head=await h.open({method:'HEAD'});assert.equal(head.status,405);
  assert.equal(h.gets(),0);assert.equal(h.resolves(),0);
 });
});
test('V6.1 owner lookup failure never opens a provider request',async()=>{
 await harness(async h=>{
  const r=await h.open();assert.equal(r.status,403);await r.text();
  assert.equal(h.gets(),0);assert.equal(h.resolves(),0);
 },{readOwner:async()=>{throw Error('authority_unavailable')}});
});

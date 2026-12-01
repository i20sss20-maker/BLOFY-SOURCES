import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createV6OriginEdgeRuntime} from '../src/v6-origin-edge-runtime.mjs';
import {createRelayBroker} from '../src/relay-broker.mjs';
const ts=Buffer.alloc(188*3,0x31);for(let i=0;i<ts.length;i+=188)ts[i]=0x47;
const channel='channel_42',keys={hostbrr:'h'.repeat(40),linode:'l'.repeat(40)};
const row={sourceUrl:'https://licensed.example/live/channel.ts',
 licensedSourceId:'12345678-1234-4234-8234-123456789abc',providerMaxConcurrentFeeds:1};
async function until(fn){const start=Date.now();while(Date.now()-start<5000){
 if(fn())return;await new Promise(r=>setTimeout(r,10))}throw Error('v6_runtime_timeout')}
async function listen(runtime){
 const server=http.createServer((req,res)=>{if(!runtime.handle(req,res)){res.writeHead(404);res.end()}});
 server.listen(0,'127.0.0.1');await once(server,'listening');return server;
}
const url=s=>'http://127.0.0.1:'+s.address().port;
async function close(s){s.closeAllConnections();await new Promise(r=>s.close(r))}
test('V6.1 integrated origin and edge share one licensed source for 24 viewers and revoke old epoch', {timeout:20000},async()=>{
 let epoch=7,mode='active',gets=0,originRequests=0,upstream;
 const ownerFetch=async(_url,opts)=>{
  assert.equal(opts.headers['x-blofy-v6-owner'],'1');
  assert.ok(['Bearer '+keys.hostbrr,'Bearer '+keys.linode].includes(opts.headers.authorization));
  return new Response(JSON.stringify({ok:true,mode,engineId:'hostbrr',epoch,observedAt:Date.now()}));
 };
 const broker=createRelayBroker({sharedToken:'b'.repeat(40),sharedLiveEnabled:true,runtimeLeaseEnv:{},
  allowIngress:async()=>true,acquireIngressHold:async()=>({ok:true,close:async()=>true}),
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  fetchImpl:async()=>{gets++;return new Response(new ReadableStream({start(c){
   upstream=c;c.enqueue(new Uint8Array(ts));
  }}),{headers:{'content-type':'video/mp2t'}})}});
 const common={grantKey:Buffer.alloc(32,17),ownerFetch,
  authorizeViewer:async(req,id)=>req.headers['x-test-auth']==='yes'&&id===channel,
  resolveContent:async id=>id===channel?row:null,originOptions:{pollMs:100,ownerTimeoutMs:300}};
 const primary=createV6OriginEdgeRuntime({...common,localEngine:'hostbrr',peerBase:'https://linode.example',
  incomingPeerSecret:'i'.repeat(40),outgoingPeerSecret:'o'.repeat(40),ownerToken:keys.hostbrr,broker});
 let a,b,secondary;
 const readers=[];
 try{
  a=await listen(primary);
  secondary=createV6OriginEdgeRuntime({...common,localEngine:'linode',peerBase:'https://hostbrr.example',
   incomingPeerSecret:'o'.repeat(40),outgoingPeerSecret:'i'.repeat(40),ownerToken:keys.linode,
   broker:{serveAuthorizedEdge(){throw Error('standby provider access forbidden')}},
   // Test-only adapter maps the fixed TLS peer to a loopback HTTP server.
   edgeFetch:async(address,options)=>{
    assert.equal(address,'https://hostbrr.example/internal/v6/edge-media/'+channel);
    assert.equal(options.redirect,'error');originRequests++;
    return fetch(url(a)+'/internal/v6/edge-media/'+channel,options);
   }});
  b=await listen(secondary);
  const open=(auth='yes')=>fetch(url(b)+'/internal/v6/viewer/'+channel,{headers:{'x-test-auth':auth}});
  const denied=await open('no');assert.equal(denied.status,403);await denied.text();
  const first=await open();assert.equal(first.status,200);
  const rd=first.body.getReader();readers.push(rd);assert.equal((await rd.read()).done,false);
  const pending=Array.from({length:23},()=>open());
  await until(()=>secondary.stats().edge.viewers===24);
  upstream.enqueue(new Uint8Array(ts));
  const rest=await Promise.all(pending);
  for(const response of rest){assert.equal(response.status,200);readers.push(response.body.getReader())}
  for(const reader of readers.slice(1))assert.equal((await reader.read()).done,false);
  assert.equal(originRequests,1);assert.equal(gets,1);
  assert.equal(primary.stats().origin.activeSessions,1);
  assert.equal(secondary.stats().edge.viewers,24);
  epoch++;mode='draining';
  await until(()=>primary.stats().origin.activeSessions===0&&secondary.stats().edge.viewers===0);
  assert.equal(gets,1);
  const blocked=await open();assert.equal(blocked.status,403);await blocked.text();
 }finally{
  secondary?.close();primary.close();broker.drain();
  await Promise.allSettled(readers.map(r=>r.cancel()));
  if(b)await close(b);if(a)await close(a);
 }
});

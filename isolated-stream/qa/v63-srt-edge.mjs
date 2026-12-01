import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {randomBytes} from 'node:crypto';
import {createOriginEdgeGrants} from '../src/origin-edge-grants.mjs';
import {createOriginEdgeMediaHandler} from '../src/origin-edge-media.mjs';
import {createRelayBroker} from '../src/relay-broker.mjs';
import {createSrtSessionRegistry} from '../src/srt-session-registry.mjs';
import {createSrtWorkerSupervisor} from '../src/srt-worker-supervisor.mjs';
import {createAuthorizedSrtSender} from '../src/srt-authorized-sender.mjs';
import {createSrtEdgeFetch} from '../src/srt-edge-fetch.mjs';
import {createEdgeDistributor} from '../src/edge-distributor.mjs';
const binary=process.argv[2],edge='linode',content='fixture_42',peerSecret='p'.repeat(40);
const expected=Buffer.alloc(1316*80);
for(let i=0;i<expected.length;i+=188){
 expected[i]=0x47;expected[i+1]=0;expected[i+2]=32;expected[i+3]=0x10|((i/188)&15);
 for(let k=i+4;k<i+188;k++)expected[k]=k%251;
}
let epoch=7,mode='active',sourceGets=0,upstream;
const owner=()=>({mode,engineId:'hostbrr',epoch,observedAt:Date.now()});
const grants=createOriginEdgeGrants({secret:randomBytes(32),engines:['hostbrr','linode']});
const registry=createSrtSessionRegistry({localOrigin:'hostbrr',grants,readOwner:async()=>owner()});
const broker=createRelayBroker({sharedToken:'b'.repeat(40),sharedLiveEnabled:true,runtimeLeaseEnv:{},
 allowIngress:async()=>true,acquireIngressHold:async()=>({ok:true,close:async()=>true}),
 lookup:async()=>[{address:'8.8.8.8',family:4}],
 fetchImpl:async()=>{sourceGets++;return new Response(new ReadableStream({start(c){
  upstream=c;c.enqueue(new Uint8Array(expected));
 }}),{headers:{'content-type':'video/mp2t'}})}});
const handler=createOriginEdgeMediaHandler({localOrigin:'hostbrr',edgeSecrets:{[edge]:peerSecret},grants,
 readOwner:async()=>owner(),resolveContent:async id=>id===content?{
  sourceUrl:'https://licensed.example/live/42.ts',licensedSourceId:'12345678-1234-4234-8234-123456789abc',
  providerMaxConcurrentFeeds:1}:null,broker,pollMs:100});
const server=http.createServer((req,res)=>void handler.handle(req,res));
server.listen(0,'127.0.0.1');await once(server,'listening');
const originBase='http://127.0.0.1:'+server.address().port;
const grant=grants.issue({owner:owner(),edge,content});
let sender,receiver;
const supervisor=createSrtWorkerSupervisor({registry,createWorker:session=>{
 sender=createAuthorizedSrtSender({session,binary,originBase,peerSecret,grant});return sender;
}});
async function until(fn){const end=Date.now()+5000;while(!fn()){
 if(Date.now()>end)throw Error('srt_origin_timeout');await new Promise(r=>setTimeout(r,10));
}}
let negotiated=0,edgeServer,distributor;
const edgeFetch=createSrtEdgeFetch({binary,originBase:'https://origin.example',
 negotiate:async({content:id,headers,signal})=>{
  assert.equal(id,content);assert.equal(headers.authorization,'Bearer '+peerSecret);
  assert.equal(headers['x-blofy-edge-id'],edge);
  const reservation=await registry.reserve({authenticatedEdge:edge,content:id,
   grant:headers['x-blofy-edge-grant'],latencyMs:400});
  if(!reservation)return null;
  const stop=()=>supervisor.requestStop(reservation.sessionId);
  try{
   if(signal?.aborted)throw Error('cancelled');
   assert.ok(await supervisor.start({sessionId:reservation.sessionId,authenticatedEdge:edge}));
   const port=await sender.bound;assert.ok(port);assert.equal(sourceGets,0);
   negotiated++;
   return {port,passphrase:reservation.passphrase,latencyMs:400,stop};
  }catch(e){stop();throw e}
 }});
try{
 distributor=createEdgeDistributor({localEdge:edge,origins:{hostbrr:{base:'https://origin.example',secret:peerSecret}},
  getRoute:async()=>({origin:'hostbrr',epoch,grant}),authorizeViewer:async req=>req.headers['x-test-auth']==='yes',
  fetchImpl:edgeFetch,transportIntegrity:true});
 edgeServer=http.createServer((req,res)=>void distributor.handle(req,res,content));
 edgeServer.listen(0,'127.0.0.1');await once(edgeServer,'listening');
 const url='http://127.0.0.1:'+edgeServer.address().port;
 const denied=await fetch(url);assert.equal(denied.status,403);await denied.text();assert.equal(negotiated,0);
 const open=()=>fetch(url,{headers:{'x-test-auth':'yes'}});
 const responses=await Promise.all([open(),open()]);
 const readers=responses.map(r=>{assert.equal(r.status,200);return r.body.getReader()});
 async function read(reader){
  const parts=[];let size=0;
  while(size<expected.length){const part=await reader.read();assert.equal(part.done,false);
   parts.push(Buffer.from(part.value));size+=part.value.length}
  return Buffer.concat(parts);
 }
 const received=await Promise.all(readers.map(read));
 for(const bytes of received)assert.deepEqual(bytes,expected);
 assert.equal(sourceGets,1);assert.equal(negotiated,1);assert.equal(distributor.stats().viewers,2);
 epoch++;mode='draining';await supervisor.poll();
 await sender.completed;
 await until(()=>registry.stats().occupied===0&&broker.stats().fanout.viewers===0);
 distributor.close();await Promise.allSettled(readers.map(r=>r.cancel()));
 console.log(JSON.stringify({case:'native-srt-origin-edge-fanout',viewers:2,bytesPerViewer:expected.length,
  byteIdentical:true,sourceGets,negotiated,ownershipRevoked:true,workerClosureConfirmed:true}));
}finally{distributor?.close();supervisor.close();sender?.stop();handler.close();broker.drain();
 await sender?.completed;edgeServer?.closeAllConnections();if(edgeServer)await new Promise(r=>edgeServer.close(r));
 server.closeAllConnections();await new Promise(r=>server.close(r))}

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
import {createSrtPipeWorker} from '../src/srt-pipe-worker.mjs';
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
try{
 const reservation=await registry.reserve({authenticatedEdge:edge,content,grant,latencyMs:400});
 assert.ok(reservation);assert.ok(await supervisor.start({sessionId:reservation.sessionId,authenticatedEdge:edge}));
 const port=await sender.bound;assert.ok(port);assert.equal(sourceGets,0);
 receiver=createSrtPipeWorker({binary,mode:'receive',port,passphrase:reservation.passphrase,latencyMs:400});
 assert.equal(await receiver.ready,true);
 const received=[];let size=0;
 const result=new Promise((resolve,reject)=>{
  const timeout=setTimeout(()=>reject(Error('srt_origin_read_timeout')),5000);
  receiver.output.on('data',b=>{received.push(b);size+=b.length;if(size>=expected.length){clearTimeout(timeout);resolve(Buffer.concat(received))}});
  receiver.output.once('end',()=>{clearTimeout(timeout);reject(Error('srt_origin_early_end'))});
 });
 assert.deepEqual(await result,expected);assert.equal(sourceGets,1);
 assert.equal(broker.stats().fanout.viewers,1);
 epoch++;mode='draining';await supervisor.poll();
 await sender.completed;
 await until(()=>registry.stats().occupied===0&&broker.stats().fanout.viewers===0);
 console.log(JSON.stringify({case:'authorized-origin-native-srt',bytes:size,byteIdentical:true,sourceGets,
  ownershipRevoked:true,workerClosureConfirmed:true}));
}finally{supervisor.close();sender?.stop();receiver?.stop();handler.close();broker.drain();
 await Promise.all([sender?.completed,receiver?.completed]);server.closeAllConnections();await new Promise(r=>server.close(r))}

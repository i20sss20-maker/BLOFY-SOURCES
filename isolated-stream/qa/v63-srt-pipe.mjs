import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {createSrtPipeWorker} from '../src/srt-pipe-worker.mjs';
import {createOriginEdgeGrants} from '../src/origin-edge-grants.mjs';
import {createSrtSessionRegistry} from '../src/srt-session-registry.mjs';
import {createSrtWorkerSupervisor} from '../src/srt-worker-supervisor.mjs';
const binary=process.argv[2];
const owner=()=>({mode:'active',engineId:'hostbrr',epoch:7,observedAt:Date.now()});
const grants=createOriginEdgeGrants({secret:randomBytes(32),engines:['hostbrr','linode']});
const registry=createSrtSessionRegistry({localOrigin:'hostbrr',grants,readOwner:async()=>owner(),maxSessions:1});
let sender,receiver;
const supervisor=createSrtWorkerSupervisor({registry,createWorker:s=>{
 sender=createSrtPipeWorker({binary,mode:'send',passphrase:s.passphrase,latencyMs:s.latencyMs,signal:s.signal});
 return sender;
}});
try{
 const content='fixture_42',edge='linode';
 const reservation=await registry.reserve({authenticatedEdge:edge,content,grant:grants.issue({owner:owner(),edge,content}),latencyMs:400});
 assert.ok(reservation);
 assert.ok(await supervisor.start({sessionId:reservation.sessionId,authenticatedEdge:edge}));
 const port=await sender.bound;assert.ok(port);
 receiver=createSrtPipeWorker({binary,mode:'receive',port,passphrase:reservation.passphrase,latencyMs:400});
 assert.equal(await receiver.ready,true);assert.equal(await sender.ready,true);
 const expected=Buffer.alloc(1316*80);
 for(let i=0;i<expected.length;i++)expected[i]=i%188===0?0x47:i%251;
 const collected=[];let bytes=0;
 const result=new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(Error('srt_pipe_read_timeout')),5000);
  receiver.output.on('data',chunk=>{collected.push(chunk);bytes+=chunk.length;
   if(bytes>=expected.length){clearTimeout(timer);resolve(Buffer.concat(collected))}});
  receiver.output.once('end',()=>{clearTimeout(timer);reject(Error('srt_pipe_early_end'))});
 });
 sender.input.write(expected);
 assert.deepEqual(await result,expected);
 supervisor.requestStop(reservation.sessionId);
 await sender.completed;
 for(let i=0;i<100&&registry.stats().occupied;i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(registry.stats().occupied,0);
 console.log(JSON.stringify({case:'native-pipe-supervisor',bytes:expected.length,byteIdentical:true,workerClosureConfirmed:true}));
}finally{supervisor.close();sender?.stop();receiver?.stop();await Promise.all([sender?.completed,receiver?.completed])}

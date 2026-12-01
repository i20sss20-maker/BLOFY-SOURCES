// Sustained synthetic six-channel edge fanout with bounded streaming checks.
// No provider, external media, recording or physical playback.
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {createEdgeDistributor} from '../src/edge-distributor.mjs';
const channels=6,perChannel=25,total=channels*perChannel;
const interval=50,ticks=600,packetCount=100,batchBytes=packetCount*188;
const target=ticks*batchBytes,streams=new Map(),calls=new Map(),clients=[];
const hashes=Array.from({length:channels},()=>createHash('sha256'));
let expectedHashes,receivedBytes=0;
function batch(id,tick){
 const b=Buffer.alloc(batchBytes);
 for(let p=0;p<b.length;p+=188){
  b[p]=0x47;b[p+1]=0;b[p+2]=32+id;b[p+3]=0x10|((tick*packetCount+p/188)&15);
  b.fill((id*31+tick)%256,p+4,p+188);
  b.writeUInt32BE(tick,p+4);
 }
 return b;
}
const d=createEdgeDistributor({localEdge:'linode',origins:{hostbrr:{base:'https://origin.example',secret:'p'.repeat(40)}},
 maxFeeds:6,maxViewers:150,maxPerFeed:25,firstByteMs:15000,transportIntegrity:true,
 getRoute:async()=>({origin:'hostbrr',epoch:7,grant:'fixture'}),authorizeViewer:async req=>req.headers.authorization==='Bearer fixture',
 fetchImpl:async(url,opts)=>{
  const id=Number(new URL(url).pathname.split('/').at(-1).slice(1));
  calls.set(id,(calls.get(id)||0)+1);
  return new Response(new ReadableStream({start(c){
   streams.set(id,c);opts.signal.addEventListener('abort',()=>{try{c.close()}catch{}},{once:true});
  }}),{headers:{'content-type':'video/mp2t'}});
 }});
const server=http.createServer((req,res)=>void d.handle(req,res,req.url.slice(1)));
server.listen(0,'127.0.0.1');await once(server,'listening');
const base='http://127.0.0.1:'+server.address().port;
async function until(fn){const end=Date.now()+10000;while(!fn()){
 if(Date.now()>end)throw Error('v67_sustained_admission_timeout');await sleep(10);
}}
function viewer(id){
 return new Promise((resolve,reject)=>{
  const req=http.get(base+'/c'+id,{headers:{authorization:'Bearer fixture'},agent:false},res=>{
   if(res.statusCode!==200){res.resume();reject(Error('v67_status_'+res.statusCode));return}
   const hash=createHash('sha256');let bytes=0;
   res.on('data',b=>{
    hash.update(b);bytes+=b.length;receivedBytes+=b.length;
    if(bytes>=target){try{assert.equal(bytes,target);resolve({id,hash:hash.digest('hex'),bytes})}catch(e){reject(e)}}
   });
   res.on('error',reject);res.once('end',()=>{if(bytes<target)reject(Error('v67_early_end'))});
  });clients.push(req);req.on('error',reject);
 });
}
try{
 const pending=[];for(let id=0;id<channels;id++)for(let j=0;j<perChannel;j++)pending.push(viewer(id));
 const all=Promise.all(pending);void all.catch(()=>{});
 await until(()=>d.stats().viewers===total&&streams.size===channels);
 const started=performance.now();let maxLateMs=0,peakRss=process.memoryUsage().rss;
 for(let tick=0;tick<ticks;tick++){
  const due=started+tick*interval;
  const wait=due-performance.now();if(wait>0)await sleep(wait);
  maxLateMs=Math.max(maxLateMs,performance.now()-due);
  assert.equal(d.stats().viewers,total);
  for(let id=0;id<channels;id++){
   const b=batch(id,tick);hashes[id].update(b);streams.get(id).enqueue(b);
  }
  if(tick%20===0)peakRss=Math.max(peakRss,process.memoryUsage().rss);
 }
 expectedHashes=hashes.map(h=>h.digest('hex'));
 const results=await all;
 const elapsedMs=Math.round(performance.now()-started);
 for(const result of results)assert.equal(result.hash,expectedHashes[result.id]);
 assert.equal(receivedBytes,total*target);
 assert.equal(calls.size,channels);assert.ok([...calls.values()].every(n=>n===1));
 const stats=d.stats();assert.equal(stats.slowViewerDisconnects,0);assert.equal(stats.performance.peakViewers,total);
 assert.equal(stats.performance.mediaBytes,channels*target);
 console.log(JSON.stringify({case:'v67-sustained-edge',viewers:total,channels,originRequests:channels,
  elapsedMs,targetPerChannelMbps:batchBytes*8/interval/1000,bytesDelivered:receivedBytes,
  maxProducerLateMs:Math.round(maxLateMs),peakRssMiB:Math.round(peakRss/1048576),
  slowViewerDisconnects:stats.slowViewerDisconnects,byteIdentical:true,providerVerified:false,devicePlaybackVerified:false}));
}finally{d.close();for(const r of clients)r.destroy();server.closeAllConnections();await new Promise(r=>server.close(r))}

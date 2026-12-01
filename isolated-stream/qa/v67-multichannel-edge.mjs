// V6.7 synthetic multi-channel HTTP fanout acceptance; never contacts provider.
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createEdgeDistributor} from '../src/edge-distributor.mjs';
const channels=6,perChannel=25,total=channels*perChannel;
const streams=new Map(),calls=new Map(),clients=[];
const expected=id=>{
 const b=Buffer.alloc(188*700);
 for(let p=0;p<b.length;p+=188){
  b[p]=0x47;b[p+1]=0;b[p+2]=32+id;b[p+3]=0x10|((p/188)&15);
  b.fill(id,p+4,p+188);
 }
 return b;
};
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
 if(Date.now()>end)throw Error('v67_admission_timeout');await new Promise(r=>setTimeout(r,10))
}}
function viewer(id){
 return new Promise((resolve,reject)=>{
  const req=http.get(base+'/c'+id,{headers:{authorization:'Bearer fixture'},agent:false},res=>{
   if(res.statusCode!==200){res.resume();reject(Error('v67_status_'+res.statusCode));return}
   const chunks=[];let n=0;
   res.on('data',b=>{chunks.push(b);n+=b.length;
    if(n>=expected(id).length){try{assert.deepEqual(Buffer.concat(chunks),expected(id));resolve(n)}catch(e){reject(e)}}});
   res.on('error',reject);res.once('end',()=>{if(n<expected(id).length)reject(Error('v67_early_end'))});
  });clients.push(req);req.on('error',reject);
 });
}
try{
 const pending=[];for(let id=0;id<channels;id++)for(let j=0;j<perChannel;j++)pending.push(viewer(id));
 const all=Promise.all(pending);void all.catch(()=>{});
 await until(()=>d.stats().viewers===total&&streams.size===channels);
 for(let id=0;id<channels;id++){
  const bytes=expected(id);for(let off=0;off<bytes.length;off+=8191)streams.get(id).enqueue(bytes.subarray(off,off+8191));
 }
 const sizes=await all;
 assert.equal(sizes.length,total);assert.equal(calls.size,channels);
 assert.ok([...calls.values()].every(n=>n===1));
 const s=d.stats();assert.equal(s.performance.peakViewers,total);assert.equal(s.performance.peakFeeds,channels);
 assert.equal(s.performance.mediaBytes,channels*188*700);assert.equal(s.performance.viewerBytesQueued,total*188*700);
 console.log(JSON.stringify({case:'v67-multichannel-edge',viewers:total,channels,originRequests:channels,
  bytesDelivered:sizes.reduce((a,b)=>a+b,0),byteIdentical:true,providerVerified:false,devicePlaybackVerified:false}));
}finally{d.close();for(const r of clients)r.destroy();server.closeAllConnections();await new Promise(r=>server.close(r))}

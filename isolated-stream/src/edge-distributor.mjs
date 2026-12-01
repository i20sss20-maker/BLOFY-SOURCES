import {alignedTsBootstrap,keyframeBootstrapSuffix} from './live-fanout.mjs';
import {createTsPacketFramer} from './ts-packet-framer.mjs';
import {createTsContinuityMonitor} from './ts-continuity-monitor.mjs';
import {createTsClockProbe} from './ts-clock-probe.mjs';
import {createTsJoinBootstrap} from './ts-join-bootstrap.mjs';
const ID=/^[a-z0-9][a-z0-9-]{0,47}$/;
const CONTENT=/^[A-Za-z0-9_-]{1,128}$/;
const SECRET=/^[A-Za-z0-9_-]{32,128}$/;
const gone=(req,res)=>req.aborted||res.destroyed||res.writableEnded;
const headers={'content-type':'video/mp2t','cache-control':'no-store',
 'referrer-policy':'no-referrer','x-content-type-options':'nosniff'};
function fail(res,status,code){
 if(res.destroyed||res.writableEnded)return;
 if(res.headersSent){res.destroy();return}
 res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
 res.end(JSON.stringify({ok:false,code}));
}
// Edge never resolves a provider URL and never falls back to provider access.
// An authenticated gateway must authorize each viewer before handle().
export function createEdgeDistributor({localEdge,origins,getRoute,authorizeViewer,
 fetchImpl=fetch,maxFeeds=32,maxViewers=512,maxPerFeed=256,
 queueBytes=1024*1024,bootstrapBytes=256*1024,bootstrapAgeMs=1500,
 firstByteMs=8000,idleReadMs=10000,routeTimeoutMs=2000,transportIntegrity=false,clock=()=>performance.now()}={}){
 const bounded=(v,min,max)=>Number.isSafeInteger(v)&&v>=min&&v<=max;
 if(typeof localEdge!=='string'||!ID.test(localEdge)||!origins||typeof origins!=='object'||
    typeof getRoute!=='function'||typeof authorizeViewer!=='function'||typeof fetchImpl!=='function'||
    typeof clock!=='function'||typeof transportIntegrity!=='boolean'||!bounded(maxFeeds,1,64)||!bounded(maxViewers,1,32768)||
    !bounded(maxPerFeed,1,512)||!bounded(queueBytes,65536,4194304)||
    !bounded(bootstrapBytes,564,1048576)||!bounded(bootstrapAgeMs,100,3000)||
    !bounded(firstByteMs,100,15000)||!bounded(idleReadMs,100,30000)||
    !bounded(routeTimeoutMs,100,5000))throw Error('edge_distributor_config_invalid');
 const peers=new Map();
 for(const [id,config] of Object.entries(origins)){
  if(!ID.test(id)||id===localEdge||typeof config?.base!=='string'||
     !SECRET.test(config?.secret||''))throw Error('edge_distributor_config_invalid');
  const url=new URL(config.base);
  if(url.protocol!=='https:'||url.username||url.password||url.href!==url.origin+'/')
   throw Error('edge_distributor_config_invalid');
  peers.set(id,{base:url.origin,secret:config.secret});
 }
 if(!peers.size||peers.size>15)throw Error('edge_distributor_config_invalid');
 const feeds=new Map();
 const admissions=new Map();
 // Retiring origin requests count against the edge budget until their pump
 // and reader cleanup finish. Never overlap a replacement for the same ID.
 const retiring=new Map();
 let closed=false,viewers=0;
 const counts={originRequests:0,accepted:0,denied:0,capacityDenied:0,
  slowViewerDisconnects:0,originFailures:0,unconfirmedOriginCleanup:0,joinBootstrapHits:0,joinBootstrapKeyframeHints:0};
 const perf={firstMediaSamples:0,firstMediaTotalMs:0,firstMediaMaxMs:0,firstMediaTimeouts:0,
  idleTimeouts:0,mediaBytes:0,viewerBytesQueued:0,peakViewers:0,peakFeeds:0,peakViewerQueueBytes:0};
 const integrityTotals={sessions:0,framingFailures:0,packets:0,counterGaps:0,repeatedCounters:0,
  transportErrors:0,signalledResets:0,initialDiscarded:0,partialBytes:0,pcrSamples:0,pcrBackward:0,pcrForward:0};
 function prune(row){
  const now=clock();
  while(row.tail.length&&(row.tailBytes>bootstrapBytes||
    row.tail[0].at>now||now-row.tail[0].at>bootstrapAgeMs||row.tail.length>256)){
   row.tailBytes-=row.tail.shift().bytes.length;
  }
 }
 function detach(row,res){
  if(!row.viewers.delete(res))return;
  viewers--;
  if(!row.viewers.size)stop(row);
 }
 function stop(row){
  if(feeds.get(row.content)===row){
   feeds.delete(row.content);
   retiring.set(row.content,row);
  }
  row.controller.abort();
  for(const res of [...row.viewers]){
   row.viewers.delete(res);viewers--;
   if(!res.destroyed&&!res.writableEnded)fail(res,503,'edge_origin_unavailable');
  }
  row.tail=[];row.tailBytes=0;row.joinCache?.clear();
 }
 function write(row,res,bytes){
  if(res.destroyed||res.writableEnded){detach(row,res);return}
  // Never pause the origin for one slow viewer. No unbounded userland queue.
  perf.peakViewerQueueBytes=Math.max(perf.peakViewerQueueBytes,res.writableLength+bytes.length);
  if(res.writableLength+bytes.length>queueBytes){
   counts.slowViewerDisconnects++;detach(row,res);res.destroy();return
  }
  try{
   if(!res.headersSent)res.writeHead(200,headers);
   res.write(bytes);perf.viewerBytesQueued+=bytes.length;
  }catch{detach(row,res);res.destroy()}
 }
 function deadline(row,ms){
  clearTimeout(row.timer);
  row.timer=setTimeout(()=>{if(row.firstMediaAt===null)perf.firstMediaTimeouts++;else perf.idleTimeouts++;stop(row)},ms);row.timer.unref?.();
 }
 async function pump(row,route,peer){
  let reader,readerTerminal=false;
  const framer=transportIntegrity?createTsPacketFramer():null;
  const continuity=framer?createTsContinuityMonitor():null;
  const pcr=framer?createTsClockProbe():null;
  if(pcr)pcr.beginSession();
  try{
   deadline(row,firstByteMs);counts.originRequests++;
   const response=await fetchImpl(peer.base+'/internal/v6/edge-media/'+row.content,{
    method:'GET',redirect:'error',cache:'no-store',signal:row.controller.signal,
    headers:{authorization:'Bearer '+peer.secret,'x-blofy-edge-id':localEdge,
     'x-blofy-edge-grant':route.grant,accept:'video/mp2t'}});
   if(row.controller.signal.aborted||response.status!==200||!/^video\/mp2t(?:\s*;|$)/i.test(response.headers.get('content-type')||'')||!response.body){
    row.controller.abort();
    await response.body?.cancel().catch(()=>{});
    throw Error('edge_origin_invalid');
   }
   reader=response.body.getReader();
   while(!row.controller.signal.aborted){
    let part;
    try{part=await reader.read()}catch(error){readerTerminal=true;throw error}
    if(part.done){readerTerminal=true;break}
    if(row.controller.signal.aborted)break;
    if(!part.value?.length)continue;
    // Reset media deadline only after complete framed media is available.
    // Bound retained bootstrap even when origin returns a large chunk.
    const raw=Buffer.from(part.value);
    const bytes=framer?framer.push(raw):raw;
    if(!bytes.length)continue;
    if(row.firstMediaAt===null){row.firstMediaAt=clock();const elapsed=Math.max(0,row.firstMediaAt-row.startedAt);
     perf.firstMediaSamples++;perf.firstMediaTotalMs+=elapsed;perf.firstMediaMaxMs=Math.max(perf.firstMediaMaxMs,elapsed)}
    perf.mediaBytes+=bytes.length;
    deadline(row,idleReadMs);
    continuity?.push(bytes);pcr?.push(bytes,clock());
    if(row.joinCache)row.joinCache.push(bytes);
    else{
     const tail=Buffer.from(bytes.subarray(Math.max(0,bytes.length-bootstrapBytes)));
     row.tail.push({bytes:tail,at:clock()});row.tailBytes+=tail.length;prune(row);
    }
    for(const res of [...row.viewers]){
     for(let offset=0;offset<bytes.length&&row.viewers.has(res);offset+=16384)
      write(row,res,bytes.subarray(offset,offset+16384));
    }
   }
  }catch{if(!row.controller.signal.aborted)counts.originFailures++}
  finally{
   if(framer){
    const f=framer.finish(),c=continuity.summary(),p=pcr.summary();
    integrityTotals.sessions++;integrityTotals.framingFailures+=Number(f.failed);
    for(const key of ['packets','counterGaps','repeatedCounters','transportErrors','signalledResets'])integrityTotals[key]+=c[key];
    integrityTotals.initialDiscarded+=f.initialDiscarded;integrityTotals.partialBytes+=f.partialBytes;
    integrityTotals.pcrSamples+=p.samples;integrityTotals.pcrBackward+=p.backwardWithin;integrityTotals.pcrForward+=p.forwardWithin;
   }
   clearTimeout(row.timer);stop(row);
   let cleanupConfirmed=true;
   if(reader){try{if(!readerTerminal)await reader.cancel()}catch{cleanupConfirmed=false}finally{try{reader.releaseLock()}catch{cleanupConfirmed=false}}}
   if(!cleanupConfirmed){counts.unconfirmedOriginCleanup++;return}
   if(retiring.get(row.content)===row)retiring.delete(row.content);
  }
 }
 async function handle(req,res,content){
  if(closed)return fail(res,503,'edge_closed');
  if(req.method!=='GET'||typeof content!=='string'||!CONTENT.test(content))
   return fail(res,400,'edge_invalid_request');
  if(gone(req,res))return;
  if(admissions.size+viewers>=maxViewers){
   counts.capacityDenied++;return fail(res,503,'edge_capacity')
  }
  const admission=new AbortController();admissions.set(admission,res);
  const cancel=()=>admission.abort();
  res.once('close',cancel);
  let timer;
  try{
   // A timeout bounds authorization and route discovery, even if an injected
   // client ignores the abort signal. No provider connection is made here.
   const work=Promise.resolve().then(async()=>{
    if(await authorizeViewer(req,content,{signal:admission.signal})!==true)return null;
    if(admission.signal.aborted)return null;
    return getRoute(content,{signal:admission.signal});
   }).catch(()=>null);
   const timeout=new Promise(resolve=>{timer=setTimeout(()=>{cancel();resolve(null)},routeTimeoutMs)});
   const route=await Promise.race([work,timeout]);
   if(gone(req,res))return;
   if(closed)return fail(res,503,'edge_closed');
   if(admission.signal.aborted||!route||!peers.has(route.origin)||
      !Number.isSafeInteger(route.epoch)||route.epoch<1||
      typeof route.grant!=='string'||!route.grant.length||route.grant.length>1024){
    counts.denied++;return fail(res,403,'edge_route_denied')
   }
   let row=feeds.get(content);
   // Never mix ownership epochs in one stream. Existing connections end
   // rather than splicing two timelines; takeover belongs to V6.4.
   if(row&&(row.origin!==route.origin||row.epoch!==route.epoch)){
    counts.denied++;return fail(res,503,'edge_generation_changed');
   }
   if(!row&&retiring.has(content)){
    counts.capacityDenied++;return fail(res,503,'edge_origin_release_pending');
   }
   if(viewers>=maxViewers||row&&row.viewers.size>=maxPerFeed||
      !row&&feeds.size+retiring.size>=maxFeeds){
    counts.capacityDenied++;return fail(res,503,'edge_capacity')
   }
   let fresh=false;
   if(!row){
    row={content,origin:route.origin,epoch:route.epoch,controller:new AbortController(),
     viewers:new Set(),tail:[],tailBytes:0,timer:null,startedAt:clock(),firstMediaAt:null,
     joinCache:transportIntegrity?createTsJoinBootstrap({maxBytes:bootstrapBytes,maxAgeMs:bootstrapAgeMs,clock}):null};
    feeds.set(content,row);perf.peakFeeds=Math.max(perf.peakFeeds,feeds.size);fresh=true;
   }
   row.viewers.add(res);viewers++;counts.accepted++;perf.peakViewers=Math.max(perf.peakViewers,viewers);
   res.on('error',()=>{detach(row,res);if(!res.destroyed)res.destroy()});
   res.once('close',()=>detach(row,res));res.once('finish',()=>detach(row,res));
   if(!fresh){
    prune(row);
    const snapshot=row.joinCache?row.joinCache.snapshot():null;
    const aligned=snapshot?null:alignedTsBootstrap(row.tail.map(x=>x.bytes));
    const bootstrap=snapshot?snapshot.bytes:keyframeBootstrapSuffix(aligned).bytes;
    if(bootstrap.length)counts.joinBootstrapHits++;
    if(snapshot?.keyframeHint)counts.joinBootstrapKeyframeHints++;
    for(let offset=0;offset<bootstrap.length&&row.viewers.has(res);offset+=16384)
     write(row,res,bootstrap.subarray(offset,offset+16384));
   }else void pump(row,route,peers.get(route.origin));
  }finally{
   clearTimeout(timer);admissions.delete(admission);res.off('close',cancel)
  }
 }
 function close(){
  closed=true;for(const [admission,res] of admissions){
   admission.abort();fail(res,503,'edge_closed');
  }
  for(const row of [...feeds.values()])stop(row);
 }
 return Object.freeze({handle,close,stats:()=>({...counts,activeFeeds:feeds.size,viewers,
  pendingAdmissions:admissions.size,retiringFeeds:retiring.size,bufferedBytes:[...feeds.values()].reduce((n,r)=>n+(r.joinCache?r.joinCache.stats().bytes:r.tailBytes),0),
  performance:{...perf,firstMediaAverageMs:perf.firstMediaSamples?Math.round(perf.firstMediaTotalMs/perf.firstMediaSamples):null,
   measuresServerMediaArrival:true,viewerPlaybackVerified:false},
  integrity:{enabled:transportIntegrity,completed:{...integrityTotals},decodedVideoVerified:false},
  providerConnectionsOpened:0,closed})});
}

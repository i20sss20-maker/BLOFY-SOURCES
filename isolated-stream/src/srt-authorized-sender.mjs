import {pipeline} from 'node:stream/promises';
import {Readable,Transform} from 'node:stream';
import {createSrtPipeWorker} from './srt-pipe-worker.mjs';
import {createTsPacketFramer} from './ts-packet-framer.mjs';
// Local-only adapter to the EXISTING authorized origin media handler.
// No provider URL, credentials, separate upstream admission or public route.
// The trusted caller supplies the scoped grant and independent peer secret.
export function createAuthorizedSrtSender({session,binary,originBase,peerSecret,grant,
 fetchImpl=fetch,firstByteMs=8000,idleMs=10000,network={}}={}){
 const url=new URL(originBase);
 if(url.protocol!=='http:'||url.hostname!=='127.0.0.1'||!url.port||
  url.href!==url.origin+'/'||!session||!['hostbrr','linode'].includes(session.edge)||
  !/^[A-Za-z0-9_-]{1,128}$/.test(session.content||'')||
  typeof grant!=='string'||!grant.length||grant.length>1024||
  typeof peerSecret!=='string'||!/^[A-Za-z0-9_-]{32,128}$/.test(peerSecret)||
  !Number.isSafeInteger(firstByteMs)||firstByteMs<100||firstByteMs>15000||
  !Number.isSafeInteger(idleMs)||idleMs<100||idleMs>30000)
  throw Error('srt_authorized_sender_config');
 const controller=new AbortController();
 const worker=createSrtPipeWorker({binary,mode:'send',passphrase:session.passphrase,
  latencyMs:session.latencyMs,signal:controller.signal,
  localAddress:network.localAddress,peerAddress:network.peerAddress,port:network.port});
 let timer,closed=false;
 function stop(){if(!controller.signal.aborted)controller.abort();worker.stop();clearTimeout(timer)}
 const abort=()=>stop();
 session.signal.addEventListener('abort',abort,{once:true});
 if(session.signal.aborted)stop();
 const deadline=ms=>{clearTimeout(timer);timer=setTimeout(stop,ms);timer.unref?.()};
 const framer=createTsPacketFramer();
 const run=(async()=>{
  try{
   // Wait for SRT receiver first; do not reserve source while no receiver.
   if(!await worker.ready||controller.signal.aborted)return;
   deadline(firstByteMs);
   const response=await fetchImpl(url.origin+'/internal/v6/edge-media/'+session.content,{
    method:'GET',redirect:'error',cache:'no-store',signal:controller.signal,
    headers:{authorization:'Bearer '+peerSecret,'x-blofy-edge-id':session.edge,
     'x-blofy-edge-grant':grant,accept:'video/mp2t'}});
   if(response.status!==200||!response.body||!/^video\/mp2t(?:\s*;|$)/i.test(response.headers.get('content-type')||'')){
    await response.body?.cancel().catch(()=>{});return;
   }
   const framing=new Transform({transform(chunk,_enc,cb){
    try{const out=framer.push(chunk);if(out.length)deadline(idleMs);cb(null,out)}
    catch{cb(Error('srt_media_invalid'))}
   }});
   await pipeline(Readable.fromWeb(response.body),framing,worker.input,{signal:controller.signal});
  }catch{}finally{framer.finish();stop()}
 })();
 // Abort media when the native child exits, regardless of exit status.
 void worker.completed.then(stop);
 const completed=Promise.all([run,worker.completed]).then(([,exit])=>{
  closed=true;session.signal.removeEventListener('abort',abort);return exit;
 });
 return Object.freeze({bound:worker.bound,ready:worker.ready,stop,completed,stats:()=>({closed,framing:framer.summary()})});
}

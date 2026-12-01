// Bounded recent-media bootstrap for joins only. No recording, seek,
 // replay to established viewers, or timestamp adjustment.
import {alignedTsBootstrap,keyframeBootstrapSuffix} from './live-fanout.mjs';
const PACKET=188;
export function createTsJoinBootstrap({maxBytes=256*1024,maxAgeMs=1500,clock=()=>performance.now()}={}){
 if(!Number.isSafeInteger(maxBytes)||maxBytes<3*PACKET||maxBytes>1048576||
  !Number.isSafeInteger(maxAgeMs)||maxAgeMs<100||maxAgeMs>3000||typeof clock!=='function')
  throw Error('ts_join_bootstrap_config');
 const limit=Math.floor(maxBytes/PACKET)*PACKET;
 let chunks=[],bytes=0;
 function prune(now){
  while(chunks.length&&(chunks[0].at>now||now-chunks[0].at>maxAgeMs||chunks.length>256)){
   bytes-=chunks.shift().data.length;
  }
  while(bytes>limit&&chunks.length){
   const first=chunks[0],excess=bytes-limit;
   if(first.data.length<=excess){bytes-=chunks.shift().data.length;continue}
   first.data=Buffer.from(first.data.subarray(excess));bytes-=excess;
  }
 }
 function push(data){
  if(!Buffer.isBuffer(data)||data.length%PACKET)throw Error('ts_join_bootstrap_unaligned');
  if(!data.length)return;
  const now=clock();prune(now);
  const keep=Buffer.from(data.subarray(Math.max(0,data.length-limit)));
  chunks.push({at:now,data:keep});bytes+=keep.length;prune(now);
 }
 function snapshot(){
  prune(clock());
  const aligned=alignedTsBootstrap(chunks.map(x=>x.data));
  const result=keyframeBootstrapSuffix(aligned);
  // The existing helper returns only a contiguous suffix to the live tail.
  // Do not prepend a detached PAT/PMT or invent decoder random-access flags.
  return {bytes:result.bytes,keyframeHint:result.selected===true};
 }
 function clear(){chunks=[];bytes=0}
 return Object.freeze({push,snapshot,clear,stats:()=>{prune(clock());return {bytes,chunks:chunks.length}}});
}

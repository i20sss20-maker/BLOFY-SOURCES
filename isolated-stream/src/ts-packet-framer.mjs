// Bounded, packet-aligned TS processing. Preserve valid complete packets
// verbatim. No timestamp rewrite, transcoding, replay or disk cache.
const SIZE=188;
export function createTsPacketFramer(){
 let tail=Buffer.alloc(0),locked=false,failed=false,finished=false,packets=0,tei=0,
  discontinuities=0,initialDiscarded=0,partialBytes=0;
 const invalid=()=>{failed=true;tail=Buffer.alloc(0);throw Error('ts_packet_framing_invalid')};
 function valid(b,p){
  if(b[p]!==0x47)return false;
  const c=(b[p+3]>>4)&3;
  return c!==0&&(c!==2||b[p+4]===183)&&(c!==3||b[p+4]<=182);
 }
 function push(chunk){
  if(failed||finished)throw Error('ts_packet_framing_closed');
  if(!Buffer.isBuffer(chunk)&&!(chunk instanceof Uint8Array))throw Error('ts_packet_framing_input');
  if(!chunk.length)return Buffer.alloc(0);
  const incoming=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
  const data=tail.length?Buffer.concat([tail,incoming]):incoming;
  let start=0;
  if(!locked){
   let found=-1;
   for(let p=0;p<SIZE&&p+3*SIZE<=data.length;p++)
    if(valid(data,p)&&valid(data,p+SIZE)&&valid(data,p+2*SIZE)){found=p;break}
   if(found<0){
    if(data.length>=4*SIZE-1)return invalid();
    tail=Buffer.from(data);return Buffer.alloc(0);
   }
   start=found;initialDiscarded=found;locked=true;
  }
  let end=start;
  for(;end+SIZE<=data.length;end+=SIZE){
   if(!valid(data,end))return invalid();
   packets++;
   if(data[end+1]&0x80)tei++;
   if(((data[end+3]>>4)&2)&&data[end+4]>0&&(data[end+5]&0x80))discontinuities++;
  }
  tail=Buffer.from(data.subarray(end));
  return data.subarray(start,end);
 }
 function finish(){
  if(!finished){finished=true;partialBytes=tail.length;tail=Buffer.alloc(0)}
  return summary();
 }
 function summary(){return {locked,failed,finished,packets,transportErrorPackets:tei,
  signalledDiscontinuities:discontinuities,initialDiscarded,partialBytes,pendingBytes:tail.length,
  timestampsRewritten:0,decodedVideoVerified:false}}
 return Object.freeze({push,finish,summary});
}

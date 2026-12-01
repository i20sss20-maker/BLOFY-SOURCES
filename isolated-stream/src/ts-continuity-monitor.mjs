// Passive continuity-counter evidence for already aligned MPEG-TS.
// Never remove duplicates, fill missing packets or rewrite timing. A repeated
// counter is a candidate, not proof of a duplicate or repeated video frame.
export function createTsContinuityMonitor(){
 const previous=new Int8Array(8192).fill(-1);
 let packets=0,payloadPackets=0,counterGaps=0,repeatedCounters=0,
  signalledResets=0,transportErrors=0,invalidPackets=0,adaptationOnlyPackets=0;
 function push(bytes){
  if(!Buffer.isBuffer(bytes)||bytes.length%188!==0)throw Error('ts_continuity_unaligned');
  for(let p=0;p<bytes.length;p+=188){
   const control=(bytes[p+3]>>4)&3;
   if(bytes[p]!==0x47||control===0||
     (control===2&&bytes[p+4]!==183)||(control===3&&bytes[p+4]>182)){
    invalidPackets++;continue;
   }
   packets++;
   const pid=((bytes[p+1]&31)<<8)|bytes[p+2];
   if(pid===8191)continue;
   if(bytes[p+1]&0x80){transportErrors++;previous[pid]=-1;continue}
   const reset=!!((control&2)&&bytes[p+4]>0&&(bytes[p+5]&0x80));
   if(reset){signalledResets++;previous[pid]=-1}
   if(!(control&1)){adaptationOnlyPackets++;continue}
   payloadPackets++;
   const cc=bytes[p+3]&15,old=previous[pid];
   if(old!==-1){
    if(cc===old)repeatedCounters++;
    else if(cc!==((old+1)&15))counterGaps++;
   }
   previous[pid]=cc;
  }
 }
 function summary(){return {packets,payloadPackets,counterGaps,repeatedCounters,signalledResets,
  transportErrors,invalidPackets,adaptationOnlyPackets,decodedVideoVerified:false}}
 return Object.freeze({push,summary});
}

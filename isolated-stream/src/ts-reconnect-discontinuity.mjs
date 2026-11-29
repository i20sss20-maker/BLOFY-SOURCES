// Opt-in MPEG-TS session boundary signalling. It does not change PCR/PTS/DTS,
// remove repeated content, or claim that a player will reset its decoder.
// Adaptation-only markers preserve all original payload bytes and avoid
// borrowing payload space. Null packets are not marked.
const PACKET=188;
export function createTsReconnectDiscontinuity({mark=true}={}){
 const seen=new Uint8Array(8192);
 let tail=Buffer.alloc(0),passthrough=false,marked=0,inserted=0,discarded=0;
 function push(chunk){
  if(!chunk?.length)return Buffer.alloc(0);
  if(passthrough)return chunk;
  const data=tail.length?Buffer.concat([tail,chunk]):chunk;
  const parts=[];let start=0,p=0;
  for(;p+PACKET<=data.length;p+=PACKET){
   const pid=((data[p+1]&31)<<8)|data[p+2],control=(data[p+3]>>4)&3;
   // Adaptation-only packets must fill the entire packet; adaptation plus
   // payload must leave at least one payload byte. Never mark malformed TS.
   const adaptationLength=data[p+4];
   if(data[p]!==0x47||control===0||
      (control===2&&adaptationLength!==183)||
      (control===3&&adaptationLength>182)){
    // Unexpected layout: preserve bytes and stop changing this session.
    passthrough=true;break;
   }
   if(!mark||pid===8191||seen[pid]||data[p+1]&0x80)continue;
   seen[pid]=1;
   if(p>start)parts.push(data.subarray(start,p));
   const cc=data[p+3]&15;
   if((control&2)&&data[p+4]>=1){
    const packet=Buffer.from(data.subarray(p,p+PACKET));
    packet[5]|=0x80;parts.push(packet);start=p+PACKET;
   }else{
    const marker=Buffer.alloc(PACKET,0xff);
    marker[0]=0x47;marker[1]=(pid>>8)&31;marker[2]=pid&255;
    marker[3]=0x20|((control&1)?(cc+15)&15:cc);
    marker[4]=183;marker[5]=0x80;
    parts.push(marker);inserted++;start=p;
   }
   marked++;
  }
  const end=passthrough?data.length:p;
  if(end>start)parts.push(data.subarray(start,end));
  tail=passthrough?Buffer.alloc(0):Buffer.from(data.subarray(end));
  return parts.length===1?parts[0]:Buffer.concat(parts);
 }
 function finish(){discarded+=tail.length;tail=Buffer.alloc(0);}
 function summary(){return {markedPids:marked,insertedPackets:inserted,discardedPartialBytes:discarded,passthrough};}
 return {push,finish,summary};
}

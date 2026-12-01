// V5 opt-in passive evidence: repeated sequences of exact video TS payloads
// across an upstream reconnect. Not a decoded-frame or timestamp rewrite.
// Ignore PCR, continuity counters and PES starts (which can be restamped).
// No media storage, source URL, extra source GET, or packet suppression.
import {createHash} from 'node:crypto';
const PACKET=188, RUN=8, LIMIT=2048;
export function createTsReplayProbe(){
  let tail=Buffer.alloc(0),locked=false,videoPid=null,run=[];
  let ring=[],ringAt=0,previous=new Set(),matched=new Set(),headPackets=0;
  let sessions=0,comparedWindows=0,matchedWindows=0,boundariesWithMatch=0;
  let previousOrder=new Map(),lastMatchedPosition=-1,lastMatchedPacket=-1,orderedRun=0,longestOrderedRun=0,currentLongestOrderedRun=0;
  function beginSession(){
    const ordered=ring.length===LIMIT?[...ring.slice(ringAt),...ring.slice(0,ringAt)]:ring;
    previous=new Set(ordered);previousOrder=new Map();
    for(let i=0;i<ordered.length;i++){
      const key=ordered[i];previousOrder.set(key,previousOrder.has(key)?-1:i);
    }
    lastMatchedPosition=-1;lastMatchedPacket=-1;orderedRun=0;currentLongestOrderedRun=0;
    ring=[];ringAt=0;matched=new Set();
    tail=Buffer.alloc(0);locked=false;videoPid=null;run=[];headPackets=0;sessions++;
  }
  function packet(b,p){
    const pid=((b[p+1]&31)<<8)|b[p+2],control=(b[p+3]>>4)&3;
    const start=!!(b[p+1]&64);
    if(b[p+1]&128||b[p+3]&192||!(control&1)){
      if(pid===videoPid)run=[];
      return;
    }
    let pos=p+4;
    if(control&2){if(b[pos]>182){if(pid===videoPid)run=[];return;}pos+=1+b[pos];}
    const end=p+PACKET;
    if(start){
      if(videoPid===null&&pos+4<=end&&b[pos]===0&&b[pos+1]===0&&b[pos+2]===1&&
         b[pos+3]>=0xe0&&b[pos+3]<=0xef)videoPid=pid;
      if(pid===videoPid)run=[];
      return;
    }
    if(pid!==videoPid||end-pos<32)return;
    // Hash only elementary payload, never TS header or adaptation fields.
    const h=createHash('sha256').update(b.subarray(pos,end)).digest('hex').slice(0,24);
    run.push(h);if(run.length>RUN)run.shift();
    if(headPackets<LIMIT)headPackets++;
    else headPackets=LIMIT+1;
    if(run.length<RUN||new Set(run).size!==RUN)return;
    const key=run.join('');
    if(ring.length<LIMIT)ring.push(key);
    else{ring[ringAt]=key;ringAt=(ringAt+1)%LIMIT;}
    if(headPackets<=LIMIT&&previous.size){
      comparedWindows++;
      // Distinguish isolated/reordered matches from a contiguous repeated
      // sequence. Ambiguous repeated windows cannot establish order.
      const position=previousOrder.get(key);
      if(position!==undefined&&position>=0){
        orderedRun=position===lastMatchedPosition+1&&headPackets===lastMatchedPacket+1?orderedRun+1:1;
        lastMatchedPosition=position;lastMatchedPacket=headPackets;
        currentLongestOrderedRun=Math.max(currentLongestOrderedRun,orderedRun);
        longestOrderedRun=Math.max(longestOrderedRun,orderedRun);
      }else{orderedRun=0;lastMatchedPosition=-1;lastMatchedPacket=-1;}
      if(previous.has(key)&&!matched.has(key)){
        if(!matched.size)boundariesWithMatch++;
        matched.add(key);matchedWindows++;
      }
    }
  }
  function push(chunk){
    if(!chunk?.length)return;
    const b=tail.length?Buffer.concat([tail,chunk]):chunk;
    let p=0;
    while(p+PACKET<=b.length){
      if(!locked){
        if(p+PACKET>=b.length)break;
        if(b[p]!==0x47||b[p+PACKET]!==0x47){p++;continue;}
        locked=true;
      }
      if(b[p]!==0x47){locked=false;run=[];p++;continue;}
      packet(b,p);p+=PACKET;
    }
    tail=Buffer.from(b.subarray(p));
  }
  function summary(){return {scope:'exact_video_ts_payload_windows',decodedVideoVerified:false,
    sessions,comparedWindows,matchedWindows,boundariesWithMatch,currentBoundaryMatches:matched.size,
    windowPackets:RUN,retainedWindows:ring.length,comparisonLimitPackets:LIMIT,
    longestOrderedRun,currentLongestOrderedRun,packetSuppressionEnabled:false};}
  return {beginSession,push,summary};
}

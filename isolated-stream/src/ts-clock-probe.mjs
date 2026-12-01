// Passive MPEG-TS PCR evidence; never rewrites or buffers playable media.
// A clock jump is evidence of a transport discontinuity, not proof that
// decoded pictures repeated. PCR is modulo 2^33 at 90 kHz.
const PACKET=188, WRAP=2**33, MAX_PID_CLOCKS=64;
export function createTsClockProbe(){
  let tail=Buffer.alloc(0),locked=false,previous=new Map(),current=new Map();
  let samples=0,sessions=0,backwardWithin=0,forwardWithin=0,
    backwardAcross=0,forwardAcross=0,signalled=0,boundarySamples=0;
  let maxBackwardAcrossMs=0,maxForwardAcrossMs=0,lastBoundaryDeltaMs=null;
  function beginSession(){
    previous=current;current=new Map();
    tail=Buffer.alloc(0);locked=false;sessions++;lastBoundaryDeltaMs=null;
  }
  function packet(b,p){
    if(b[p+1]&0x80)return;
    const pid=((b[p+1]&31)<<8)|b[p+2],control=(b[p+3]>>4)&3;
    if(pid===8191||!(control&2))return;
    const len=b[p+4];
    if(len<1||(control===2&&len!==183)||(control===3&&len>182))return;
    const flags=b[p+5],discontinuity=!!(flags&0x80);
    if(discontinuity){
      signalled++;current.delete(pid);previous.delete(pid);
    }
    // Invalid reserved bits or PCR extension must not poison the baseline.
    if(!(flags&0x10)||len<7||(b[p+10]&0x7e)!==0x7e||
       ((b[p+10]&1)*256+b[p+11])>=300)return;
    const base=b[p+6]*2**25+b[p+7]*2**17+b[p+8]*2**9+b[p+9]*2+(b[p+10]>>7);
    if(!current.has(pid)&&current.size>=MAX_PID_CLOCKS)return;
    const inside=current.has(pid),old=inside?current.get(pid):previous.get(pid);
    previous.delete(pid);current.set(pid,base);samples++;
    if(old===undefined)return;
    // Normalize a natural 26.5-hour wrap, not a source restart.
    let delta=base-old;
    if(delta>WRAP/2)delta-=WRAP;
    if(delta< -WRAP/2)delta+=WRAP;
    if(!inside){
      boundarySamples++;
      // Clock offsets are not media age: a publisher can choose a new
      // arbitrary PCR epoch. Report magnitude without claiming replay.
      lastBoundaryDeltaMs=Math.round(delta/90);
      if(delta< -180000)maxBackwardAcrossMs=Math.max(maxBackwardAcrossMs,Math.round(-delta/90));
      if(delta>900000)maxForwardAcrossMs=Math.max(maxForwardAcrossMs,Math.round(delta/90));
    }
    if(delta< -180000){if(inside)backwardWithin++;else backwardAcross++;}
    if(delta>900000){if(inside)forwardWithin++;else forwardAcross++;}
  }
  function push(chunk){
    if(!chunk?.length)return;
    const b=tail.length?Buffer.concat([tail,chunk]):chunk;
    let p=0;
    while(p+PACKET<=b.length){
      if(!locked){
        // Require two sync bytes before accepting a new alignment.
        if(p+PACKET>=b.length)break;
        if(b[p]!==0x47||b[p+PACKET]!==0x47){p++;continue;}
        locked=true;
      }
      if(b[p]!==0x47){locked=false;p++;continue;}
      packet(b,p);p+=PACKET;
    }
    // At most one packet, solely for split-packet parsing.
    tail=Buffer.from(b.subarray(p));
  }
  function summary(){return {scope:'passive_pcr_transport_only',
    decodedVideoVerified:false,sessions,samples,boundarySamples,
    backwardWithin,forwardWithin,backwardAcross,forwardAcross,
    signalledDiscontinuities:signalled,
    lastBoundaryDeltaMs,maxBackwardAcrossMs,maxForwardAcrossMs};}
  return {beginSession,push,summary};
}

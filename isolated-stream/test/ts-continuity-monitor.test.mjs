import test from 'node:test';
import assert from 'node:assert/strict';
import {createTsContinuityMonitor} from '../src/ts-continuity-monitor.mjs';
function packet(pid,cc,{control=1,reset=false,error=false}={}){
 const b=Buffer.alloc(188,0xff);b[0]=0x47;b[1]=(pid>>8)|(error?0x80:0);b[2]=pid&255;
 b[3]=(control<<4)|cc;
 if(control===2||control===3){b[4]=control===2?183:1;b[5]=reset?0x80:0}
 return b;
}
test('V6.2 continuity counters wrap, track PIDs separately and ignore null/adaptation-only packets',()=>{
 const m=createTsContinuityMonitor(),b=Buffer.concat([
  packet(32,15),packet(42,7),packet(32,15,{control:2}),packet(8191,8),
  packet(32,0),packet(42,8),packet(32,1)]);
 const original=Buffer.from(b);m.push(b);assert.deepEqual(b,original);
 const s=m.summary();assert.equal(s.packets,7);assert.equal(s.payloadPackets,5);
 assert.equal(s.adaptationOnlyPackets,1);assert.equal(s.counterGaps,0);assert.equal(s.repeatedCounters,0);
});
test('V6.2 distinguishes gaps and repeated counter candidates from signalled resets and TEI',()=>{
 const m=createTsContinuityMonitor();
 m.push(Buffer.concat([packet(32,1),packet(32,4),packet(32,4),
  packet(32,9,{control:3,reset:true}),packet(32,10),
  packet(32,0,{error:true}),packet(32,7),packet(32,7,{control:2,reset:true}),packet(32,13)]));
 const s=m.summary();assert.equal(s.counterGaps,1);assert.equal(s.repeatedCounters,1);
 assert.equal(s.signalledResets,2);assert.equal(s.transportErrors,1);
 assert.equal(s.decodedVideoVerified,false);
});
test('V6.2 rejects unaligned input and counts invalid packets',()=>{
 const m=createTsContinuityMonitor();assert.throws(()=>m.push(Buffer.alloc(187)),/ts_continuity_unaligned/);
 m.push(Buffer.alloc(188));assert.equal(m.summary().invalidPackets,1);
});

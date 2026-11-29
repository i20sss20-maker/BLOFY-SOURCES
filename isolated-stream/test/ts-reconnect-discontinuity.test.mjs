import test from 'node:test';
import assert from 'node:assert/strict';
import {createTsReconnectDiscontinuity} from '../src/ts-reconnect-discontinuity.mjs';
function packet(pid,cc,control=1){
 const b=Buffer.alloc(188,0x55);b[0]=0x47;b[1]=(pid>>8)&31;b[2]=pid&255;b[3]=(control<<4)|cc;
 if(control&2){b[4]=control===2?183:7;b[5]=0;}
 return b;
}
test('reconnect marks each PID once without changing payload or continuity counter of source packets',()=>{
 const p=packet(256,0),q=packet(256,1),r=packet(257,7,3),n=packet(8191,2);
 const t=createTsReconnectDiscontinuity();
 const out=t.push(Buffer.concat([p,q,r,n]));
 assert.equal(out.length,5*188);
 assert.equal(out[3],0x2f);assert.equal(out[4],183);assert.equal(out[5],128);
 assert.deepEqual(out.subarray(188,376),p);assert.deepEqual(out.subarray(376,564),q);
 const expected=Buffer.from(r);expected[5]|=128;
 assert.deepEqual(out.subarray(564,752),expected);assert.deepEqual(out.subarray(752),n);
 assert.equal(t.summary().markedPids,2);assert.equal(t.summary().insertedPackets,1);
});
test('split packets are correctly assembled and incomplete session tail cannot spill into another session',()=>{
 const p=packet(256,3),q=packet(257,4);
 const t=createTsReconnectDiscontinuity({mark:false});
 assert.equal(t.push(p.subarray(0,99)).length,0);
 assert.deepEqual(t.push(Buffer.concat([p.subarray(99),q.subarray(0,12)])),p);
 t.finish();assert.equal(t.summary().discardedPartialBytes,12);
 const next=createTsReconnectDiscontinuity();
 assert.deepEqual(next.push(q).subarray(188),q);
});
test('unexpected layout passes through unchanged and stops marking',()=>{
 const bad=packet(256,1);bad[0]=0;
 const p=packet(257,2),t=createTsReconnectDiscontinuity();
 assert.deepEqual(t.push(Buffer.concat([bad,p])),Buffer.concat([bad,p]));
 assert.deepEqual(t.push(p),p);assert.equal(t.summary().passthrough,true);
});

test('malformed adaptation fields are preserved rather than marked as valid discontinuities',()=>{
 for(const [control,len] of [[2,7],[3,183]]){
  const bad=packet(256,1,control);bad[4]=len;
  const t=createTsReconnectDiscontinuity();
  assert.deepEqual(t.push(bad),bad);
  assert.equal(t.summary().passthrough,true);
  assert.equal(t.summary().markedPids,0);
 }
 const valid=packet(256,1,2),t=createTsReconnectDiscontinuity();
 assert.equal(t.push(valid)[5],128);
 assert.equal(t.summary().passthrough,false);
});

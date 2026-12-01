import test from 'node:test';
import assert from 'node:assert/strict';
import {createTsPacketFramer} from '../src/ts-packet-framer.mjs';
const packet=n=>{const p=Buffer.alloc(188,n);p[0]=0x47;p[1]=0;p[2]=32;p[3]=0x10|(n&15);return p};
test('V6.2 arbitrary HTTP chunk boundaries preserve complete TS packets byte for byte',()=>{
 const input=Buffer.concat(Array.from({length:16},(_,i)=>packet(i)));
 for(const step of [1,17,187,188,189,564,1024,4096]){
  const f=createTsPacketFramer(),out=[];
  for(let i=0;i<input.length;i+=step){const x=f.push(input.subarray(i,i+step));assert.equal(x.length%188,0);out.push(x)}
  assert.deepEqual(Buffer.concat(out),input);assert.equal(f.finish().packets,16);assert.equal(f.summary().partialBytes,0);
 }
});
test('V6.2 initial partial packet is bounded; no incomplete tail is emitted',()=>{
 const f=createTsPacketFramer(),media=Buffer.concat([packet(1),packet(2),packet(3)]);
 assert.equal(f.push(Buffer.concat([Buffer.alloc(187,0xff),media.subarray(0,500)])).length,0);
 assert.deepEqual(f.push(media.subarray(500)),media);
 assert.equal(f.summary().initialDiscarded,187);
 assert.equal(f.push(packet(4).subarray(0,150)).length,0);
 assert.equal(f.finish().partialBytes,150);
});
test('V6.2 malformed transport stops without mid-session resync or fabricated bytes',()=>{
 const f=createTsPacketFramer();
 assert.equal(f.push(Buffer.concat([packet(1),packet(2),packet(3)])).length,564);
 const bad=packet(4);bad[0]=0;
 assert.throws(()=>f.push(Buffer.concat([bad,packet(5)])),/ts_packet_framing_invalid/);
 assert.equal(f.summary().failed,true);
 assert.throws(()=>f.push(packet(6)),/ts_packet_framing_closed/);
 assert.throws(()=>createTsPacketFramer().push(Buffer.alloc(751,0)),/ts_packet_framing_invalid/);
});
test('V6.2 transport error evidence does not edit payload',()=>{
 const f=createTsPacketFramer(),a=packet(1),b=packet(2),c=packet(3);
 a[1]|=0x80;b[3]=0x32;b[4]=1;b[5]=0x80;
 const media=Buffer.concat([a,b,c]);assert.deepEqual(f.push(media),media);
 assert.equal(f.summary().transportErrorPackets,1);assert.equal(f.summary().signalledDiscontinuities,1);
 assert.equal(f.summary().timestampsRewritten,0);
});

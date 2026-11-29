import test from 'node:test';
import assert from 'node:assert/strict';
import {createTsClockProbe} from '../src/ts-clock-probe.mjs';
function pcr(base,{pid=256,discontinuity=false}={}){
 const b=Buffer.alloc(188,0xff);b[0]=0x47;b[1]=pid>>8;b[2]=pid&255;b[3]=0x20;b[4]=183;
 b[5]=0x10|(discontinuity?0x80:0);b[6]=Math.floor(base/2**25)&255;
 b[7]=Math.floor(base/2**17)&255;b[8]=Math.floor(base/2**9)&255;
 b[9]=Math.floor(base/2)&255;b[10]=(base%2)*128|0x7e;b[11]=0;return b;
}
test('PCR evidence separates within-session and reconnect regressions',()=>{
 const probe=createTsClockProbe();probe.beginSession();
 const a=Buffer.concat([pcr(900000),pcr(990000),pcr(700000)]);
 probe.push(a.subarray(0,73));probe.push(a.subarray(73));
 probe.beginSession();probe.push(Buffer.concat([pcr(100000),pcr(190000)]));
 const s=probe.summary();assert.equal(s.samples,5);assert.equal(s.backwardWithin,1);
 assert.equal(s.backwardAcross,1);assert.equal(s.boundarySamples,1);
 assert.equal(s.decodedVideoVerified,false);
});
test('clock wrap and explicit discontinuity do not count as unmarked regressions',()=>{
 const probe=createTsClockProbe();probe.beginSession();
 probe.push(Buffer.concat([pcr(2**33-45000),pcr(45000)]));
 probe.beginSession();
 probe.push(Buffer.concat([pcr(1500000,{discontinuity:true}),pcr(10000,{discontinuity:true})]));
 const s=probe.summary();assert.equal(s.backwardWithin,0);assert.equal(s.forwardWithin,0);
 assert.equal(s.backwardAcross,0);assert.equal(s.forwardAcross,0);
 assert.equal(s.signalledDiscontinuities,2);assert.equal(s.boundarySamples,0);
});
test('clock evidence does not compare different PIDs or invent a boundary sample',()=>{
 const probe=createTsClockProbe();probe.beginSession();
 probe.push(Buffer.concat([pcr(900000),pcr(990000)]));
 probe.beginSession();
 probe.push(Buffer.concat([pcr(1000,{pid:257}),pcr(2000,{pid:257})]));
 assert.equal(probe.summary().boundarySamples,0);
 assert.equal(probe.summary().backwardAcross,0);
});

test('30 virtual hours of continuous PCR crosses natural wrap without false jumps',()=>{
 const probe=createTsClockProbe();probe.beginSession();
 const wrap=2**33,step=5*90000;
 for(let seconds=0;seconds<=30*3600;seconds+=5){
  probe.push(pcr((seconds*90000)%wrap));
 }
 const s=probe.summary();
 assert.ok(s.samples>=21600);
 assert.equal(s.sessions,1);
 assert.equal(s.backwardWithin,0);
 assert.equal(s.forwardWithin,0);
 assert.equal(s.backwardAcross,0);
 assert.equal(s.forwardAcross,0);
});

test('malformed PCR reserved bits, extension and adaptation length do not poison clock baseline',()=>{
 const probe=createTsClockProbe();probe.beginSession();
 const reserved=pcr(9000000),extension=pcr(9000000),length=pcr(9000000);
 reserved[10]&=~2;extension[10]|=1;extension[11]=255;length[4]=7;
 probe.push(Buffer.concat([pcr(90000),reserved,extension,length,pcr(180000)]));
 const s=probe.summary();
 assert.equal(s.samples,2);assert.equal(s.forwardWithin,0);assert.equal(s.backwardWithin,0);
});

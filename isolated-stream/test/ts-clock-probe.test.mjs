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

test('PCR boundary magnitude reports a two minute clock reset but not playback delay',()=>{
 const probe=createTsClockProbe();
 probe.beginSession();
 probe.push(Buffer.concat([pcr(120*90000),pcr(121*90000)]));
 probe.beginSession();
 probe.push(Buffer.concat([pcr(90000),pcr(180000)]));
 let s=probe.summary();
 assert.equal(s.lastBoundaryDeltaMs,-120000);
 assert.equal(s.maxBackwardAcrossMs,120000);
 assert.equal(s.maxForwardAcrossMs,0);
 assert.equal(s.decodedVideoVerified,false);
 probe.beginSession();
 assert.equal(probe.summary().lastBoundaryDeltaMs,null);
 probe.push(Buffer.concat([pcr(32*90000),pcr(33*90000)]));
 s=probe.summary();
 assert.equal(s.lastBoundaryDeltaMs,30000);
 assert.equal(s.maxForwardAcrossMs,30000);
 assert.equal(s.maxBackwardAcrossMs,120000);
 probe.beginSession();
 probe.push(Buffer.concat([pcr(90000,{discontinuity:true}),pcr(180000)]));
 assert.equal(probe.summary().lastBoundaryDeltaMs,null);
 assert.equal(probe.summary().maxBackwardAcrossMs,120000);
});
test('PCR wrap is a normal boundary advance, not a large backward reset',()=>{
 const probe=createTsClockProbe();
 probe.beginSession();
 probe.push(Buffer.concat([pcr(2**33-90000),pcr(2**33-45000)]));
 probe.beginSession();
 probe.push(Buffer.concat([pcr(45000),pcr(90000)]));
 const s=probe.summary();
 assert.equal(s.lastBoundaryDeltaMs,1000);
 assert.equal(s.maxBackwardAcrossMs,0);
 assert.equal(s.maxForwardAcrossMs,0);
});

test('monotonic arrival versus stable PCR measures relative deficit and surplus, not screen delay',()=>{
 const probe=createTsClockProbe();probe.beginSession();
 probe.push(Buffer.concat([pcr(0),pcr(0)]),1000);
 probe.push(pcr(90000),2000);
 probe.push(pcr(180000),4000);
 probe.push(pcr(450000),5000);
 let s=probe.summary().relativeProgress;
 assert.equal(s.samples,3);
 assert.equal(s.maxDeficitMs,1000);
 assert.equal(s.maxSurplusMs,1000);
 assert.equal(s.absoluteLiveLatencyVerified,false);
 probe.push(pcr(100,{discontinuity:true}),6000);
 probe.push(pcr(90100),7000);
 s=probe.summary().relativeProgress;
 assert.equal(s.resets,1);
 assert.equal(s.samples,4);
 assert.equal(s.maxDeficitMs,1000);
 probe.beginSession();
 probe.push(Buffer.concat([pcr(50000000),pcr(50000000)]),8000);
 probe.push(pcr(50090000),9000);
 s=probe.summary().relativeProgress;
 assert.equal(s.samples,5);
 assert.equal(s.maxDeficitMs,1000);
});
test('relative PCR progression resets on unexpected jumps and reversed arrival clocks',()=>{
 const probe=createTsClockProbe();probe.beginSession();
 probe.push(Buffer.concat([pcr(0),pcr(0)]),0);
 probe.push(pcr(90000),1000);
 probe.push(pcr(3000000),2000);
 probe.push(pcr(3090000),3000);
 probe.push(pcr(3180000),2500);
 probe.push(pcr(3270000),3500);
 const s=probe.summary().relativeProgress;
 assert.equal(s.samples,3);
 assert.equal(s.resets,2);
 assert.equal(s.maxDeficitMs,0);assert.equal(s.maxSurplusMs,0);
});

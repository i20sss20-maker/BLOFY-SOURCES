import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createTsReplayProbe} from '../src/ts-replay-probe.mjs';
function pkt(n,{pid=256,start=false,cc=n,adapt=0,stream=0xe0}={}){
  const b=Buffer.alloc(188);b[0]=0x47;b[1]=(pid>>8)|(start?64:0);b[2]=pid&255;
  b[3]=0x30|(cc&15);b[4]=7;b[5]=adapt;b.fill(adapt,6,12);
  const hash=createHash('sha256').update(String(n)).digest();
  for(let i=12;i<b.length;i++)b[i]=hash[(i-12)%hash.length];
  if(start){b[12]=0;b[13]=0;b[14]=1;b[15]=stream;}
  return b;
}
function feed(p,nums,opts={}){
  const b=Buffer.concat([pkt(0,{...opts,start:true}),...nums.map((n,i)=>pkt(n,{...opts,cc:i}))]);
  for(let i=0;i<b.length;i+=97)p.push(b.subarray(i,i+97));
}
const seq=(start,count)=>Array.from({length:count},(_,i)=>start+i);
test('overlap across reconnect detected despite new PID, adaptation data and CC',()=>{
  const p=createTsReplayProbe();p.beginSession();feed(p,seq(1,40));
  p.beginSession();feed(p,seq(25,40),{pid:301,adapt:128});
  const s=p.summary();
  assert.equal(s.sessions,2);assert.equal(s.boundariesWithMatch,1);
  assert.equal(s.matchedWindows,9);assert.equal(s.decodedVideoVerified,false);
});
test('unrelated video, repetitive filler and audio do not claim overlap',()=>{
  const p=createTsReplayProbe();p.beginSession();feed(p,seq(1,40));
  p.beginSession();feed(p,seq(100,40));assert.equal(p.summary().matchedWindows,0);
  p.beginSession();feed(p,Array(40).fill(101));assert.equal(p.summary().matchedWindows,0);
  p.beginSession();feed(p,seq(100,40),{stream:0xc0});assert.equal(p.summary().matchedWindows,0);
});
test('only bounded previous-tail and new-head windows are compared',()=>{
  const p=createTsReplayProbe();p.beginSession();feed(p,seq(1,5000));
  assert.equal(p.summary().retainedWindows,2048);
  p.beginSession();feed(p,seq(1,500));assert.equal(p.summary().matchedWindows,0);
  feed(p,seq(10000,2200));feed(p,seq(4500,400));
  assert.equal(p.summary().matchedWindows,0);
  assert.equal(p.summary().retainedWindows,2048);
});
test('same-session repeated data is not a reconnect match',()=>{
  const p=createTsReplayProbe();p.beginSession();feed(p,seq(1,40));feed(p,seq(1,40));
  assert.equal(p.summary().comparedWindows,0);assert.equal(p.summary().boundariesWithMatch,0);
});


test('V5.1 ordered evidence distinguishes continuous replay from isolated or reordered windows',()=>{
 const p=createTsReplayProbe();p.beginSession();feed(p,seq(1,40));
 p.beginSession();feed(p,seq(25,40));
 assert.equal(p.summary().currentLongestOrderedRun,9);
 assert.equal(p.summary().packetSuppressionEnabled,false);
 const q=createTsReplayProbe();q.beginSession();feed(q,seq(1,60));
 q.beginSession();feed(q,[...seq(40,8),999,...seq(10,8),998,...seq(25,8)]);
 assert.equal(q.summary().matchedWindows,3);
 assert.equal(q.summary().currentLongestOrderedRun,1);
 assert.equal(q.summary().decodedVideoVerified,false);
});

test('V5.1 ordered replay evidence remains correct after the bounded ring wraps',()=>{
 const p=createTsReplayProbe();p.beginSession();feed(p,seq(1,5000));
 p.beginSession();feed(p,seq(4977,40));
 assert.equal(p.summary().currentLongestOrderedRun,17);
 assert.equal(p.summary().retainedWindows,33);
});

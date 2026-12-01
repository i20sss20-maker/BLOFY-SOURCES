import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createLiveFanout} from '../src/live-fanout.mjs';

const scope='12345678-1234-4234-8234-123456789abc';
const ts=Buffer.alloc(188*3,0x31);
for(let i=0;i<ts.length;i+=188)ts[i]=0x47;
async function until(fn){
 const start=Date.now();
 while(Date.now()-start<5000){if(fn())return;await new Promise(r=>setTimeout(r,10))}
 throw Error('v6_source_core_timeout');
}
async function harness(callback,{idleMs=30,quota=3,maxFeeds=8}={}){
 let releaseA,releaseB;
 const calls=[];
 const fanout=createLiveFanout({maxFeeds,idleMs,firstByteTimeoutMs:5000,
  readIdleTimeoutMs:10000,lookup:async()=>[{address:'8.8.8.8',family:4}],
  fetchImpl:async url=>{
   const name=new URL(url).pathname.slice(1);
   calls.push(name);
   return new Response(new ReadableStream({
    start(c){c.enqueue(new Uint8Array(ts))},
    cancel(){
     if(name==='a')return new Promise(r=>{releaseA=r});
     if(name==='b')return new Promise(r=>{releaseB=r});
    }
   }),{headers:{'content-type':'video/mp2t'}});
  }
 });
 const server=http.createServer((req,res)=>{
  const path=new URL(req.url,'http://localhost');
  void fanout.handle(req,res,'https://licensed.example'+path.pathname,{
   licensedSourceId:scope,providerMaxConcurrentFeeds:Number(path.searchParams.get('quota')||quota)
  });
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:'+server.address().port;
 const responses=[];
 async function open(path){const r=await fetch(base+'/'+path);responses.push(r);return r}
 try{await callback({open,fanout,calls,releaseA:()=>releaseA?.(),releaseB:()=>releaseB?.()})}
 finally{
  await Promise.allSettled(responses.map(r=>r.body?.cancel()));
  fanout.close();await new Promise(r=>setTimeout(r,10));releaseA?.();releaseB?.();
  server.closeAllConnections();await new Promise(r=>server.close(r));
 }
}

test('V6 uses a verified spare slot while another channel cancellation is pending', {timeout:12000},async()=>{
 await harness(async({open,fanout,calls,releaseA})=>{
  const a=await open('a'),b=await open('b');
  assert.equal(a.status,200);assert.equal(b.status,200);
  await a.body.cancel();
  await until(()=>fanout.stats().pendingSourceReleaseSlots===1);
  const c=await open('c');
  assert.equal(c.status,200);
  assert.deepEqual(calls,['a','b','c']);
  assert.equal(fanout.stats().reservedLicensedFeedSlots,3);
  assert.equal(fanout.stats().viewers,2);
  const blocked=await open('d');
  assert.equal(blocked.status,503);
  assert.equal((await blocked.json()).code,'fanout_source_handoff_pending');
  assert.equal(calls.length,3);
  releaseA();
  await until(()=>fanout.stats().pendingSourceReleaseSlots===0);
  const d=await open('d');assert.equal(d.status,200);
  assert.equal(fanout.stats().reservedLicensedFeedSlots,3);
 });
});

test('V6 tracks two pending releases separately and never forgets their stricter quota', {timeout:12000},async()=>{
 await harness(async({open,fanout,calls,releaseA,releaseB})=>{
  const a=await open('a'),b=await open('b');
  await Promise.all([a.body.cancel(),b.body.cancel()]);
  await until(()=>fanout.stats().pendingSourceReleaseSlots===2);
  assert.equal(fanout.stats().pendingSourceHandoffs,1);
  const denied=await open('c?quota=4');
  assert.equal(denied.status,503);
  assert.equal(calls.length,2);
  releaseB();
  await until(()=>fanout.stats().pendingSourceReleaseSlots===1);
  const c=await open('c?quota=4');assert.equal(c.status,200);
  assert.equal(fanout.stats().reservedLicensedFeedSlots,2);
  // Still cannot open a duplicate of a retiring channel even under a larger grant.
  const duplicate=await open('a?quota=4');assert.equal(duplicate.status,503);
  assert.equal(calls.filter(x=>x==='a').length,1);
  releaseA();
  await until(()=>fanout.stats().pendingSourceReleaseSlots===0);
 },{quota:2});
});

test('V6 keeps an idle warm feed when capacity exists and reuses it on rejoin', {timeout:12000},async()=>{
 await harness(async({open,fanout,calls})=>{
  const a=await open('a');await a.body.cancel();
  await until(()=>fanout.stats().viewers===0);
  const b=await open('b');assert.equal(b.status,200);
  const joined=await open('a');assert.equal(joined.status,200);
  assert.deepEqual(calls,['a','b']);
  assert.equal(fanout.stats().pendingSourceReleaseSlots,0);
 },{idleMs:4000});
});

test('V6 wakes on any confirmed release, even with an older slot stuck', {timeout:12000},async()=>{
 await harness(async({open,fanout,calls,releaseA,releaseB})=>{
  const a=await open('a');
  await a.body.cancel();
  await until(()=>fanout.stats().pendingSourceReleaseSlots===1);
  const b=await open('b');
  await b.body.cancel();
  await until(()=>fanout.stats().pendingSourceReleaseSlots===2);
  const waits=fanout.stats().sourceHandoffWaits;
  const incoming=open('c');
  await until(()=>fanout.stats().sourceHandoffWaits>waits);
  releaseB();
  const c=await incoming;
  assert.equal(c.status,200);
  assert.deepEqual(calls,['a','b','c']);
  assert.equal(fanout.stats().pendingSourceReleaseSlots,1);
  assert.equal(fanout.stats().reservedLicensedFeedSlots,2);
  releaseA();
 },{quota:2});
});

test('V6 lower quota on same-channel join constrains later admissions without evicting viewers', {timeout:12000},async()=>{
 await harness(async({open,fanout,calls})=>{
  const a=await open('c');
  const joined=await open('c?quota=1');
  assert.equal(a.status,200);assert.equal(joined.status,200);
  const rejected=await open('d?quota=3');
  assert.equal(rejected.status,503);
  assert.equal((await rejected.json()).code,'fanout_source_channel_limit');
  assert.deepEqual(calls,['c']);
  assert.equal(fanout.stats().viewers,2);
  assert.equal(fanout.stats().reservedLicensedFeedSlots,1);
 });
});

test('V6 process feed budget counts unresolved licensed retirements across capacity admissions',{timeout:12000},async()=>{
 await harness(async({open,fanout,calls,releaseA})=>{
  const a=await open('a');assert.equal(a.status,200);
  await a.body.cancel();
  await until(()=>fanout.stats().pendingSourceReleaseSlots===1);
  assert.equal(fanout.stats().occupiedFeedSlots,1);
  const b=await open('b');assert.equal(b.status,200);
  assert.equal(fanout.stats().occupiedFeedSlots,2);
  const blocked=await open('c');assert.equal(blocked.status,503);
  assert.equal(await blocked.text(),'fanout_capacity_reached');
  assert.deepEqual(calls,['a','b']);
  releaseA();await until(()=>fanout.stats().pendingSourceReleaseSlots===0);
  const c=await open('c');assert.equal(c.status,200);
  assert.equal(fanout.stats().occupiedFeedSlots,2);
  assert.equal(fanout.stats().viewers,2);
 },{quota:5,maxFeeds:2});
});

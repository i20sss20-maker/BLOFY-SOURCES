import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createEdgeDistributor} from '../src/edge-distributor.mjs';
const ts=Buffer.alloc(188*3,0x31);for(let i=0;i<ts.length;i+=188)ts[i]=0x47;
const nextTs=Buffer.from(ts);nextTs[10]=0x62;
const baseConfig={localEdge:'engine-01',origins:{'engine-02':{
 base:'https://origin.example',secret:'edge-test-012345678901234567890123456789'}},
 authorizeViewer:async req=>req.headers['x-test-auth']==='yes'};
async function until(fn){const start=Date.now();while(Date.now()-start<4000){
 if(fn())return;await new Promise(r=>setTimeout(r,10))}throw Error('edge_distributor_timeout')}
async function readPrefix(reader,size){
 const parts=[];let total=0;
 while(total<size){
  const part=await reader.read();assert.equal(part.done,false);
  parts.push(Buffer.from(part.value));total+=part.value.length;
 }
 assert.equal(total,size,'no unexpected extra media bytes');
 return Buffer.concat(parts);
}
async function harness(run,options={}){
 let calls=0,epoch=7,upstream,cancelled=0;
 const d=createEdgeDistributor({...baseConfig,getRoute:async()=>({origin:'engine-02',epoch,grant:'synthetic'}),
 fetchImpl:async(url,opts)=>{
  calls++;assert.equal(url,'https://origin.example/internal/v6/edge-media/channel_42');
  assert.equal(opts.redirect,'error');
  return new Response(new ReadableStream({start(c){
   upstream=c;c.enqueue(new Uint8Array(ts));
   opts.signal.addEventListener('abort',()=>{try{c.close()}catch{}},{once:true});
  },cancel(){cancelled++}}),{headers:{'content-type':'video/mp2t'}});
 },...options});
 const s=http.createServer((req,res)=>void d.handle(req,res,'channel_42'));
 s.listen(0,'127.0.0.1');await once(s,'listening');
 const url='http://127.0.0.1:'+s.address().port,readers=[];
 const open=(auth='yes')=>fetch(url,{headers:{'x-test-auth':auth}});
 const reader=r=>{const rd=r.body.getReader();readers.push(rd);return rd};
 try{await run({d,open,reader,calls:()=>calls,flip:()=>epoch++,emit:(bytes=ts)=>upstream.enqueue(new Uint8Array(bytes)),
  end:()=>upstream.close(),cancelled:()=>cancelled})}
 finally{d.close();await Promise.allSettled(readers.map(r=>r.cancel()));
  s.closeAllConnections();await new Promise(r=>s.close(r))}
}
test('V6.1 edge shares one origin request for 12 independently authorized viewers', {timeout:12000},async()=>{
 await harness(async h=>{
  const first=await h.open(),a=h.reader(first);
  assert.equal(first.status,200);
  assert.deepEqual(await readPrefix(a,ts.length),ts);
  const incoming=Array.from({length:11},()=>h.open());
  await until(()=>h.d.stats().viewers===12);
  h.emit(nextTs);
  const responses=await Promise.all(incoming);
  const newcomers=responses.map(h.reader),readers=[a,...newcomers];
  assert.ok(responses.every(r=>r.status===200));
  // HTTP reads may split or coalesce writes. Compare exact byte sequences
  // including the initial bootstrap and distinct subsequent live packet.
  assert.deepEqual(await readPrefix(a,nextTs.length),nextTs);
  const expected=Buffer.concat([ts,nextTs]);
  const pieces=await Promise.all(newcomers.map(r=>readPrefix(r,expected.length)));
  for(const bytes of pieces)assert.deepEqual(bytes,expected);
  assert.equal(h.calls(),1);assert.equal(h.d.stats().providerConnectionsOpened,0);
  await Promise.all(readers.map(r=>r.cancel()));
  await until(()=>h.d.stats().activeFeeds===0&&h.d.stats().viewers===0);
 });
});
test('V6.1 edge refuses unauthorized viewers and changed epoch without replacing active feed',async()=>{
 await harness(async h=>{
  const denied=await h.open('no');assert.equal(denied.status,403);await denied.text();
  assert.equal(h.calls(),0);
  const first=await h.open(),a=h.reader(first);await a.read();
  h.flip();
  const conflict=await h.open();assert.equal(conflict.status,503);await conflict.text();
  assert.equal(h.calls(),1);assert.equal(h.d.stats().viewers,1);
  h.emit();assert.equal((await a.read()).done,false);
 });
});
test('V6.1 edge rejects unconfigured origin and never falls back to provider',async()=>{
 await harness(async h=>{
  const r=await h.open();assert.equal(r.status,403);await r.text();assert.equal(h.calls(),0);
 },{getRoute:async()=>({origin:'unknown',epoch:7,grant:'x'})});
 assert.throws(()=>createEdgeDistributor({...baseConfig,getRoute:async()=>null,
  origins:{'engine-02':{base:'http://origin.example',secret:'x'.repeat(32)}}}));
});
test('V6.1 edge caps viewer admission without disconnecting existing viewer',async()=>{
 await harness(async h=>{
  const a=h.reader(await h.open());await a.read();
  const rejected=await h.open();assert.equal(rejected.status,503);await rejected.text();
  assert.equal(h.calls(),1);assert.equal(h.d.stats().viewers,1);
 },{maxViewers:1});
});

test('V6.1 closing the edge returns a bounded error to pending admissions', {timeout:5000},async()=>{
 await harness(async h=>{
  const pending=h.open();
  await until(()=>h.d.stats().pendingAdmissions===1);
  h.d.close();
  const reply=await pending;assert.equal(reply.status,503);
  assert.equal((await reply.json()).code,'edge_closed');
  assert.equal(h.calls(),0);
 },{getRoute:()=>new Promise(()=>{}),routeTimeoutMs:500});
});

test('V6.1 retiring origin request reserves its slot until cleanup settles', {timeout:8000},async()=>{
 let release,started=0;
 await harness(async h=>{
  const r=await h.open(),a=h.reader(r);await a.read();
  await a.cancel();
  await until(()=>h.d.stats().retiringFeeds===1);
  const blocked=await h.open();assert.equal(blocked.status,503);
  assert.equal((await blocked.json()).code,'edge_origin_release_pending');
  assert.equal(started,1);
  release();
  await until(()=>h.d.stats().retiringFeeds===0);
  const b=h.reader(await h.open());await b.read();assert.equal(started,2);
 },{fetchImpl:async(url,opts)=>{
  started++;
  return new Response(new ReadableStream({
   start(c){c.enqueue(new Uint8Array(ts));opts.signal.addEventListener('abort',()=>{
    // Native fetch aborts its read; model that failure without closing the
    // stream by holding cancellation until the test explicitly confirms it.
    if(started===1){release=()=>c.close()}else{try{c.close()}catch{}}
   },{once:true})}
  }),{headers:{'content-type':'video/mp2t'}});
 }});
});

test('V6.2 framed edge joins from contiguous whole-packet bootstrap without changing existing viewer bytes',{timeout:12000},async()=>{
 await harness(async h=>{
  const a=h.reader(await h.open());assert.deepEqual(await readPrefix(a,ts.length),ts);
  h.emit(nextTs.subarray(0,100));h.emit(nextTs.subarray(100));
  assert.deepEqual(await readPrefix(a,nextTs.length),nextTs);
  const b=h.reader(await h.open());
  // 800 byte budget retains the last four packets, not the entire prior burst.
  const expected=Buffer.concat([ts.subarray(376),nextTs]);
  assert.deepEqual(await readPrefix(b,expected.length),expected);
  assert.equal(h.calls(),1);assert.equal(h.d.stats().joinBootstrapHits,1);
  await Promise.all([a.cancel(),b.cancel()]);
  await until(()=>h.d.stats().integrity.completed.sessions===1);
  assert.equal(h.d.stats().integrity.completed.packets,6);
 },{transportIntegrity:true,bootstrapBytes:800});
});

test('V6.5 edge performance counters measure shared arrival and fanout separately',async()=>{
 await harness(async h=>{
  const a=h.reader(await h.open());await readPrefix(a,ts.length);
  const b=h.reader(await h.open());await readPrefix(b,ts.length);
  const p=h.d.stats().performance;
  assert.equal(p.firstMediaSamples,1);assert.equal(p.mediaBytes,ts.length);
  assert.equal(p.viewerBytesQueued,ts.length*2);assert.equal(p.peakViewers,2);
  assert.equal(p.peakFeeds,1);assert.equal(p.viewerPlaybackVerified,false);
  assert.equal(h.calls(),1);
 });
});

test('V6.4 stalled channel times out independently while another channel continues', {timeout:8000},async()=>{
 const streams=new Map(),calls=new Map();
 const d=createEdgeDistributor({...baseConfig,firstByteMs:300,idleReadMs:1000,
  getRoute:async()=>({origin:'engine-02',epoch:7,grant:'fixture'}),
  fetchImpl:async(url,opts)=>{
   const id=url.split('/').at(-1);calls.set(id,(calls.get(id)||0)+1);
   return new Response(new ReadableStream({start(c){
    streams.set(id,c);
    if(id==='healthy')c.enqueue(ts);
    // The stalled transport deliberately ignores cancellation until cleanup.
    if(id==='healthy')opts.signal.addEventListener('abort',()=>{try{c.close()}catch{}},{once:true});
   }}),{headers:{'content-type':'video/mp2t'}});
  }});
 const s=http.createServer((req,res)=>void d.handle(req,res,req.url.slice(1)));
 s.listen(0,'127.0.0.1');await once(s,'listening');
 const open=id=>fetch('http://127.0.0.1:'+s.address().port+'/'+id,{headers:{'x-test-auth':'yes'}});
 let healthy;
 try{
  const waiting=open('stalled');
  healthy=(await open('healthy')).body.getReader();
  assert.deepEqual(await readPrefix(healthy,ts.length),ts);
  const failed=await waiting;assert.equal(failed.status,503);await failed.text();
  assert.equal(d.stats().retiringFeeds,1);
  const blocked=await open('stalled');assert.equal(blocked.status,503);
  assert.equal((await blocked.json()).code,'edge_origin_release_pending');
  streams.get('healthy').enqueue(nextTs);
  assert.deepEqual(await readPrefix(healthy,nextTs.length),nextTs);
  assert.equal(calls.get('healthy'),1);assert.equal(calls.get('stalled'),1);
  assert.equal(d.stats().viewers,1);assert.equal(d.stats().performance.firstMediaTimeouts,1);
  streams.get('stalled').close();await until(()=>d.stats().retiringFeeds===0);
 }finally{d.close();try{streams.get('stalled')?.close()}catch{};await healthy?.cancel().catch(()=>{});
  s.closeAllConnections();await new Promise(r=>s.close(r))}
});
test('V6.4 rejected nonterminal reader cancellation quarantines retiring slot', {timeout:8000},async()=>{
 // A pending read resolves after deadline, then its cancel hook fails.
 let upstream;
 await harness(async h=>{
  const r=await h.open();const a=h.reader(r);await a.read();
  await a.cancel();await until(()=>h.d.stats().retiringFeeds===1);
  upstream.enqueue(nextTs);
  await until(()=>h.d.stats().unconfirmedOriginCleanup===1);
  assert.equal(h.d.stats().retiringFeeds,1);
  const blocked=await h.open();assert.equal(blocked.status,503);
  assert.equal((await blocked.json()).code,'edge_origin_release_pending');
 },{fetchImpl:async()=>new Response(new ReadableStream({start(c){upstream=c;c.enqueue(ts)},
  cancel(){throw Error('release_unknown')}}),{headers:{'content-type':'video/mp2t'}})});
});

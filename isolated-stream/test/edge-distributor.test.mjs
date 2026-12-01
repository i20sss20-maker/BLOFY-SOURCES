import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createEdgeDistributor} from '../src/edge-distributor.mjs';
const ts=Buffer.alloc(188*3,0x31);for(let i=0;i<ts.length;i+=188)ts[i]=0x47;
const baseConfig={localEdge:'engine-01',origins:{'engine-02':{
 base:'https://origin.example',secret:'edge-test-012345678901234567890123456789'}},
 authorizeViewer:async req=>req.headers['x-test-auth']==='yes'};
async function until(fn){const start=Date.now();while(Date.now()-start<4000){
 if(fn())return;await new Promise(r=>setTimeout(r,10))}throw Error('edge_distributor_timeout')}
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
 try{await run({d,open,reader,calls:()=>calls,flip:()=>epoch++,emit:()=>upstream.enqueue(new Uint8Array(ts)),
  end:()=>upstream.close(),cancelled:()=>cancelled})}
 finally{d.close();await Promise.allSettled(readers.map(r=>r.cancel()));
  s.closeAllConnections();await new Promise(r=>s.close(r))}
}
test('V6.1 edge shares one origin request for 12 independently authorized viewers', {timeout:12000},async()=>{
 await harness(async h=>{
  const first=await h.open(),a=h.reader(first);
  assert.equal(first.status,200);assert.equal((await a.read()).done,false);
  const incoming=Array.from({length:11},()=>h.open());
  await until(()=>h.d.stats().viewers===12);
  h.emit();
  const responses=await Promise.all(incoming);
  const readers=[a,...responses.map(h.reader)];
  assert.ok(responses.every(r=>r.status===200));
  const pieces=await Promise.all(readers.map(r=>r.read()));
  assert.ok(pieces.every(p=>!p.done&&Buffer.compare(Buffer.from(p.value),ts)===0));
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

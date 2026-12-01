// Local TCP/HTTP load regression: no external provider or customer data.
// Each synthetic licensed source owns one sequential upstream reader.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createLiveFanout} from '../src/live-fanout.mjs';

test('V5.2 150 local HTTP readers across six independent feeds survive two simultaneous EOFs at 4 MiB',{timeout:30000},async()=>{
 const keys=['a','b','c','d','e','f'];
 const scopes=Object.fromEntries(keys.map((k,i)=>[k,'550e8400-e29b-41d4-a716-44665544000'+i]));
 const zero=()=>Object.fromEntries(keys.map(k=>[k,0]));
 const writers={},starts=zero(),active=zero(),peak=zero();
 const broker=createLiveFanout({
  maxFeeds:6,maxViewersPerFeed:64,maxTotalViewers:180,maxViewerQueueBytes:4*1024*1024,
  reconnectOnUpstreamEnd:true,adaptiveFlapPacing:true,smartBootstrap:true,progressAwarePacing:true,
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  acquireIngressHold:async()=>({ok:true,close:async()=>true}),
  fetchImpl:async url=>{
   const k=url.pathname.slice(-4,-3);starts[k]++;active[k]++;peak[k]=Math.max(peak[k],active[k]);
   let ended=false;const finish=()=>{if(!ended){ended=true;active[k]--;}};
   return new Response(new ReadableStream({
    start(controller){writers[k]={controller,close(){finish();controller.close()}}},
    cancel(){finish()}
   }),{headers:{'content-type':'video/mp2t'}});
  }
 });
 const srv=http.createServer((req,res)=>{
  const k=req.url.slice(1);
  if(!keys.includes(k)){res.writeHead(404);res.end();return;}
  void broker.handle(req,res,'https://licensed.example/live/account/'+k+'.ts',
   {licensedSourceId:scopes[k],providerMaxConcurrentFeeds:1});
 });
 srv.listen(0,'127.0.0.1');await once(srv,'listening');
 const url='http://127.0.0.1:'+srv.address().port,abort=new AbortController();
 const timer=setTimeout(()=>abort.abort(),25000);
 const pending=[],readers=[];
 const until=async fn=>{
  const deadline=performance.now()+8000;
  while(!fn()&&performance.now()<deadline)await new Promise(r=>setTimeout(r,10));
  assert.ok(fn(),'bounded local TCP progress');
 };
 const payload=(k,round)=>{
  const b=Buffer.alloc(188*1024,round);
  for(let p=0;p<b.length;p+=188){b[p]=0x47;b[p+1]=0;b[p+2]=k.charCodeAt(0);b[p+3]=0x10|((p/188)&15);}
  return b;
 };
 const readExactly=async(reader,expected)=>{
  let offset=0;
  while(offset<expected.length){
   const {done,value}=await reader.read();assert.equal(done,false);
   assert.ok(offset+value.length<=expected.length);
   assert.deepEqual(Buffer.from(value),expected.subarray(offset,offset+value.length));
   offset+=value.length;
  }
 };
 try{
  for(const k of keys)for(let i=0;i<25;i++){
   const p=fetch(url+'/'+k,{signal:abort.signal});
   // Observe rejections even if the admission assertion fails before await.
   p.catch(()=>{});pending.push({k,p});
  }
  await until(()=>broker.stats().viewers===150&&Object.keys(writers).length===6);
  for(const k of keys)writers[k].controller.enqueue(payload(k,1));
  for(const {k,p} of pending){
   const response=await p;assert.equal(response.status,200);
   readers.push({k,r:response.body.getReader()});
  }
  await Promise.all(readers.map(({k,r})=>readExactly(r,payload(k,1))));
  const recovering=['a','d'],healthy=keys.filter(k=>!recovering.includes(k));
  const old=Object.fromEntries(recovering.map(k=>[k,writers[k]]));
  for(const k of recovering)old[k].close();
  for(const k of healthy)writers[k].controller.enqueue(payload(k,2));
  await Promise.all(readers.filter(x=>healthy.includes(x.k)).map(({k,r})=>readExactly(r,payload(k,2))));
  await until(()=>recovering.every(k=>writers[k]!==old[k]));
  for(const k of recovering)writers[k].controller.enqueue(payload(k,2));
  await Promise.all(readers.filter(x=>recovering.includes(x.k)).map(({k,r})=>readExactly(r,payload(k,2))));
  // One more round after recovery on every feed, checking channel identity.
  for(const k of keys)writers[k].controller.enqueue(payload(k,3));
  await Promise.all(readers.map(({k,r})=>readExactly(r,payload(k,3))));
  const stats=broker.stats();
  assert.equal(stats.viewers,150);assert.equal(stats.activeFeeds,6);
  assert.equal(stats.reconnectRecovered,2);assert.equal(stats.slowViewerDisconnects,0);
  assert.deepEqual(starts,{a:2,b:1,c:1,d:2,e:1,f:1});
  assert.deepEqual(peak,Object.fromEntries(keys.map(k=>[k,1])));
  assert.equal(stats.maxViewerQueueBytes,4*1024*1024);
  assert.equal(stats.viewerBytesQueued,150*3*188*1024);
 }finally{
  clearTimeout(timer);abort.abort();broker.close();srv.closeAllConnections();
  await Promise.allSettled(pending.map(x=>x.p));
  await new Promise(r=>srv.close(r));
 }
});

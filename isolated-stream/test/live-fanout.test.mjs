import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once,EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {createRelayBroker,relayViewerQueueLimit} from '../src/relay-broker.mjs';
import {createLiveFanout,relayRetryDelayMs,relayOutageDelayMs,liveAccountCollisionEvidence,relayViewerPaceDeadline,relayFlapDelayMs,relayFlapStreak,alignedTsBootstrap,keyframeBootstrapSuffix} from '../src/live-fanout.mjs';

test('concurrent feed retries are staggered and remain bounded',()=>{
  assert.equal(relayRetryDelayMs(1,1,1),250);
  assert.equal(relayRetryDelayMs(2,1,1),500);
  assert.notEqual(relayRetryDelayMs(1,1,2),relayRetryDelayMs(1,2,2));
  for(let channel=1;channel<=64;channel++){
    const delays=[1,2,3,4,5].map(attempt=>relayRetryDelayMs(attempt,channel,2));
    assert.ok(delays[0]>=250&&delays[0]<=400);
    assert.ok(delays.every(delay=>delay<=2000));
    assert.ok(delays.every((delay,i)=>i===0||delay>=delays[i-1]));
  }
});

test('first clean EOF recovers faster while repeated failures retain backoff',()=>{
  const end='fanout_upstream_ended';
  assert.equal(relayRetryDelayMs(1,1,1,end,8000),100);
  assert.equal(relayRetryDelayMs(1,1,1,end,7999),250);
  assert.equal(relayRetryDelayMs(2,1,1,end,8000),500);
  assert.equal(relayRetryDelayMs(1,1,1,'other_transport'),250);
  const delays=[1,2,3,4].map(channel=>relayRetryDelayMs(1,channel,4,end,8000));
  assert.ok(delays.every(delay=>delay>=100&&delay<=175));
  assert.equal(new Set(delays).size,4);
  assert.ok(relayRetryDelayMs(2,1,4,end,8000)>=500);
});

const SOURCE='https://licensed.example/live/a/b/channel.ts';
const packet=Buffer.alloc(188*3,0x11);
for(let i=0;i<packet.length;i+=188)packet[i]=0x47;
async function service(fn,options={}){
  const broker=createLiveFanout({lookup:async()=>[{address:'8.8.8.8',family:4}],...options});
  const srv=http.createServer((req,res)=>void broker.handle(req,res,SOURCE));
  srv.listen(0,'127.0.0.1');await once(srv,'listening');
  try{await fn('http://127.0.0.1:'+srv.address().port,broker)}
  finally{broker.close();srv.closeAllConnections();await new Promise(ok=>srv.close(ok))}
}
test('two simultaneous viewers use one provider GET, with a bounded disconnect',async()=>{
  let upstreamCalls=0,emitter;
  const upstream=new ReadableStream({start(controller){emitter=controller}});
  await service(async(base,broker)=>{
    const a=fetch(base+'/live');
    // Give the source request a chance to attach before adding viewer B.
    await new Promise(resolve=>setTimeout(resolve,25));
    const b=fetch(base+'/live');
    await new Promise(resolve=>setTimeout(resolve,25));
    emitter.enqueue(new Uint8Array(packet));
    const [ra,rb]=await Promise.all([a,b]);
    assert.equal(ra.status,200);assert.equal(rb.status,200);
    assert.equal(upstreamCalls,1);
    assert.equal(broker.stats().activeFeeds,1);
    assert.equal(broker.stats().viewers,2);
    const readers=[ra.body.getReader(),rb.body.getReader()];
    const received=await Promise.all(readers.map(r=>r.read()));
    for(const result of received)assert.equal(Buffer.compare(Buffer.from(result.value),packet),0);
    await Promise.all(readers.map(r=>r.cancel().catch(()=>{})));
  },{fetchImpl:async(_url,opt)=>{
    upstreamCalls++;
    assert.equal(opt.redirect,'manual');
    return new Response(upstream,{status:200,headers:{'content-type':'video/mp2t'}});
  }});
});
test('invalid capacities and non-media provider replies fail closed',async()=>{
  assert.throws(()=>createLiveFanout({maxFeeds:0}),/fanout_capacity_invalid/);
  assert.throws(()=>createLiveFanout({maxViewersPerFeed:1000}),/fanout_capacity_invalid/);
  await service(async base=>{
    const r=await fetch(base+'/live');
    assert.equal(r.status,502);
    assert.doesNotMatch(await r.text(),/licensed\.example|channel\.ts/);
  },{fetchImpl:async()=>new Response('<html>denied</html>',{
    status:200,headers:{'content-type':'text/html'}
  })});
});

test('ten simulated viewers receive the same source media from one upstream call',async()=>{
  let upstreamCalls=0,emitter;
  const upstream=new ReadableStream({start(controller){emitter=controller}});
  await service(async(base,broker)=>{
    const viewers=Array.from({length:10},()=>fetch(base+'/live'));
    for(let n=0;n<100&&broker.stats().viewers<10;n++){
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.equal(broker.stats().viewers,10);
    emitter.enqueue(new Uint8Array(packet));
    const responses=await Promise.all(viewers);
    assert.ok(responses.every(r=>r.status===200));
    const readers=responses.map(r=>r.body.getReader());
    const chunks=await Promise.all(readers.map(r=>r.read()));
    assert.ok(chunks.every(x=>Buffer.compare(Buffer.from(x.value),packet)===0));
    assert.equal(upstreamCalls,1);
    await Promise.all(readers.map(r=>r.cancel().catch(()=>{})));
  },{fetchImpl:async()=>{upstreamCalls++;
    return new Response(upstream,{headers:{'content-type':'video/mp2t'}});
  }});
});

test('fifty concurrent simulated viewers share exactly one provider response',async()=>{
  let upstreamCalls=0,emitter;
  const upstream=new ReadableStream({start(controller){emitter=controller}});
  await service(async(base,broker)=>{
    const requests=Array.from({length:50},()=>fetch(base+'/live'));
    for(let n=0;n<150&&broker.stats().viewers<50;n++)
      await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(broker.stats().viewers,50);
    emitter.enqueue(new Uint8Array(packet));
    const responses=await Promise.all(requests);
    assert.ok(responses.every(r=>r.status===200));
    const readers=responses.map(r=>r.body.getReader());
    const data=await Promise.all(readers.map(r=>r.read()));
    assert.ok(data.every(d=>Buffer.compare(Buffer.from(d.value),packet)===0));
    assert.equal(upstreamCalls,1);
    assert.equal(broker.stats().activeFeeds,1);
    await Promise.all(readers.map(r=>r.cancel().catch(()=>{})));
  },{maxViewersPerFeed:128,fetchImpl:async()=>{
    upstreamCalls++;return new Response(upstream,{
      headers:{'content-type':'video/mp2t'}
    });
  }});
});
test('stalled TS provider is evicted and does not pin viewer sessions',async()=>{
  let controller;
  await service(async(base,broker)=>{
    const response=await fetch(base+'/live');
    assert.equal(response.status,200);
    await response.body.getReader().read();
    for(let n=0;n<80&&broker.stats().activeFeeds>0;n++)
      await new Promise(resolve=>setTimeout(resolve,10));
    assert.equal(broker.stats().activeFeeds,0);
  },{readIdleTimeoutMs:75,fetchImpl:async()=>{
    const source=new ReadableStream({start(c){
      controller=c;c.enqueue(new Uint8Array(packet));
    }});
    return new Response(source,{headers:{'content-type':'video/mp2t'}});
  }});
});

test('provider failure cools only its shared feed, prevents retry storms and limits disclosure',async()=>{
  let calls=0,now=1000;
  await service(async(base,broker)=>{
    const first=await fetch(base+'/live');
    assert.equal(first.status,502);
    assert.equal((await first.json()).code,'fanout_source_unavailable');
    assert.equal(calls,1);
    const fastRetry=await fetch(base+'/live');
    assert.equal(fastRetry.status,503);
    assert.equal(fastRetry.headers.get('retry-after'),'1');
    assert.equal((await fastRetry.json()).code,'fanout_source_cooling_down');
    assert.equal(calls,1);
    assert.equal(broker.stats().providerFailures,1);
    assert.equal(broker.stats().cooldownRejections,1);
    assert.equal(broker.stats().cooldownFeeds,1);
    assert.equal(JSON.stringify(broker.stats()).includes('licensed.example'),false);
    now+=50;
    const attemptedAgain=await fetch(base+'/live');
    assert.equal(attemptedAgain.status,502);
    assert.equal(calls,2);
    assert.equal(broker.stats().providerFailures,2);
    now+=50;
    const exponential=await fetch(base+'/live');
    assert.equal(exponential.status,503);
    assert.equal(calls,2,'second failure must back off longer');
    now+=51;
    const third=await fetch(base+'/live');
    assert.equal(third.status,502);
    assert.equal(calls,3);
  },{clock:()=>now,providerCooldownMs:50,maxProviderCooldownMs:500,
    fetchImpl:async()=>{calls++;return new Response('unavailable',{status:503})}});
});
test('provider cool-down settings are strictly bounded',()=>{
  assert.throws(()=>createLiveFanout({providerCooldownMs:0}),/fanout_capacity_invalid/);
  assert.throws(()=>createLiveFanout({
    providerCooldownMs:3000,maxProviderCooldownMs:1000}),/fanout_capacity_invalid/);
});

test('fanout failure report classifies provider denials without leaking source details',async()=>{
 const {createServer}=await import('node:http');
 const fanout=createLiveFanout({
   fetchImpl:async()=>new Response('denied',{status:403}),
   lookup:async()=>[{address:'8.8.8.8',family:4}]
 });
 const server=createServer((req,res)=>void fanout.handle(req,res,
   'https://provider.example/live/account/private/12.ts'));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
   const res=await fetch('http://127.0.0.1:'+server.address().port+'/live');
   assert.equal(res.status,502);
   const stats=fanout.stats();
   assert.equal(stats.failureReasons.provider_denied,1);
   assert.doesNotMatch(JSON.stringify(stats),/provider.example|account|private|12.ts/);
 }finally{
   fanout.close();server.closeAllConnections();await new Promise(r=>server.close(r));
 }
});


test('provider same-origin redirect preserves one shared live TS feed',async()=>{
 const visited=[];let feed;
 const upstream=new ReadableStream({start(c){feed=c;}});
 await service(async(base,fanout)=>{
  const promises=[fetch(base+'/live'),fetch(base+'/live')];
  for(let n=0;n<100&&fanout.stats().viewers<2;n++)
   await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(fanout.stats().viewers,2);
  feed.enqueue(new Uint8Array(packet));
  const responses=await Promise.all(promises);
  assert.ok(responses.every(r=>r.status===200));
  assert.equal(visited.length,2);
  assert.ok(visited[1].endsWith('/index.ts'));
  const readers=responses.map(r=>r.body.getReader());
  const parts=await Promise.all(readers.map(r=>r.read()));
  assert.ok(parts.every(x=>Buffer.compare(Buffer.from(x.value),packet)===0));
  await Promise.all(readers.map(r=>r.cancel().catch(()=>{})));
 },{fetchImpl:async(url)=>{
  visited.push(url.href);
  if(visited.length===1)return new Response(null,{status:302,
   headers:{location:'/live/a/b/index.ts'}});
  return new Response(upstream,{headers:{'content-type':'video/mp2t'}});
 }});
});
test('licensed TS sharing follows one approved provider-issued public CDN hop',async()=>{
 const visited=[];
 await service(async(base,fanout)=>{
  const r=await fetch(base+'/live');
  assert.equal(r.status,200);
  assert.deepEqual(Buffer.from(await r.arrayBuffer()),packet);
  assert.equal(visited.length,2);
  assert.equal(visited[1].host,'approved-cdn.example');
  assert.equal(fanout.stats().upstreamSessionsOpened,1);
 },{redirectSourceOrigin:'https://licensed.example',
  fetchImpl:async(url,opts)=>{
   visited.push({host:url.hostname,headers:opts.headers});
   if(visited.length===1)return new Response(null,{status:302,
    headers:{location:'https://approved-cdn.example/media/abc.ts'}});
   assert.equal(opts.headers.authorization,undefined);
   assert.equal(opts.headers.cookie,undefined);
   return new Response(packet,{headers:{'content-type':'video/mp2t'}});
 }});
});
test('unapproved CDN and private host redirects never fetch a second origin',async()=>{
 for(const redirect of ['https://unknown.example/media.ts',
  'http://169.254.169.254/metadata']){
  let calls=0;
  await service(async(base,fanout)=>{
   const res=await fetch(base+'/live');
   assert.equal(res.status,502);
   assert.equal(calls,1);
   assert.equal(fanout.stats().upstreamSessionsOpened,0);
  },{fetchImpl:async()=>{
   calls++;return new Response(null,{status:302,headers:{location:redirect}});
  }});
 }
});
test('an idle provider can reconnect without aborting all shared viewers',async()=>{
 let calls=0;
 await service(async(base,fanout)=>{
  const r=await fetch(base+'/live');
  assert.equal(r.status,200);
  const reader=r.body.getReader();
  assert.deepEqual(Buffer.from((await reader.read()).value),packet);
  for(let n=0;n<120&&calls<2;n++)
   await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(calls,2);
  const next=await Promise.race([
   reader.read(),new Promise(resolve=>setTimeout(()=>resolve({timeout:true}),1500))
  ]);
  assert.equal(next.timeout,undefined);
  assert.equal(next.done,false);
  assert.deepEqual(Buffer.from(next.value),packet);
  assert.equal(fanout.stats().upstreamReconnects,1);
  await reader.cancel();
 },{readIdleTimeoutMs:100,reconnectOnUpstreamEnd:true,
  fetchImpl:async()=>{
   calls++;
   return new Response(new ReadableStream({
    start(ctrl){ctrl.enqueue(new Uint8Array(packet))}
   }),{headers:{'content-type':'video/mp2t'}});
  }});
});

test('two-reader canary waits for both viewers before ONE authorized provider GET',async()=>{
 let providerCalls=0,controller;
 const source=new ReadableStream({start(c){controller=c;}});
 await service(async(base,fanout)=>{
  const first=fetch(base+'/live');
  for(let i=0;i<80&&fanout.stats().viewers!==1;i++)
   await new Promise(r=>setTimeout(r,10));
  assert.equal(fanout.stats().viewers,1);
  assert.equal(providerCalls,0);
  const second=fetch(base+'/live');
  for(let i=0;i<80&&fanout.stats().viewers!==2;i++)
   await new Promise(r=>setTimeout(r,10));
  assert.equal(fanout.stats().viewers,2);
  assert.equal(providerCalls,1);
  controller.enqueue(new Uint8Array(packet));
  const responses=await Promise.all([first,second]);
  assert.ok(responses.every(r=>r.status===200));
  const readers=responses.map(r=>r.body.getReader());
  const chunks=await Promise.all(readers.map(r=>r.read()));
  assert.ok(chunks.every(c=>Buffer.compare(Buffer.from(c.value),packet)===0));
  await Promise.all(readers.map(r=>r.cancel().catch(()=>{})));
 },{minViewersToStart:2,fetchImpl:async()=>{
  providerCalls++;
  return new Response(source,{headers:{'content-type':'video/mp2t'}});
 }});
});
test('canary viewer barrier cannot exceed per-feed reader capacity',()=>{
 assert.throws(()=>createLiveFanout({maxViewersPerFeed:1,minViewersToStart:2}),
  /fanout_capacity_invalid/);
});


test('one transient initial HTTP 503 recovers for two viewers without client 502',async()=>{
 let calls=0;
 await service(async(base,fanout)=>{
  const joined=[fetch(base+'/live'),fetch(base+'/live')];
  const results=await Promise.all(joined);
  assert.ok(results.every(r=>r.status===200));
  assert.equal(calls,2);
  assert.equal(fanout.stats().initialRetries,1);
  assert.equal(fanout.stats().providerFailures,0);
  assert.equal(fanout.stats().upstreamSessionsOpened,1);
  const readers=results.map(r=>r.body.getReader());
  const data=await Promise.all(readers.map(r=>r.read()));
  assert.ok(data.every(x=>Buffer.compare(Buffer.from(x.value),packet)===0));
  await Promise.all(readers.map(r=>r.cancel().catch(()=>{})));
 },{initialTransientRetries:1,fetchImpl:async()=>{
  calls++;
  if(calls===1)return new Response('temporary unavailable',{status:503});
  const media=new ReadableStream({start(c){c.enqueue(new Uint8Array(packet));}});
  return new Response(media,{headers:{'content-type':'video/mp2t'}});
 }});
});
test('two repeated provider failures stop after one retry and cool down only one feed',async()=>{
 let calls=0;
 await service(async(base,fanout)=>{
  const r=await fetch(base+'/live');
  assert.equal(r.status,502);
  assert.equal(calls,2);
  assert.equal(fanout.stats().initialRetries,1);
  assert.equal(fanout.stats().providerFailures,1);
  const cooldown=await fetch(base+'/live');
  assert.equal(cooldown.status,503);
  assert.equal(calls,2);
 },{initialTransientRetries:1,fetchImpl:async()=>{
  calls++;return new Response('temporary unavailable',{status:503});
 }});
});
test('provider authorization denial never triggers automatic retries',async()=>{
 let calls=0;
 await service(async base=>{
  const r=await fetch(base+'/live');
  assert.equal(r.status,502);
  assert.equal(calls,1);
 },{initialTransientRetries:2,fetchImpl:async()=>{
  calls++;return new Response('access denied',{status:403});
 }});
});
test('a viewer joining while shared feed reconnects gets headers only after media arrives',async()=>{
 let calls=0,readyTwo,releaseTwo;
 const barrier=new Promise(resolve=>{releaseTwo=resolve});
 const entered=new Promise(resolve=>{readyTwo=resolve});
 await service(async(base,fanout)=>{
  const a=await fetch(base+'/live');
  assert.equal(a.status,200);
  const readerA=a.body.getReader();
  assert.deepEqual(Buffer.from((await readerA.read()).value),packet);
  await entered;
  assert.equal(fanout.stats().upstreamReconnects,1);
  const b=fetch(base+'/live');
  for(let n=0;n<80&&fanout.stats().viewers<2;n++)
    await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(fanout.stats().viewers,2);
  releaseTwo();
  const rb=await b;
  assert.equal(rb.status,200);
  assert.equal(rb.headers.get('content-type'),'video/mp2t');
  const readerB=rb.body.getReader();
  const [vA,vB]=await Promise.all([readerA.read(),readerB.read()]);
  assert.ok([vA,vB].every(x=>Buffer.compare(Buffer.from(x.value),packet)===0));
  assert.equal(calls,2);
  assert.equal(fanout.stats().reconnectRecovered,1);
  await Promise.all([readerA.cancel(),readerB.cancel()]);
 },{reconnectOnUpstreamEnd:true,fetchImpl:async()=>{
  calls++;
  if(calls===1)return new Response(new ReadableStream({
   start(c){c.enqueue(new Uint8Array(packet));c.close();}
  }),{headers:{'content-type':'video/mp2t'}});
  readyTwo();await barrier;
  return new Response(new ReadableStream({
   start(c){c.enqueue(new Uint8Array(packet));}
  }),{headers:{'content-type':'video/mp2t'}});
 }});
});

test('source A outage and cooldown do not interrupt source B or its two viewers',async()=>{
 const a='https://licensed.example/live/a/b/dead.ts';
 const b='https://licensed.example/live/a/b/healthy.ts';
 let deadCalls=0,healthyCalls=0,healthyController;
 const healthyStream=new ReadableStream({start(c){healthyController=c;}});
 const serverFanout=createLiveFanout({
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  initialTransientRetries:1,
  fetchImpl:async(url)=>{
   if(url.pathname.endsWith('dead.ts')){
    deadCalls++;
    return new Response('provider unavailable',{status:503});
   }
   healthyCalls++;
   return new Response(healthyStream,{headers:{'content-type':'video/mp2t'}});
  }
 });
 const srv=http.createServer((req,res)=>
  void serverFanout.handle(req,res,req.url==='/bad'?a:b));
 srv.listen(0,'127.0.0.1');await once(srv,'listening');
 const base='http://127.0.0.1:'+srv.address().port;
 try{
  const good=[fetch(base+'/good'),fetch(base+'/good')];
  for(let n=0;n<100&&serverFanout.stats().viewers<2;n++)
    await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(serverFanout.stats().viewers,2);
  const dead=await fetch(base+'/bad');
  assert.equal(dead.status,502);
  const blocked=await fetch(base+'/bad');
  assert.equal(blocked.status,503);
  assert.equal(deadCalls,2);
  healthyController.enqueue(new Uint8Array(packet));
  const data=await Promise.all(good);
  assert.equal(healthyCalls,1);
  assert.ok(data.every(x=>x.status===200));
  const readers=data.map(x=>x.body.getReader());
  const chunks=await Promise.all(readers.map(x=>x.read()));
  assert.ok(chunks.every(x=>Buffer.compare(Buffer.from(x.value),packet)===0));
  assert.equal(serverFanout.stats().activeFeeds,1);
  await Promise.all(readers.map(x=>x.cancel().catch(()=>{})));
 }finally{
  serverFanout.close();srv.closeAllConnections();
  await new Promise(resolve=>srv.close(resolve));
 }
});

test('operator channel health is bounded, anonymous and records recovery without source credentials',async()=>{
 let upstreamCalls=0,controller,secondController;
 const input='https://licensed.example/live/password/secret/channel.ts';
 const fanout=createLiveFanout({lookup:async()=>[{address:'8.8.8.8',family:4}],
  reconnectOnUpstreamEnd:true,readIdleTimeoutMs:140,
  fetchImpl:async()=>{
   upstreamCalls++;
   const body=new ReadableStream({start(c){
    if(upstreamCalls===1){controller=c;c.enqueue(new Uint8Array(packet))}
    else {secondController=c;c.enqueue(new Uint8Array(packet))}
   }});
   return new Response(body,{headers:{'content-type':'video/mp2t'}});
  }});
 const server=http.createServer((req,res)=>void fanout.handle(req,res,input));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 try{
  const base='http://127.0.0.1:'+server.address().port+'/live';
  const media=await fetch(base);
  const reader=media.body.getReader();
  await reader.read();
  const before=fanout.stats();
  assert.equal(before.channels.length,1);
  assert.equal(before.channels[0].state,'ready');
  assert.equal(before.channels[0].viewers,1);
  assert.ok(Number.isSafeInteger(before.channels[0].channel));
  assert.equal(before.channels[0].sourceStarts,1);
  assert.equal(before.events[0].kind,'connected');
  assert.ok(before.channels[0].lastMediaAgeMs>=0);
  controller.close();
  for(let n=0;n<100&&fanout.stats().reconnectRecovered===0;n++)
   await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(fanout.stats().reconnectRecovered,1);
  assert.equal(fanout.stats().channels[0].sourceStarts,2);
  assert.ok(fanout.stats().events.some(e=>e.kind==='reconnecting'));
  assert.ok(fanout.stats().events.some(e=>e.kind==='recovered'));
  const json=JSON.stringify(fanout.stats());
  assert.doesNotMatch(json,/licensed.example|password|secret|channel.ts|sourceUrl|cookie|token/);
  await reader.cancel();
 }finally{
  fanout.close();server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
 }
});

test('channel zapping reclaims only zero-viewer idle feed when source slots are full',async()=>{
 const A='https://licensed.example/live/authorized/one.ts';
 const B='https://licensed.example/live/authorized/two.ts';
 const sources=[];
 const fanout=createLiveFanout({maxFeeds:1,idleMs:3000,
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  fetchImpl:async url=>{
   sources.push(url.pathname.endsWith('one.ts')?'A':'B');
   return new Response(new ReadableStream({start(c){
    c.enqueue(new Uint8Array(packet));
   }}),{headers:{'content-type':'video/mp2t'}});
  }});
 const server=http.createServer((req,res)=>
  void fanout.handle(req,res,req.url==='/one'?A:B));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:'+server.address().port;
 try{
  const a=await fetch(base+'/one');
  const readerA=a.body.getReader();await readerA.read();
  assert.equal(fanout.stats().activeFeeds,1);
  // With one ACTIVE viewer, the other channel MUST remain capped.
  const full=await fetch(base+'/two');
  assert.equal(full.status,503);
  assert.deepEqual(sources,['A']);
  await readerA.cancel();
  for(let n=0;n<70&&fanout.stats().viewers!==0;n++)
   await new Promise(r=>setTimeout(r,10));
  assert.equal(fanout.stats().viewers,0);
  assert.equal(fanout.stats().activeFeeds,1,'feed is still within idle grace');
  const next=await fetch(base+'/two');
  assert.equal(next.status,200);
  const readerB=next.body.getReader();await readerB.read();
  assert.deepEqual(sources,['A','B']);
  assert.equal(fanout.stats().activeFeeds,1);
  assert.equal(fanout.stats().viewers,1);
  assert.ok(fanout.stats().events.some(e=>e.kind==='idle'));
  await readerB.cancel();
 }finally{
  fanout.close();server.closeAllConnections();
  await new Promise(ok=>server.close(ok));
 }
});

test('viewers with different signed CDN scopes do not silently share a feed',async()=>{
 let upstreamCalls=0;
 const streamControllers=[];
 const broker=createLiveFanout({
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  fetchImpl:async()=>{
   upstreamCalls++;
   return new Response(new ReadableStream({
    start(c){streamControllers.push(c)}
   }),{headers:{'content-type':'video/mp2t'}});
  }
 });
 const srv=http.createServer((req,res)=>void broker.handle(req,res,SOURCE,{
  allowProviderCdn:req.url==='/licensed'}));
 srv.listen(0,'127.0.0.1');await once(srv,'listening');
 const base='http://127.0.0.1:'+srv.address().port;
 try{
  const r=[fetch(base+'/licensed'),fetch(base+'/ordinary')];
  for(let n=0;n<80&&broker.stats().viewers<2;n++)
   await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(broker.stats().activeFeeds,2);
  assert.equal(upstreamCalls,2);
  for(const c of streamControllers)c.enqueue(new Uint8Array(packet));
  const responses=await Promise.all(r);
  assert.ok(responses.every(x=>x.status===200));
  const readers=responses.map(x=>x.body.getReader());
  const bytes=await Promise.all(readers.map(x=>x.read()));
  assert.ok(bytes.every(x=>Buffer.compare(Buffer.from(x.value),packet)===0));
  await Promise.all(readers.map(x=>x.cancel().catch(()=>{})));
 }finally{
  broker.close();srv.closeAllConnections();await new Promise(done=>srv.close(done));
 }
});
test('sanitized connection lifecycle emits provider outage and recovery only',async()=>{
 let calls=0;
 const events=[];
 const fanout=createLiveFanout({
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  reconnectOnUpstreamEnd:true,readIdleTimeoutMs:100,
  onEvent:e=>events.push(e),
  fetchImpl:async()=>{
   calls++;
   return new Response(new ReadableStream({start(c){
    c.enqueue(new Uint8Array(packet));
    if(calls===1)c.close();
   }}),{headers:{'content-type':'video/mp2t'}});
  }
 });
 const srv=http.createServer((req,res)=>void fanout.handle(req,res,SOURCE));
 srv.listen(0,'127.0.0.1');await once(srv,'listening');
 try{
  const res=await fetch('http://127.0.0.1:'+srv.address().port);
  const reader=res.body.getReader();await reader.read();
  for(let n=0;n<120&&fanout.stats().reconnectRecovered===0;n++)
   await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(fanout.stats().reconnectRecovered,1);
  assert.ok(events.some(e=>e.kind==='connected'));
  assert.ok(events.some(e=>e.kind==='reconnecting'));
  assert.ok(events.some(e=>e.kind==='recovered'));
  const serialized=JSON.stringify(events);
  assert.doesNotMatch(serialized,/licensed[.]example|channel[.]ts|password|sourceUrl|token/);
  await reader.cancel();
 }finally{fanout.close();srv.closeAllConnections();await new Promise(done=>srv.close(done))}
});

test('a source whose cancel promise hangs cannot block the next shared TS connection',async()=>{
 let attempts=0;
 const holdingCancel=new Promise(()=>{});
 await service(async(base,fanout)=>{
  const response=await fetch(base+'/live');
  assert.equal(response.status,200);
  const reader=response.body.getReader();
  const first=await reader.read();
  assert.equal(first.value[0],0x47);
  for(let n=0;n<180&&fanout.stats().reconnectRecovered===0;n++)
   await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(attempts,2,'source cancellation must not block source recovery');
  assert.equal(fanout.stats().reconnectRecovered,1);
  assert.equal(fanout.stats().activeFeeds,1);
  const second=await Promise.race([reader.read(),
   new Promise(resolve=>setTimeout(()=>resolve({timeout:true}),900))]);
  assert.equal(second.timeout,undefined);
  assert.equal(second.value[0],0x47);
  await reader.cancel();
 },{readIdleTimeoutMs:90,reconnectOnUpstreamEnd:true,
  fetchImpl:async()=>{
   attempts++;
   return new Response(new ReadableStream({
    start(ctrl){ctrl.enqueue(new Uint8Array(packet));},
    cancel:attempts===1?()=>holdingCancel:()=>{}
   }),{headers:{'content-type':'video/mp2t'}});
  }});
});

test('100 concurrent synthetic viewers receive one licensed TS source without extra provider logins',async()=>{
 let calls=0,writer;
 const upstream=new ReadableStream({start(controller){writer=controller}});
 await service(async(base,broker)=>{
  const requests=Array.from({length:100},()=>fetch(base+'/live'));
  for(let n=0;n<260&&broker.stats().viewers<100;n++)
   await new Promise(done=>setTimeout(done,10));
  assert.equal(broker.stats().viewers,100);
  writer.enqueue(new Uint8Array(packet));
  const responses=await Promise.all(requests);
  assert.equal(responses.filter(x=>x.status===200).length,100);
  assert.equal(calls,1,'100 viewers must share exactly one upstream source request');
  const readers=responses.map(x=>x.body.getReader());
  const chunks=await Promise.all(readers.map(x=>x.read()));
  assert.ok(chunks.every(x=>Buffer.compare(Buffer.from(x.value),packet)===0));
  const stats=broker.stats();
  assert.equal(stats.activeFeeds,1);
  assert.equal(stats.viewers,100);
  assert.equal(stats.upstreamSessionsOpened,1);
  await Promise.all(readers.map(x=>x.cancel().catch(()=>{})));
 },{maxViewersPerFeed:128,fetchImpl:async()=>{
  calls++;return new Response(upstream,{headers:{'content-type':'video/mp2t'}});
 }});
});

test('live fanout exposes passive audio codec PMT metadata without any additional provider GET',async()=>{
 let requests=0;
 function packet(pid,section){
  const b=Buffer.alloc(188,0xff);
  b[0]=0x47;b[1]=0x40|((pid>>8)&31);b[2]=pid&255;b[3]=0x10;
  b[4]=0;section.copy(b,5);return b;
 }
 const pat=Buffer.from([0,0xb0,13,0,1,0xc1,0,0,0,1,0xe1,0,0,0,0,0]);
 const pmt=Buffer.from([2,0xb0,23,0,1,0xc1,0,0,0xe1,0,0xf0,0,
  0x1b,0xe1,0x20,0xf0,0,0x0f,0xe1,0x21,0xf0,0,0,0,0,0]);
 const media=Buffer.concat([packet(0,pat),packet(256,pmt)]);
 const openStream=new ReadableStream({start(ctrl){ctrl.enqueue(new Uint8Array(media))}});
 await service(async(base,fanout)=>{
  const r=await fetch(base+'/live');
  assert.equal(r.status,200);
  const reader=r.body.getReader();
  const chunk=await reader.read();
  assert.deepEqual(Buffer.from(chunk.value),media);
  const stats=fanout.stats();
  assert.equal(stats.channels.length,1);
  assert.equal(stats.channels[0].audio.status,'audio-stream-declared');
  assert.deepEqual(stats.channels[0].audio.audioCodecs,['aac']);
  assert.deepEqual(stats.channels[0].audio.videoCodecs,['h264']);
  assert.equal(stats.channels[0].audio.decodedAudio,false);
  assert.equal(requests,1);
  assert.doesNotMatch(JSON.stringify(stats),/password|https:\/\/licensed\.example/i);
  await reader.cancel();
 },{fetchImpl:async()=>{
  requests++;return new Response(openStream,{headers:{'content-type':'video/mp2t'}});
 }});
});

test('250 simulated viewers over two licensed feeds keep exactly two upstream sockets',async()=>{
 let callsA=0,callsB=0,controllerA,controllerB;
 const streamA=new ReadableStream({start(c){controllerA=c}});
 const streamB=new ReadableStream({start(c){controllerB=c}});
 const fanout=createLiveFanout({
  maxFeeds:4,maxViewersPerFeed:128,
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  fetchImpl:async url=>{
   if(url.pathname.endsWith('/a.ts')){callsA++;return new Response(streamA,{headers:{'content-type':'video/mp2t'}})}
   callsB++;return new Response(streamB,{headers:{'content-type':'video/mp2t'}});
  }
 });
 const srv=http.createServer((req,res)=>void fanout.handle(req,res,
  'https://licensed.example/live/account/'+(req.url==='/a'?'a':'b')+'.ts'));
 srv.listen(0,'127.0.0.1');await once(srv,'listening');
 try{
  const url='http://127.0.0.1:'+srv.address().port;
  const reads=[...Array.from({length:125},()=>fetch(url+'/a')),
   ...Array.from({length:125},()=>fetch(url+'/b'))];
  for(let i=0;i<350&&fanout.stats().viewers<250;i++)
   await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(fanout.stats().viewers,250);
  controllerA.enqueue(new Uint8Array(packet));
  controllerB.enqueue(new Uint8Array(packet));
  const responses=await Promise.all(reads);
  assert.equal(responses.filter(x=>x.status===200).length,250);
  const readers=responses.map(x=>x.body.getReader());
  const chunks=await Promise.all(readers.map(r=>r.read()));
  assert.ok(chunks.every(x=>x.done===false&&
   Buffer.compare(Buffer.from(x.value),packet)===0));
  assert.equal(callsA,1);
  assert.equal(callsB,1);
  const stats=fanout.stats();
  assert.equal(stats.activeFeeds,2);
  assert.equal(stats.viewers,250);
  assert.equal(stats.capacityRejections,0);
  assert.equal(stats.slowViewerDisconnects,0);
  assert.equal(stats.upstreamSessionsOpened,2);
  await Promise.all(readers.map(r=>r.cancel().catch(()=>{})));
 }finally{
  fanout.close();srv.closeAllConnections();await new Promise(ok=>srv.close(ok));
 }
});

test('licensed source HTTP 429 Retry-After shields provider against rapid subscriber rejoining',async()=>{
  let calls=0,now=1000;
  await service(async(base,fanout)=>{
    const first=await fetch(base+'/live');
    assert.equal(first.status,502);
    assert.equal((await first.json()).code,'fanout_source_unavailable');
    assert.equal(calls,1);
    const blocked=await fetch(base+'/live');
    assert.equal(blocked.status,503);
    assert.equal(blocked.headers.get('retry-after'),'75');
    assert.equal((await blocked.json()).code,'fanout_source_cooling_down');
    assert.equal(calls,1,'new join must not bypass a source 429 Retry-After');
    assert.ok(fanout.stats().cooldownRejections>=1);
    now+=74000;
    const stillBlocked=await fetch(base+'/live');
    assert.equal(stillBlocked.status,503);
    assert.equal(stillBlocked.headers.get('retry-after'),'1');
    assert.equal(calls,1);
    now+=1001;
    const next=await fetch(base+'/live');
    assert.equal(next.status,502);
    assert.equal(calls,2,'after timeout a fresh viewer can attempt its single source GET');
  },{clock:()=>now,initialTransientRetries:1,
    fetchImpl:async()=>{
      calls++;
      return new Response('rate limited',{status:429,
        headers:{'retry-after':'75'}});
    }});
});

test('Retry-After is bounded and source denial never triggers a second initial upstream call',async()=>{
  for(const hint of ['99999999','-100','garbage']){
    let calls=0;
    await service(async(base,fanout)=>{
      const first=await fetch(base+'/live');
      assert.equal(first.status,502);
      const blocked=await fetch(base+'/live');
      assert.equal(blocked.status,503);
      const seconds=Number(blocked.headers.get('retry-after'));
      assert.ok(seconds>=1&&seconds<=120);
      assert.equal(calls,1);
      assert.equal(fanout.stats().initialRetries,0,
        '429 is never a transient initial retry');
    },{initialTransientRetries:2,
      fetchImpl:async()=>{
        calls++;
        return new Response('too many requests',{status:429,
          headers:{'retry-after':hint}});
      }});
  }
});


test('slow failed reconnect handshakes do not reset the playback recovery budget',async()=>{
 let calls=0,now=100000;
 await service(async(base,fanout)=>{
  const response=await fetch(base+'/live',{signal:AbortSignal.timeout(4000)});
  assert.equal(response.status,200);
  const bytes=await response.arrayBuffer();
  assert.deepEqual(Buffer.from(bytes),packet);
  assert.equal(calls,3,'initial stream plus exactly two reconnect attempts');
  assert.equal(fanout.stats().upstreamReconnects,2);
  assert.equal(fanout.stats().reconnectExhaustions,1);
 },{clock:()=>now,reconnectOnUpstreamEnd:true,maxReconnectAttempts:2,
  fetchImpl:async()=>{
   calls++;
   if(calls===1)return new Response(packet,{headers:{'content-type':'video/mp2t'}});
   now+=9000;
   return new Response(null,{status:503});
  }});
});
test('a source that resolves to a private address after EOF is never retried',async()=>{
 let calls=0,lookups=0;
 await service(async(base,fanout)=>{
  const response=await fetch(base+'/live',{signal:AbortSignal.timeout(4000)});
  assert.equal(response.status,200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),packet);
  assert.equal(calls,1);
  assert.equal(lookups,3,'admission, initial source validation and one rejected reconnect');
  assert.equal(fanout.stats().upstreamReconnects,1);
 },{lookup:async()=>[{address:++lookups<=2?'8.8.8.8':'127.0.0.1',family:4}],
  reconnectOnUpstreamEnd:true,maxReconnectAttempts:3,
  fetchImpl:async()=>{
   calls++;
   return new Response(packet,{headers:{'content-type':'video/mp2t'}});
  }});
});

test('late viewers never receive expired bootstrap packets while existing viewers remain connected',async()=>{
 let now=100000,writer,calls=0;
 const source=new ReadableStream({start(c){writer=c}});
 await service(async(base,fanout)=>{
  const pending=fetch(base+'/live',{signal:AbortSignal.timeout(4000)});
  for(let i=0;i<100&&calls===0;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(calls,1);
  writer.enqueue(new Uint8Array(packet));
  const first=await pending;
  const a=first.body.getReader();
  assert.deepEqual(Buffer.from((await a.read()).value),packet);
  now+=3001;
  const joining=fetch(base+'/live',{signal:AbortSignal.timeout(4000)});
  for(let i=0;i<100&&fanout.stats().viewers<2;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(fanout.stats().viewers,2);
  assert.equal(fanout.stats().lateJoinReplays,0);
  const fresh=Buffer.from(packet);fresh[10]=0x22;
  writer.enqueue(new Uint8Array(fresh));
  const second=await joining,b=second.body.getReader();
  assert.deepEqual(Buffer.from((await b.read()).value),fresh);
  assert.deepEqual(Buffer.from((await a.read()).value),fresh);
  assert.equal(calls,1);
  await Promise.all([a.cancel(),b.cancel()]);
 },{clock:()=>now,lateJoinReplayAgeMs:3000,fetchImpl:async()=>{
  calls++;return new Response(source,{headers:{'content-type':'video/mp2t'}});
 }});
});
test('bootstrap freshness settings are bounded',()=>{
 assert.throws(()=>createLiveFanout({lateJoinReplayAgeMs:0}),/fanout_capacity_invalid/);
 assert.throws(()=>createLiveFanout({lateJoinReplayAgeMs:16000}),/fanout_capacity_invalid/);
});

for(const retirement of ['idle expiry','global eviction']){
 test('licensed quota remains reserved after '+retirement+' until actual release',async()=>{
  const scope='550e8400-e29b-41d4-a716-446655440000';
  let release,oldCancelStarted=false;
  const gate=new Promise(resolve=>release=resolve);
  const calls=[];
  const broker=createLiveFanout({maxFeeds:1,idleMs:retirement==='idle expiry'?40:5000,
   readIdleTimeoutMs:400,lookup:async()=>[{address:'8.8.8.8',family:4}],
   fetchImpl:async url=>{
    const name=url.pathname.split('/').pop();calls.push(name);
    return new Response(new ReadableStream({
     start(c){c.enqueue(new Uint8Array(packet))},
     cancel(){if(name==='old.ts'){oldCancelStarted=true;return gate}}
    }),{headers:{'content-type':'video/mp2t'}});
   }});
  const server=http.createServer((req,res)=>void broker.handle(req,res,
   'https://licensed.example/live/a/b'+req.url,
   req.url==='/other.ts'?{}:{licensedSourceId:scope,providerMaxConcurrentFeeds:1}));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const base='http://127.0.0.1:'+server.address().port;
  async function until(predicate){
   for(let i=0;i<150&&!predicate();i++)await new Promise(r=>setTimeout(r,10));
   assert.ok(predicate(),'expected state transition');
  }
  try{
   const old=await fetch(base+'/old.ts',{signal:AbortSignal.timeout(5000)});
   const reader=old.body.getReader();await reader.read();await reader.cancel();
   await until(()=>broker.stats().viewers===0);
   if(retirement==='global eviction'){
    const other=await fetch(base+'/other.ts',{signal:AbortSignal.timeout(5000)});
    // V6 counts a retiring licensed connection against the process budget.
    // Global eviction starts cleanup but must not immediately open a new feed.
    assert.equal(other.status,503);
    assert.equal(await other.text(),'fanout_capacity_reached');
    assert.equal(calls.filter(n=>n==='other.ts').length,0);
    assert.equal(broker.stats().occupiedFeedSlots,1);
   }
   await until(()=>oldCancelStarted);
   assert.equal(broker.stats().pendingSourceHandoffs,1);
   const blocked=await fetch(base+'/next.ts',{signal:AbortSignal.timeout(5000)});
   assert.equal(blocked.status,503);
   assert.equal((await blocked.json()).code,'fanout_source_handoff_pending');
   assert.equal(calls.filter(n=>n==='next.ts').length,0);
   release();
   await until(()=>broker.stats().pendingSourceHandoffs===0);
   const next=await fetch(base+'/next.ts',{signal:AbortSignal.timeout(5000)});
   assert.equal(next.status,200);
   const b=next.body.getReader();await b.read();await b.cancel();
   assert.equal(calls.filter(n=>n==='next.ts').length,1);
  }finally{
   release();broker.close();server.closeAllConnections();
   await new Promise(resolve=>server.close(resolve));
  }
 });
}

test('empty first transport chunks are skipped without rejecting later valid TS',async()=>{
 await service(async(base,broker)=>{
  const response=await fetch(base+'/live',{signal:AbortSignal.timeout(3000)});
  assert.equal(response.status,200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),packet);
  assert.equal(broker.stats().sourceBytesReceived,packet.length);
 },{fetchImpl:async()=>new Response(new ReadableStream({
  start(c){c.enqueue(new Uint8Array(0));c.enqueue(new Uint8Array(packet));c.close()}
 }),{headers:{'content-type':'video/mp2t'}})});
});
test('continuous empty chunks cannot keep an otherwise stalled live source alive',async()=>{
 let sent=false;
 await service(async(base,broker)=>{
  const response=await fetch(base+'/live',{signal:AbortSignal.timeout(3000)});
  assert.equal(response.status,200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),packet);
  assert.equal(broker.stats().failureReasons.fanout_read_idle_timeout,1);
  assert.equal(broker.stats().sourceBytesReceived,packet.length);
 },{readIdleTimeoutMs:75,fetchImpl:async()=>new Response(new ReadableStream({
  pull(c){if(!sent){sent=true;c.enqueue(new Uint8Array(packet));}
   else c.enqueue(new Uint8Array(0))}
 }),{headers:{'content-type':'video/mp2t'}})});
});
test('an idle closed feed cannot open upstream after pending DNS completes',async()=>{
 let release,lookups=0,calls=0;
 const gate=new Promise(resolve=>release=resolve);
 await service(async(base,broker)=>{
  const abort=new AbortController();
  const request=fetch(base+'/live',{signal:abort.signal}).catch(()=>null);
  try{
   for(let i=0;i<100&&lookups<2;i++)await new Promise(r=>setTimeout(r,10));
   assert.equal(lookups,2);
   abort.abort();await request;
   for(let i=0;i<100&&broker.stats().activeFeeds;i++)await new Promise(r=>setTimeout(r,10));
   assert.equal(broker.stats().activeFeeds,0);
   release();
   await new Promise(r=>setTimeout(r,30));
   assert.equal(calls,0);
  }finally{abort.abort();release()}
 },{idleMs:20,lookup:async()=>{
  if(++lookups===2)await gate;
  return [{address:'8.8.8.8',family:4}];
 },fetchImpl:async()=>{calls++;return new Response(packet)}});
});

test('a stalled redirect body cannot hang viewers or open a second upstream request',async()=>{
 let calls=0,release;
 const gate=new Promise(resolve=>release=resolve);
 try{
  await service(async(base,broker)=>{
   const res=await fetch(base+'/live',{signal:AbortSignal.timeout(3000)});
   assert.equal(res.status,502);
   assert.equal((await res.json()).code,'fanout_source_unavailable');
   assert.equal(calls,1);
   assert.equal(broker.stats().failureReasons.provider_redirect_denied,1);
  },{initialTransientRetries:2,fetchImpl:async()=>{
   calls++;
   return new Response(new ReadableStream({cancel(){return gate}}),{
    status:302,headers:{location:'/live/a/b/index.ts'}});
  }});
 }finally{release()}
});
test('licensed stalled redirect retains source quota until cancellation completes',async()=>{
 const scope='550e8400-e29b-41d4-a716-446655440000';
 let release,calls=[];
 const gate=new Promise(resolve=>release=resolve);
 const broker=createLiveFanout({lookup:async()=>[{address:'8.8.8.8',family:4}],
  fetchImpl:async url=>{
   calls.push(url.pathname);
   if(url.pathname.endsWith('/redirect.ts'))return new Response(new ReadableStream({
    cancel(){return gate}
   }),{status:302,headers:{location:'/live/a/b/target.ts'}});
   return new Response(packet,{headers:{'content-type':'video/mp2t'}});
  }});
 const server=http.createServer((req,res)=>void broker.handle(req,res,
  'https://licensed.example/live/a/b'+req.url,{
   licensedSourceId:scope,providerMaxConcurrentFeeds:1}));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:'+server.address().port;
 try{
  const first=await fetch(base+'/redirect.ts',{signal:AbortSignal.timeout(4000)});
  assert.equal(first.status,502);await first.text();
  for(let i=0;i<100&&!broker.stats().pendingSourceHandoffs;i++)
   await new Promise(r=>setTimeout(r,10));
  assert.equal(broker.stats().pendingSourceHandoffs,1);
  const blocked=await fetch(base+'/next.ts',{signal:AbortSignal.timeout(4000)});
  assert.equal(blocked.status,503);
  assert.equal((await blocked.json()).code,'fanout_source_handoff_pending');
  assert.deepEqual(calls,['/live/a/b/redirect.ts']);
  release();
  for(let i=0;i<100&&broker.stats().pendingSourceHandoffs;i++)
   await new Promise(r=>setTimeout(r,10));
  assert.equal(broker.stats().pendingSourceHandoffs,0);
  const next=await fetch(base+'/next.ts',{signal:AbortSignal.timeout(4000)});
  assert.equal(next.status,200);
  assert.deepEqual(Buffer.from(await next.arrayBuffer()),packet);
  assert.deepEqual(calls,['/live/a/b/redirect.ts','/live/a/b/next.ts']);
 }finally{
  release();broker.close();server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
 }
});

test('shared live latency distinguishes first bytes from recovered bytes and expires old evidence',async()=>{
 let now=100000,calls=0,secondWriter;
 await service(async(base,broker)=>{
  assert.equal(broker.stats().mediaLatency.admissionToFirstBytes.samples,0);
  const response=await fetch(base+'/live',{signal:AbortSignal.timeout(4000)});
  assert.equal(response.status,200);
  const reader=response.body.getReader();
  assert.deepEqual(Buffer.from((await reader.read()).value),packet);
  for(let i=0;i<150&&calls<2;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(calls,2);
  secondWriter.enqueue(new Uint8Array(packet));
  assert.deepEqual(Buffer.from((await reader.read()).value),packet);
  const evidence=broker.stats().mediaLatency;
  assert.equal(evidence.scope,'shared_ts_transport_only');
  assert.equal(evidence.decodedVideoVerified,false);
  assert.deepEqual(evidence.admissionToFirstBytes,{samples:1,p50Ms:120,p95Ms:120,maxMs:120});
  assert.deepEqual(evidence.lastBytesToRecoveredBytes,{samples:1,p50Ms:850,p95Ms:850,maxMs:850});
  now+=3600001;
  assert.equal(broker.stats().mediaLatency.admissionToFirstBytes.p95Ms,null);
  assert.equal(broker.stats().mediaLatency.lastBytesToRecoveredBytes.samples,0);
  await reader.cancel();
 },{clock:()=>now,reconnectOnUpstreamEnd:true,fetchImpl:async()=>{
  calls++;
  if(calls===1){now+=120;return new Response(packet,{headers:{'content-type':'video/mp2t'}})}
  now+=850;
  return new Response(new ReadableStream({start(c){secondWriter=c}}),{headers:{'content-type':'video/mp2t'}});
 }});
});
test('failed source attempts do not generate misleading successful live latency',async()=>{
 await service(async(base,broker)=>{
  const response=await fetch(base+'/live');
  assert.equal(response.status,502);
  await response.text();
  const evidence=broker.stats().mediaLatency;
  assert.equal(evidence.admissionToFirstBytes.samples,0);
  assert.equal(evidence.lastBytesToRecoveredBytes.samples,0);
 },{fetchImpl:async()=>new Response(null,{status:503})});
});

test('licensed channel handoff cancels blocked reader promptly instead of waiting for idle timeout',async()=>{
 const scope='550e8400-e29b-41d4-a716-446655440000';
 const calls=[];let cancelled=false;
 const broker=createLiveFanout({idleMs:5000,readIdleTimeoutMs:15000,
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  fetchImpl:async url=>{
   calls.push(url.pathname);
   return new Response(new ReadableStream({
    start(c){c.enqueue(new Uint8Array(packet))},
    cancel(){if(url.pathname.endsWith('/old.ts'))cancelled=true}
   }),{headers:{'content-type':'video/mp2t'}});
  }});
 const server=http.createServer((req,res)=>void broker.handle(req,res,
  'https://licensed.example/live/a/b'+req.url,{
   licensedSourceId:scope,providerMaxConcurrentFeeds:1}));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:'+server.address().port;
 try{
  const a=await fetch(base+'/old.ts',{signal:AbortSignal.timeout(4000)});
  const reader=a.body.getReader();await reader.read();await reader.cancel();
  for(let i=0;i<100&&broker.stats().viewers;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(broker.stats().viewers,0);
  const b=await fetch(base+'/next.ts',{signal:AbortSignal.timeout(4000)});
  assert.equal(b.status,200);
  assert.equal(cancelled,true);
  assert.deepEqual(calls,['/live/a/b/old.ts','/live/a/b/next.ts']);
  const next=b.body.getReader();
  assert.deepEqual(Buffer.from((await next.read()).value),packet);
  await next.cancel();
 }finally{
  broker.close();server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
 }
});
test('retired feed waiting for first bytes releases source without waiting for first-byte timeout',async()=>{
 let opened=false,cancelled=false;
 await service(async(base,broker)=>{
  const abort=new AbortController();
  const pending=fetch(base+'/live',{signal:abort.signal}).catch(()=>null);
  try{
   for(let i=0;i<100&&!opened;i++)await new Promise(r=>setTimeout(r,10));
   assert.equal(opened,true);
   abort.abort();await pending;
   for(let i=0;i<100&&!cancelled;i++)await new Promise(r=>setTimeout(r,10));
   assert.equal(cancelled,true);
   assert.equal(broker.stats().activeFeeds,0);
   assert.equal(broker.stats().providerFailures,0);
  }finally{abort.abort()}
 },{idleMs:20,firstByteTimeoutMs:12000,fetchImpl:async()=>{
  opened=true;
  return new Response(new ReadableStream({cancel(){cancelled=true}}),
   {headers:{'content-type':'video/mp2t'}});
 }});
});

test('250 synthetic viewers keep healthy source running during isolated licensed source recovery',{timeout:20000},async()=>{
 const scopes={a:'550e8400-e29b-41d4-a716-446655440000',b:'550e8400-e29b-41d4-a716-446655440001'};
 const calls={a:0,b:0},writers={};
 const media=mark=>{const bytes=Buffer.alloc(188*3,mark);for(let i=0;i<bytes.length;i+=188)bytes[i]=0x47;return bytes};
 const aFirst=media(0x21),aRecovered=media(0x42),bFirst=media(0x31),bDuring=media(0x32),bAfter=media(0x33);
 let releaseRecovery;
 const recoveryGate=new Promise(resolve=>releaseRecovery=resolve);
 const fanout=createLiveFanout({maxFeeds:4,maxViewersPerFeed:128,
  reconnectOnUpstreamEnd:true,lookup:async()=>[{address:'8.8.8.8',family:4}],
  fetchImpl:async url=>{
   const key=url.pathname.endsWith('/b.ts')?'b':'a';
   calls[key]++;
   if(key==='a'&&calls.a===2)await recoveryGate;
   return new Response(new ReadableStream({start(c){writers[key]=c}}),
    {headers:{'content-type':'video/mp2t'}});
  }});
 const server=http.createServer((req,res)=>{
  const key=req.url==='/b'?'b':'a';
  void fanout.handle(req,res,'https://licensed.example/live/account/'+(req.url==='/other-a'?'other-a':key)+'.ts',
   {licensedSourceId:scopes[key],providerMaxConcurrentFeeds:1});
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:'+server.address().port;
 const abort=new AbortController();
 const deadline=setTimeout(()=>abort.abort(),15000);
 const request=path=>fetch(base+path,{signal:abort.signal});
 async function until(fn){
  for(let i=0;i<450&&!fn();i++)await new Promise(r=>setTimeout(r,10));
  assert.ok(fn(),'expected bounded load-test state');
 }
 async function receive(readers,expected){
  const chunks=await Promise.all(readers.map(reader=>reader.read()));
  for(const x of chunks){assert.equal(x.done,false);assert.deepEqual(Buffer.from(x.value),expected)}
 }
 try{
  const pendingA=Array.from({length:125},()=>request('/a'));
  const pendingB=Array.from({length:125},()=>request('/b'));
  // Handle rejections even if a state assertion fails before awaiting responses.
  const joined=Promise.all([...pendingA,...pendingB]);void joined.catch(()=>{});
  await until(()=>fanout.stats().viewers===250&&writers.a&&writers.b);
  writers.a.enqueue(new Uint8Array(aFirst));writers.b.enqueue(new Uint8Array(bFirst));
  const responses=await joined;assert.ok(responses.every(r=>r.status===200));
  const readers=responses.map(r=>r.body.getReader()),a=readers.slice(0,125),b=readers.slice(125);
  await Promise.all([receive(a,aFirst),receive(b,bFirst)]);
  assert.deepEqual(calls,{a:1,b:1});
  const retired=writers.a;retired.close();
  await until(()=>calls.a===2);
  // Keep A blocked while proving B's original viewers receive fresh bytes.
  writers.b.enqueue(new Uint8Array(bDuring));await receive(b,bDuring);
  const refused=await request('/other-a');
  assert.equal(refused.status,503);
  assert.equal((await refused.json()).code,'fanout_source_channel_limit');
  assert.deepEqual(calls,{a:2,b:1});
  const newA=Promise.all(Array.from({length:3},()=>request('/a')));void newA.catch(()=>{});
  await until(()=>fanout.stats().viewers===253);
  const full=await request('/a');
  assert.equal(full.status,503);assert.equal(await full.text(),'fanout_viewer_limit');
  releaseRecovery();await until(()=>writers.a!==retired);
  writers.a.enqueue(new Uint8Array(aRecovered));
  writers.b.enqueue(new Uint8Array(bAfter));
  const late=await newA;assert.ok(late.every(r=>r.status===200));
  const lateReaders=late.map(r=>r.body.getReader());
  await Promise.all([receive([...a,...lateReaders],aRecovered),receive(b,bAfter)]);
  const stats=fanout.stats();
  assert.equal(stats.viewers,253);assert.equal(stats.activeFeeds,2);
  assert.equal(stats.reconnectRecovered,1);assert.equal(stats.upstreamSessionsOpened,3);
  assert.equal(stats.sourceLimitRejections,1);assert.equal(stats.capacityRejections,1);
  assert.equal(stats.slowViewerDisconnects,0);
  assert.deepEqual(calls,{a:2,b:1});
  await Promise.all([...readers,...lateReaders].map(r=>r.cancel().catch(()=>{})));
 }finally{
  clearTimeout(deadline);abort.abort();releaseRecovery();fanout.close();server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
 }
});


test('a transient DNS failure during live reconnect preserves the viewer response',async()=>{
 let calls=0,lookups=0;
 const restored=Buffer.from(packet);restored[10]=0x55;
 let resumed;
 await service(async(base,fanout)=>{
   const response=await fetch(base+'/live',{signal:AbortSignal.timeout(5000)});
   assert.equal(response.status,200);
   const reader=response.body.getReader();
   assert.deepEqual(Buffer.from((await reader.read()).value),packet);
   assert.deepEqual(Buffer.from((await reader.read()).value),restored);
   assert.equal(calls,2,'failed DNS must not open any upstream GET');
   assert.equal(lookups,4);
   assert.equal(fanout.stats().upstreamReconnects,2);
   assert.equal(fanout.stats().reconnectRecovered,1);
   await reader.cancel();
 },{lookup:async()=>{
    lookups++;
    if(lookups===3)throw Object.assign(Error('temporary resolver issue'),{code:'EAI_AGAIN'});
    return [{address:'8.8.8.8',family:4}];
   },reconnectOnUpstreamEnd:true,maxReconnectAttempts:3,
   fetchImpl:async()=>{
     calls++;
     if(calls===1)return new Response(packet,{headers:{'content-type':'video/mp2t'}});
     return new Response(new ReadableStream({start(c){resumed=c;c.enqueue(restored)}}),
        {headers:{'content-type':'video/mp2t'}});
   }});
});

test('unresolved DNS on every recovery attempt ends the feed within the existing budget',async()=>{
 let calls=0,lookups=0;
 await service(async(base,fanout)=>{
   const response=await fetch(base+'/live',{signal:AbortSignal.timeout(5000)});
   assert.equal(response.status,200);
   assert.deepEqual(Buffer.from(await response.arrayBuffer()),packet);
   assert.equal(calls,1);
   assert.equal(lookups,4);
   assert.equal(fanout.stats().upstreamReconnects,2);
   assert.equal(fanout.stats().reconnectExhaustions,1);
 },{lookup:async()=>{
     if(++lookups>2)return [];
     return [{address:'8.8.8.8',family:4}];
   },reconnectOnUpstreamEnd:true,maxReconnectAttempts:2,
   fetchImpl:async()=>{calls++;return new Response(packet,{headers:{'content-type':'video/mp2t'}})}});
});


test('background sampling expires bootstrap bytes during a stall without disconnecting viewers',async()=>{
 let now=100000,writer;
 const upstream=new ReadableStream({start(c){writer=c}});
 await service(async(base,fanout)=>{
   const pending=fetch(base+'/live',{signal:AbortSignal.timeout(5000)});
   writer.enqueue(packet);
   const response=await pending,reader=response.body.getReader();
   assert.deepEqual(Buffer.from((await reader.read()).value),packet);
   assert.equal(fanout.stats().bufferedBootstrapBytes,packet.length);
   now+=3001;
   assert.equal(fanout.stats().bufferedBootstrapBytes,0);
   assert.equal(fanout.stats().viewers,1);
   const fresh=Buffer.from(packet);fresh[10]=0x65;
   writer.enqueue(fresh);
   assert.deepEqual(Buffer.from((await reader.read()).value),fresh);
   assert.equal(fanout.stats().bufferedBootstrapBytes,fresh.length);
   await reader.cancel();
 },{clock:()=>now,lateJoinReplayAgeMs:3000,fetchImpl:async()=>new Response(upstream)});
});

test('retired bootstrap bytes are released as soon as a reconnect begins',async()=>{
 let calls=0,writer,continueLookup;
 const gate=new Promise(resolve=>continueLookup=resolve);
 let lookups=0;
 const initial=new ReadableStream({start(c){writer=c}});
 const fresh=Buffer.from(packet);fresh[10]=0x66;
 await service(async(base,fanout)=>{
   const pending=fetch(base+'/live',{signal:AbortSignal.timeout(5000)});
   writer.enqueue(packet);
   const response=await pending,reader=response.body.getReader();
   assert.deepEqual(Buffer.from((await reader.read()).value),packet);
   assert.equal(fanout.stats().bufferedBootstrapBytes,packet.length);
   writer.close();
   for(let i=0;i<100&&fanout.stats().upstreamReconnects===0;i++)
     await new Promise(resolve=>setTimeout(resolve,10));
   assert.equal(fanout.stats().channels[0].state,'reconnecting');
   assert.equal(fanout.stats().bufferedBootstrapBytes,0);
   assert.equal(fanout.stats().viewers,1);
   continueLookup();
   assert.deepEqual(Buffer.from((await reader.read()).value),fresh);
   assert.equal(calls,2);
   assert.equal(fanout.stats().bufferedBootstrapBytes,fresh.length);
   const events=fanout.stats().events;
   const end=events.find(x=>x.kind==='reconnecting'),recovered=events.find(x=>x.kind==='recovered');
   assert.equal(end.reason,'fanout_upstream_ended');
   assert.equal(end.sourceStarts,1);assert.equal(end.reconnects,1);
   assert.ok(Number.isFinite(end.lastUpstreamMediaDurationMs));
   assert.equal(recovered.sourceStarts,2);assert.equal(recovered.reconnects,1);
   assert.ok(Number.isFinite(recovered.lastRetryDelayMs));
   assert.ok(Number.isSafeInteger(end.transportClock.samples));
   assert.ok(!JSON.stringify(events).includes('http'));
   await reader.cancel();
 },{reconnectOnUpstreamEnd:true,lookup:async()=>{
   if(++lookups===3)await gate;
   return [{address:'8.8.8.8',family:4}];
 },fetchImpl:async()=>{
   if(++calls===1)return new Response(initial);
   return new Response(new ReadableStream({start(c){c.enqueue(fresh)}}));
 }});
});

test('sole-viewer pacing shares its deadline across slices of a live burst',{timeout:10000},async()=>{
 const burst=Buffer.alloc(256*1024,0x11);burst[0]=0x47;
 const broker=createLiveFanout({
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  acquireIngressHold:async()=>({ok:true,close:async()=>true}),
  maxViewerQueueBytes:512*1024,
  fetchImpl:async()=>new Response(new ReadableStream({start(c){c.enqueue(burst)}}),
   {headers:{'content-type':'video/mp2t'}})
 });
 class SlowViewer extends EventEmitter{
  headersSent=false;destroyed=false;writableEnded=false;writes=0;firstAt=null;
  writeHead(){this.headersSent=true}
  get writableLength(){
   this.firstAt??=performance.now();
   return this.writes===0&&performance.now()-this.firstAt>=1200?0:512*1024;
  }
  write(){this.writes++;return false}
  destroy(){this.destroyed=true;this.emit('close')}
  end(){this.writableEnded=true;this.emit('close')}
 }
 const viewer=new SlowViewer();
 try{
  await broker.handle({method:'GET'},viewer,SOURCE);
  const limit=performance.now()+5000;
  while(!viewer.destroyed&&performance.now()<limit)
   await new Promise(resolve=>setTimeout(resolve,20));
  const stats=broker.stats();
  assert.equal(viewer.writes,1);
  assert.equal(viewer.destroyed,true);
  assert.equal(stats.viewerPaceWaits,2);
  assert.equal(stats.viewerPaceBudgetExhausted,1);
  assert.ok(stats.viewerPaceWaitMs<2900,'both slices share one two-second pacing budget');
  assert.equal(stats.slowViewerDisconnects,1);
  const incident=stats.events.find(e=>e.kind==='slow_viewer_disconnect');
  assert.ok(incident);
  assert.equal(incident.queuedBytes,512*1024);
  assert.equal(incident.incomingBytes,128*1024);
  assert.equal(incident.viewers,1);
  assert.ok(Number.isFinite(incident.maxLocalDeliveryDelayMs));
 }finally{broker.close()}
});

test('a locally delayed upstream chunk is never cached as fresh for a late viewer',{timeout:5000},async()=>{
 let now=1000;
 const broker=createLiveFanout({
  clock:()=>now,lateJoinReplayAgeMs:100,maxViewerQueueBytes:512*1024,
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  acquireIngressHold:async()=>({ok:true,close:async()=>true}),
  fetchImpl:async()=>new Response(new ReadableStream({start(c){c.enqueue(packet)}}),
   {headers:{'content-type':'video/mp2t'}})
 });
 class Viewer extends EventEmitter{
  headersSent=false;destroyed=false;writableEnded=false;writes=0;reads=0;
  writeHead(){this.headersSent=true}
  get writableLength(){
   if(this.reads++===0){now+=500;return 512*1024}
   return 0;
  }
  write(){this.writes++;return true}
  destroy(){this.destroyed=true;this.emit('close')}
  end(){this.writableEnded=true;this.emit('close')}
 }
 const viewer=new Viewer();
 try{
  await broker.handle({method:'GET'},viewer,SOURCE);
  for(let i=0;i<100&&viewer.writes===0;i++)await new Promise(r=>setTimeout(r,10));
  const stats=broker.stats();
  assert.equal(viewer.writes,1,'existing viewer still receives media');
  assert.equal(stats.bufferedBootstrapBytes,0,'stale source bytes are not replayable');
  assert.equal(stats.staleBootstrapChunksSkipped,1);
  assert.equal(stats.channels[0].maxLocalDeliveryDelayMs,500);
  assert.equal(stats.channels[0].lastUpstreamReadAgeMs,500);
  assert.equal(stats.channels[0].lastMediaAgeMs,0);
 }finally{broker.close()}
});

test('virtual 24-hour two-channel soak isolates repeated clean EOF and preserves live viewers',{timeout:15000},async()=>{
 let now=1000;
 const writers={},starts={a:0,b:0};
 const scopes={a:'550e8400-e29b-41d4-a716-446655440000',b:'550e8400-e29b-41d4-a716-446655440001'};
 const broker=createLiveFanout({
  clock:()=>now,maxFeeds:4,reconnectOnUpstreamEnd:true,
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  acquireIngressHold:async()=>({ok:true,close:async()=>true}),
  fetchImpl:async url=>{
   const key=url.pathname.endsWith('/a.ts')?'a':'b';
   starts[key]++;
   return new Response(new ReadableStream({start(c){writers[key]=c}}),
    {headers:{'content-type':'video/mp2t'}});
  }
 });
 class Viewer extends EventEmitter{
  headersSent=false;destroyed=false;writableEnded=false;writableLength=0;
  writes=0;lastMark=null;
  writeHead(status){assert.equal(status,200);this.headersSent=true}
  write(bytes){this.writes++;this.lastMark=bytes[1];return true}
  destroy(){this.destroyed=true;this.emit('close')}
  end(){this.writableEnded=true;this.emit('close')}
 }
 const viewers={a:new Viewer(),b:new Viewer()};
 const until=async fn=>{
  const deadline=performance.now()+4000;
  while(!fn()&&performance.now()<deadline)await new Promise(r=>setTimeout(r,5));
  assert.ok(fn(),'expected bounded soak progress');
 };
 const send=(key,mark)=>{
  const bytes=Buffer.from(packet);bytes[1]=mark;
  writers[key].enqueue(bytes);
 };
 try{
  for(const key of ['a','b'])await broker.handle({method:'GET'},viewers[key],
   'https://licensed.example/live/account/'+key+'.ts',
   {licensedSourceId:scopes[key],providerMaxConcurrentFeeds:1});
  await until(()=>writers.a&&writers.b);
  send('a',1);send('b',1);await until(()=>viewers.a.writes===1&&viewers.b.writes===1);
  for(let hour=1;hour<=24;hour++){
   now+=3600000;
   const mark=hour+1;
   if(hour%4===0){
    // Send sustained media before the simulated EOF, preserving the
    // existing retry budget and healthy channel.
    send('a',mark);send('b',mark);
    await until(()=>viewers.a.lastMark===mark&&viewers.b.lastMark===mark);
    const old=writers.a;old.close();
    const healthyWrites=viewers.b.writes;
    send('b',100+hour);await until(()=>viewers.b.writes===healthyWrites+1);
    await until(()=>writers.a!==old);
    send('a',100+hour);await until(()=>viewers.a.lastMark===100+hour);
   }else{
    send('a',mark);send('b',mark);
    await until(()=>viewers.a.lastMark===mark&&viewers.b.lastMark===mark);
   }
   const stats=broker.stats();
   assert.equal(stats.viewers,2);assert.equal(stats.activeFeeds,2);
   assert.equal(stats.slowViewerDisconnects,0);
   assert.equal(stats.sourceReleaseStalls,0);
   assert.ok(stats.bufferedBootstrapBytes<=2*stats.lateJoinReplayLimitBytes);
  }
  const stats=broker.stats();
  assert.deepEqual(starts,{a:7,b:1});
  assert.equal(stats.reconnectRecovered,6);
  assert.equal(stats.reconnectExhaustions,0);
  assert.equal(viewers.a.writes,31);assert.equal(viewers.b.writes,31);
  assert.ok(Object.values(viewers).every(v=>!v.destroyed&&!v.writableEnded));
 }finally{broker.close()}
});

test('opt-in TS reconnect sends discontinuity before new payload and keeps raw PCR rollback evidence',{timeout:6000},async()=>{
 const make=(ticks,cc)=>{
  const b=Buffer.alloc(188,0x55);b[0]=0x47;b[1]=1;b[2]=0;b[3]=0x30|cc;b[4]=7;b[5]=0x10;
  b[6]=Math.floor(ticks/2**25)&255;b[7]=Math.floor(ticks/2**17)&255;
  b[8]=Math.floor(ticks/2**9)&255;b[9]=Math.floor(ticks/2)&255;b[10]=(ticks%2)*128|0x7e;b[11]=0;
  return b;
 };
 const before=Buffer.concat([make(900000,0),make(990000,1)]);
 const after=Buffer.concat([make(90000,0),make(180000,1)]);
 let writer,calls=0;
 await service(async(base,fanout)=>{
  const response=await fetch(base+'/live'),reader=response.body.getReader();
  const readBytes=async n=>{const chunks=[];let size=0;while(size<n){const v=await reader.read();assert.equal(v.done,false);chunks.push(Buffer.from(v.value));size+=v.value.length}return Buffer.concat(chunks)};
  assert.deepEqual(await readBytes(before.length),before);
  writer.close();
  const expected=Buffer.from(after);expected[5]|=128;
  assert.deepEqual(await readBytes(after.length),expected);
  const stats=fanout.stats();
  assert.equal(stats.reconnectDiscontinuityMarkedPids,1);
  assert.equal(stats.channels[0].transportClock.backwardAcross,1);
  assert.equal(stats.channels[0].transportClock.signalledDiscontinuities,0);
  assert.equal(stats.channels[0].outputTransportClock.backwardAcross,0);
  assert.equal(stats.channels[0].outputTransportClock.signalledDiscontinuities,1);
  assert.equal(stats.channels[0].outputTransportClock.decodedVideoVerified,false);
  assert.equal(calls,2);
  await reader.cancel();
 },{reconnectOnUpstreamEnd:true,reconnectDiscontinuity:true,outputClockEvidence:true,fetchImpl:async()=>{
   calls++;return new Response(new ReadableStream({start(c){if(calls===1){writer=c;c.enqueue(before)}else c.enqueue(after)}}));
 }});
});

test('cumulative live pacing budget across bursts resets only after the window',()=>{
  const row={};
  assert.equal(relayViewerPaceDeadline(row,1000),3000);
  row.viewerPaceWindowMs=1200;
  assert.equal(relayViewerPaceDeadline(row,2500),3300);
  row.viewerPaceWindowMs=2000;
  assert.equal(relayViewerPaceDeadline(row,3400),3400);
  row.viewerPaceWindowMs=2100;
  assert.equal(relayViewerPaceDeadline(row,4000),4000);
  assert.equal(relayViewerPaceDeadline(row,11000),13000);
  assert.equal(row.viewerPaceWindowMs,0);
  assert.equal(relayViewerPaceDeadline(row,500),2500);
});

test('repeated upstream bursts cannot accumulate pacing delay for one slow viewer',{timeout:10000},async()=>{
  let writer;
  const upstream=new ReadableStream({start(c){writer=c}});
  const broker=createLiveFanout({
    lookup:async()=>[{address:'8.8.8.8',family:4}],
    acquireIngressHold:async()=>({ok:true,close:async()=>true}),
    maxViewerQueueBytes:512*1024,
    fetchImpl:async()=>new Response(upstream)
  });
  class Viewer extends EventEmitter{
    headersSent=false;destroyed=false;writableEnded=false;writes=0;firstAt=null;
    writeHead(){this.headersSent=true}
    get writableLength(){
      this.firstAt??=performance.now();
      return performance.now()-this.firstAt>=1250?0:512*1024;
    }
    write(){this.writes++;this.firstAt=null;return false}
    destroy(){this.destroyed=true;this.emit('close')}
    end(){this.writableEnded=true;this.emit('close')}
  }
  const viewer=new Viewer();
  try{
    await broker.handle({method:'GET'},viewer,SOURCE);
    writer.enqueue(packet);writer.enqueue(packet);
    const until=performance.now()+5000;
    while(!viewer.destroyed&&performance.now()<until)
      await new Promise(r=>setTimeout(r,20));
    const stats=broker.stats();
    assert.equal(viewer.writes,1);
    assert.equal(viewer.destroyed,true);
    assert.equal(stats.slowViewerDisconnects,1);
    assert.equal(stats.viewerPaceBudgetExhausted,1);
    assert.ok(stats.viewerPaceWaitMs<2400,'both bursts share the pacing budget');
  }finally{broker.close()}
});

test('V5 flap pacing preserves fast initial recovery and bounds repeated EOF backoff',()=>{
  assert.equal(relayFlapDelayMs(100,0),100);
  assert.equal(relayFlapDelayMs(100,2),100);
  assert.equal(relayFlapDelayMs(100,3),500);
  assert.equal(relayFlapDelayMs(100,4),1000);
  assert.equal(relayFlapDelayMs(100,5),2000);
  assert.equal(relayFlapDelayMs(900,3),900);
  for(let i=0;i<20;i++)assert.ok(relayFlapDelayMs(100,i)<=2000);
});

test('V5 Smart Buffer trims only unaligned bootstrap prefix and preserves tail',()=>{
  const make=(i)=>{const b=Buffer.alloc(188,i);b[0]=0x47;b[1]=1;b[2]=0;b[3]=0x10|(i&15);return b};
  const good=Buffer.concat([make(1),make(2),make(3),make(4).subarray(0,51)]);
  const bytes=Buffer.concat([Buffer.alloc(31,0x55),good]);
  assert.deepEqual(alignedTsBootstrap([bytes.subarray(0,177),bytes.subarray(177,300),bytes.subarray(300)]),good);
  assert.equal(alignedTsBootstrap([Buffer.alloc(1000,0x11)]).length,0);
  assert.equal(alignedTsBootstrap([make(1),make(2)]).length,0);
  // No alignment when every possible header has invalid adaptation control.
  const invalid=Buffer.alloc(188*4);for(let i=0;i<invalid.length;i+=188)invalid[i]=0x47;
  assert.equal(alignedTsBootstrap([invalid]).length,0);
  assert.deepEqual(alignedTsBootstrap([good]),good);
});

test('V5 recovery counter waits for actual queued TS rather than a split first packet',{timeout:8000},async()=>{
  let first,second,calls=0;
  const make=()=>{const b=Buffer.alloc(188,0x55);b[0]=0x47;b[1]=1;b[2]=0;b[3]=0x10;return b;};
  const bytes=Buffer.concat([make(),make(),make()]);
  const waitFor=async fn=>{
    const until=Date.now()+3000;
    while(!fn()){assert.ok(Date.now()<until,'timed out');await new Promise(r=>setTimeout(r,10));}
  };
  await service(async(base,fanout)=>{
    const response=await fetch(base+'/live'),reader=response.body.getReader();
    try{
      let size=0;while(size<bytes.length){const r=await reader.read();assert.equal(r.done,false);size+=r.value.length;}
      first.close();
      await waitFor(()=>!!second&&fanout.stats().channels[0]?.sourceStarts===2);
      await new Promise(r=>setTimeout(r,50));
      assert.equal(fanout.stats().reconnectRecovered,0);
      second.enqueue(bytes.subarray(50));
      await waitFor(()=>fanout.stats().reconnectRecovered===1);
      assert.equal(calls,2);
    }finally{await reader.cancel();}
  },{reconnectOnUpstreamEnd:true,reconnectDiscontinuity:true,fetchImpl:async()=>{
    calls++;return new Response(new ReadableStream({start(c){
      if(calls===1){first=c;c.enqueue(bytes)}else{second=c;c.enqueue(bytes.subarray(0,50))}
    }}));
  }});
});


test('V5.1 queue tuning preserves default and rejects unsafe values',()=>{
  assert.equal(relayViewerQueueLimit(undefined),2097152);
  assert.equal(relayViewerQueueLimit('3145728'),3145728);
  assert.equal(relayViewerQueueLimit('4194304'),4194304);
  for(const value of ['0','524287','4194305','Infinity','3e6','',null])
    assert.throws(()=>relayViewerQueueLimit(value),/relay_viewer_queue_invalid/);
  const broker=createRelayBroker({runtimeLeaseEnv:{BLOFY_RELAY_VIEWER_QUEUE_BYTES:'3145728'},sharedLiveEnabled:true});
  assert.equal(broker.stats().fanout.maxViewerQueueBytes,3145728);
});


test('V5.1 clean source EOF reports bounded byte/framing evidence without source metadata',{timeout:6000},async()=>{
 let calls=0,writer;
 await service(async(base,fanout)=>{
  const response=await fetch(base+'/live');const reader=response.body.getReader();
  assert.equal((await reader.read()).done,false);
  writer.close();
  const deadline=Date.now()+3000;
  while(!fanout.stats().channels[0]?.lastUpstreamEnd){
   assert.ok(Date.now()<deadline);await new Promise(r=>setTimeout(r,10));
  }
  const evidence=fanout.stats().channels[0].lastUpstreamEnd;
  assert.deepEqual(evidence,{reason:'fanout_upstream_ended',status:200,framing:'content_length',declaredBytes:packet.length,receivedBytes:packet.length,redirectHops:0,lengthMatched:true});
  assert.doesNotMatch(JSON.stringify(evidence),/licensed\.example|secret-header/);
  await reader.cancel();
 },{reconnectOnUpstreamEnd:true,fetchImpl:async()=>{
  calls++;return new Response(new ReadableStream({start(c){if(calls===1)writer=c;c.enqueue(packet)}}),{headers:{'content-length':String(packet.length),'x-private-test':'secret-header'}});
 }});
});


test('V5.1 150 healthy simulated viewers across three licensed feeds survive isolated EOF and a slow peer',{timeout:12000},async()=>{
 const writers={},starts={a:0,b:0,c:0},active={a:0,b:0,c:0},peak={a:0,b:0,c:0};
 const scopes={a:'550e8400-e29b-41d4-a716-446655440000',b:'550e8400-e29b-41d4-a716-446655440001',c:'550e8400-e29b-41d4-a716-446655440002'};
 const broker=createLiveFanout({
  maxFeeds:3,maxViewersPerFeed:64,maxTotalViewers:180,maxViewerQueueBytes:3145728,
  reconnectOnUpstreamEnd:true,adaptiveFlapPacing:true,smartBootstrap:true,
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  acquireIngressHold:async()=>({ok:true,close:async()=>true}),
  fetchImpl:async url=>{
   const k=url.pathname.slice(-4,-3);starts[k]++;active[k]++;peak[k]=Math.max(peak[k],active[k]);
   let done=false;const finish=()=>{if(!done){done=true;active[k]--;}};
   return new Response(new ReadableStream({start(controller){writers[k]={controller,close(){finish();controller.close()}}},cancel(){finish()}}),{headers:{'content-type':'video/mp2t'}});
  }
 });
 class Viewer extends EventEmitter{
  headersSent=false;destroyed=false;writableEnded=false;lastMark=null;writes=0;
  constructor(slow=false){super();this.slow=slow}
  get writableLength(){return this.slow?3145728:0}
  writeHead(status){assert.equal(status,200);this.headersSent=true}
  write(bytes){this.writes++;this.lastMark=bytes[1];return !this.slow}
  destroy(){this.destroyed=true;this.emit('close')}
  end(){this.writableEnded=true;this.emit('close')}
 }
 const groups=Object.fromEntries(Object.keys(scopes).map(k=>[k,Array.from({length:50},()=>new Viewer())]));
 const slow=new Viewer(true);
 const until=async fn=>{const deadline=performance.now()+5000;while(!fn()&&performance.now()<deadline)await new Promise(r=>setTimeout(r,5));assert.ok(fn(),'bounded load progress')};
 const attach=(k,v)=>broker.handle({method:'GET'},v,'https://licensed.example/live/account/'+k+'.ts',{licensedSourceId:scopes[k],providerMaxConcurrentFeeds:1});
 const send=(k,mark)=>{const bytes=Buffer.from(packet);bytes[1]=mark;writers[k].controller.enqueue(bytes)};
 try{
  for(const k of Object.keys(groups))for(const v of groups[k])await attach(k,v);
  await attach('a',slow);
  await until(()=>Object.keys(writers).length===3);
  assert.equal(broker.stats().viewers,151);
  for(const k of Object.keys(groups))send(k,1);
  await until(()=>slow.destroyed&&Object.values(groups).flat().every(v=>v.lastMark===1));
  assert.equal(broker.stats().viewers,150);
  const old=writers.a;old.close();
  send('b',2);send('c',2);
  await until(()=>groups.b.every(v=>v.lastMark===2)&&groups.c.every(v=>v.lastMark===2));
  await until(()=>writers.a!==old);
  send('a',2);
  await until(()=>groups.a.every(v=>v.lastMark===2));
  const stats=broker.stats();
  assert.equal(stats.activeFeeds,3);assert.equal(stats.viewers,150);
  assert.equal(stats.peakViewersOnOneFeed,51);
  assert.equal(stats.slowViewerDisconnects,1);
  assert.equal(stats.reconnectRecovered,1);
  assert.deepEqual(starts,{a:2,b:1,c:1});assert.deepEqual(peak,{a:1,b:1,c:1});
  assert.ok(Object.values(groups).flat().every(v=>v.writes===2&&!v.destroyed&&!v.writableEnded));
  assert.equal(stats.totalViewerLimitRejections,0);
 }finally{broker.close()}
});


test('V5.1 bootstrap prefers most recent PAT and video random-access hint, preserves exact live tail',()=>{
 const pat=()=>{const b=Buffer.alloc(188,0xff);b[0]=0x47;b[1]=0x40;b[2]=0;b[3]=0x10;b[4]=0;
  b[5]=0;b[6]=0xb0;b[7]=13;b[8]=0;b[9]=1;b[10]=0xc1;b[11]=0;b[12]=0;return b};
 const pes=(id=0xe0,random=true)=>{const b=Buffer.alloc(188,0x55);b[0]=0x47;b[1]=0x41;b[2]=0;b[3]=0x30;b[4]=1;b[5]=random?0x40:0;
  b[6]=0;b[7]=0;b[8]=1;b[9]=id;return b};
 const tail=Buffer.from([0x47,0x01,0x00]);
 const first=Buffer.concat([pes(),pat(),pes(),pes(0xc0)]);
 const latest=Buffer.concat([pat(),pes(),pes(0xe0,false),tail]);
 const whole=Buffer.concat([first,latest]);
 const selected=keyframeBootstrapSuffix(whole);
 assert.equal(selected.selected,true);assert.deepEqual(selected.bytes,latest);
 for(const data of [Buffer.concat([pes(),pes()]),Buffer.concat([pat(),pes(0xc0)]),Buffer.concat([pat(),pes(0xe0,false)])]){
  const fallback=keyframeBootstrapSuffix(data);assert.equal(fallback.selected,false);assert.deepEqual(fallback.bytes,data);
 }
 const malformed=Buffer.from(whole);malformed[188]=0;
 assert.equal(keyframeBootstrapSuffix(malformed).selected,false);
});


test('V5.1 experimental fanout retains one remux worker across sequential source EOF',{timeout:8000},async()=>{
 let calls=0,workers=0,stops=0,first;
 const fixture=mark=>{
  const b=Buffer.alloc(188*3,mark);
  for(let p=0;p<b.length;p+=188){b[p]=0x47;b[p+1]=0;b[p+2]=0x64;b[p+3]=0x10|((p/188)&15);}
  return b;
 };
 const a=fixture(0x33),b=fixture(0x44);
 await service(async(base,fanout)=>{
  const response=await fetch(base+'/live');assert.equal(response.status,200);
  const reader=response.body.getReader();
  const readUntil=async(expected)=>{
   const parts=[];let n=0;
   while(n<expected.length){const v=await reader.read();assert.equal(v.done,false);parts.push(Buffer.from(v.value));n+=v.value.length;}
   assert.deepEqual(Buffer.concat(parts),expected);
  };
  // The fake worker deliberately changes a payload byte in every output:
  // any bypass of its output would fail the byte-for-byte checks.
  const transformed=bytes=>{const copy=Buffer.from(bytes);for(let p=0;p<copy.length;p+=188)if(copy[p+3]&0x10)copy[p+4]^=1;return copy};
  await readUntil(transformed(a));first.close();
  const marker=Buffer.alloc(188,0xff);marker[0]=0x47;marker[1]=0;marker[2]=0x64;marker[3]=0x2f;marker[4]=183;marker[5]=0x80;
  await readUntil(transformed(Buffer.concat([marker,b])));
  const stats=fanout.stats();
  assert.equal(workers,1);assert.equal(calls,2);
  assert.equal(stats.experimentalRemuxWorkersStarted,1);
  assert.equal(stats.experimentalRemuxOutputBytes,a.length+marker.length+b.length);
  assert.equal(stats.experimentalRemuxFailures,0);
  assert.equal(stats.reconnectRecovered,0,'input acceptance is not verified playback recovery');
  await reader.cancel();
 },{maxFeeds:1,reconnectOnUpstreamEnd:true,reconnectDiscontinuity:true,
   experimentalRemuxFactory:()=>{
    workers++;const output=new PassThrough();let stopped=false;
    return {output,async write(bytes){const copy=Buffer.from(bytes);for(let p=0;p<copy.length;p+=188)if(copy[p+3]&0x10)copy[p+4]^=1;output.write(copy);},
      async stop(){if(!stopped){stopped=true;stops++;output.destroy();}}};
   },fetchImpl:async()=>{calls++;return new Response(new ReadableStream({start(c){if(calls===1){first=c;c.enqueue(a)}else c.enqueue(b)}}));}
 });
 assert.equal(stops,1);
});

test('V5.1 experimental remux requires bounded feeds and explicit discontinuity mode',()=>{
 const factory=()=>{throw Error('must not spawn')};
 assert.throws(()=>createLiveFanout({experimentalRemuxFactory:factory}),/fanout_experimental_remux_invalid/);
 assert.throws(()=>createLiveFanout({maxFeeds:5,reconnectDiscontinuity:true,experimentalRemuxFactory:factory}),/fanout_experimental_remux_invalid/);
});


test('V5.1 experimental remux stalls are bounded even when worker accepts every write',{timeout:6000},async()=>{
 let now=1000,writes=0,stops=0,upstreamCalls=0;
 const chunk=Buffer.alloc(188*350,0x55);
 for(let p=0;p<chunk.length;p+=188){chunk[p]=0x47;chunk[p+1]=0;chunk[p+2]=0x64;chunk[p+3]=0x10|((p/188)&15);}
 const broker=createLiveFanout({
  clock:()=>now,maxFeeds:1,reconnectOnUpstreamEnd:true,reconnectDiscontinuity:true,
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  acquireIngressHold:async()=>({ok:true,close:async()=>true}),
  experimentalRemuxFactory:()=>{
   const output=new PassThrough();let stopped=false;
   return {output,async write(){writes++;now+=2000;},
    async stop(){if(!stopped){stopped=true;stops++;output.destroy();}}};
  },
  fetchImpl:async()=>{upstreamCalls++;return new Response(new ReadableStream({
   start(c){for(let i=0;i<12;i++)c.enqueue(chunk);}
  }),{headers:{'content-type':'video/mp2t'}});}
 });
 const viewer=new EventEmitter();
 Object.assign(viewer,{headersSent:false,destroyed:false,writableEnded:false,writableLength:0,
  writeHead(){this.headersSent=true;},write(){return true;},
  end(){this.writableEnded=true;this.emit('close');},
  destroy(){this.destroyed=true;this.emit('close');}});
 try{
  await broker.handle({method:'GET'},viewer,SOURCE);
  const deadline=Date.now()+3000;
  while(broker.stats().activeFeeds&&Date.now()<deadline)await new Promise(r=>setTimeout(r,10));
  const stats=broker.stats();
  assert.equal(stats.experimentalRemuxOutputStalls,1);
  assert.equal(stats.experimentalRemuxFailures,1);
  assert.equal(stats.experimentalRemuxOutputBytes,0);
  assert.equal(stats.activeFeeds,0);
  assert.equal(upstreamCalls,1);
  assert.equal(stops,1);
  assert.ok(writes>=7&&writes<24);
 }finally{broker.close();}
});


test('V5.1 scoped remux canary preserves 16 global feeds and excludes other licensed sources',{timeout:6000},async()=>{
 const scope='550e8400-e29b-41d4-a716-446655440000',other='550e8400-e29b-41d4-a716-446655440001';
 let workers=0,opens=0;
 const data=Buffer.alloc(188*3,0x55);
 for(let p=0;p<data.length;p+=188){data[p]=0x47;data[p+1]=0;data[p+2]=0x64;data[p+3]=0x10;}
 const broker=createLiveFanout({maxFeeds:16,reconnectDiscontinuity:true,
  experimentalRemuxSourceScope:scope,
  experimentalRemuxFactory:()=>{workers++;const output=new PassThrough();
   return {output,async write(bytes){output.write(bytes)},async stop(){output.destroy()}};},
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  acquireIngressHold:async()=>({ok:true,close:async()=>true}),
  fetchImpl:async()=>{opens++;return new Response(new ReadableStream({start(c){c.enqueue(data)}}))}});
 class Viewer extends EventEmitter{
  headersSent=false;destroyed=false;writableEnded=false;writableLength=0;writes=0;status=null;
  writeHead(status){this.headersSent=true;this.status=status}
  write(){this.writes++;return true}
  end(){this.writableEnded=true;this.emit('close')}
  destroy(){this.destroyed=true;this.emit('close')}
 }
 const a=new Viewer(),b=new Viewer(),busy=new Viewer();
 const attach=(v,suffix,licensedSourceId)=>broker.handle({method:'GET'},v,'https://licensed.example/live/'+suffix+'.ts',{licensedSourceId,providerMaxConcurrentFeeds:2});
 const until=async fn=>{const deadline=Date.now()+3000;while(!fn()&&Date.now()<deadline)await new Promise(r=>setTimeout(r,10));assert.ok(fn())};
 try{
  await attach(a,'a',scope);await until(()=>a.writes>0);
  await attach(b,'b',other);await until(()=>b.writes>0);
  await attach(busy,'c',scope);await until(()=>busy.writableEnded);
  assert.equal(busy.status,503);assert.equal(workers,1);assert.equal(opens,2);
  await until(()=>broker.stats().activeFeeds===2);
  assert.equal(broker.stats().maxFeeds,16);
  assert.equal(broker.stats().viewers,2);
 }finally{broker.close()}
});

test('V5.1 broker remux canary needs explicit licensed scope and discontinuity',()=>{
 assert.throws(()=>createRelayBroker({sharedLiveEnabled:true,runtimeLeaseEnv:{BLOFY_RELAY_REMUX_CANARY:'1'}}),/relay_remux_canary_config_invalid/);
 const broker=createRelayBroker({sharedLiveEnabled:true,sharedLiveMaxFeeds:16,runtimeLeaseEnv:{
  BLOFY_RELAY_REMUX_CANARY:'1',BLOFY_RELAY_REMUX_CANARY_SCOPE:'550e8400-e29b-41d4-a716-446655440000',
  BLOFY_RELAY_TS_DISCONTINUITY:'1'}});
 assert.equal(broker.stats().fanout.maxFeeds,16);
 assert.equal(broker.stats().fanout.experimentalRemuxWorkersStarted,0);
});

test('extended outage pacing is bounded, staggered and restricted to temporary failures',()=>{
  assert.equal(relayOutageDelayMs(100,1,1,1,'fanout_upstream_ended',200),100);
  assert.equal(relayOutageDelayMs(500,2,1,1,'provider_unavailable',503),2000);
  assert.equal(relayOutageDelayMs(1000,3,1,1,'provider_unavailable',502),4000);
  assert.equal(relayOutageDelayMs(2000,4,1,1,'provider_unavailable',504),8000);
  assert.equal(relayOutageDelayMs(2000,5,1,1,'provider_unavailable',503),8000);
  assert.equal(relayOutageDelayMs(500,2,1,1,'provider_unavailable',400),500);
  assert.equal(relayOutageDelayMs(500,2,1,1,'provider_denied',429),500);
  assert.notEqual(relayOutageDelayMs(500,2,1,2,'other_transport',null),
    relayOutageDelayMs(500,2,2,2,'other_transport',null));
});
test('extended recovery keeps a viewer through three consecutive temporary HTTP failures',{timeout:26000},async()=>{
  let calls=0;
  const restored=Buffer.from(packet);restored[10]=0x55;
  await service(async(base,fanout)=>{
    const response=await fetch(base+'/live',{signal:AbortSignal.timeout(23000)});
    const reader=response.body.getReader();
    try{
      assert.deepEqual(Buffer.from((await reader.read()).value),packet);
      assert.deepEqual(Buffer.from((await reader.read()).value),restored);
      assert.equal(calls,5);
      const stats=fanout.stats();
      assert.equal(stats.upstreamReconnects,4);
      assert.equal(stats.reconnectExhaustions,0);
      assert.equal(stats.viewers,1);
      assert.ok(stats.events.some(e=>e.kind==='reconnecting'&&e.upstreamEnd?.status===503));
    }finally{await reader.cancel();}
  },{reconnectOnUpstreamEnd:true,extendedRecovery:true,maxReconnectAttempts:5,
    fetchImpl:async()=>{
      calls++;
      if(calls===1)return new Response(packet,{headers:{'content-type':'video/mp2t'}});
      if(calls<=4)return new Response(null,{status:503});
      return new Response(new ReadableStream({start(c){c.enqueue(restored)}}),
        {headers:{'content-type':'video/mp2t'}});
    }});
});
test('extended recovery does not retry a permanent HTTP rejection',async()=>{
  let calls=0;
  await service(async(base,fanout)=>{
    const response=await fetch(base+'/live',{signal:AbortSignal.timeout(4000)});
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),packet);
    assert.equal(calls,2);
    assert.equal(fanout.stats().upstreamReconnects,1);
    assert.ok(fanout.stats().events.some(e=>e.kind==='failed'&&e.upstreamEnd?.status===400));
  },{reconnectOnUpstreamEnd:true,extendedRecovery:true,maxReconnectAttempts:5,
    fetchImpl:async()=>++calls===1?new Response(packet,{headers:{'content-type':'video/mp2t'}}):new Response(null,{status:400})});
});

test('account collision evidence recognizes identical live credentials across scopes without disclosing them',()=>{
 const a='550e8400-e29b-41d4-a716-446655440000',b='550e8400-e29b-41d4-a716-446655440001';
 const row=(sourceUrl,licensedSourceId,providerMaxConcurrentFeeds)=>({sourceUrl,licensedSourceId,providerMaxConcurrentFeeds});
 const rows=[
  row('https://example.com/live/private-user/private-pass/1.ts',a,1),
  row('https://example.com/live/private-user/private-pass/2.ts',b,1),
  row('https://example.com/live/private-user/private-pass/3.ts',null,null),
  row('https://example.com/live/other-user/other-pass/4.ts',a,1),
  row('https://example.com/opaque/5.ts',null,null),
  row('https://other.example/live/private-user/private-pass/6.ts',b,1)
 ];
 const e=liveAccountCollisionEvidence(rows);
 assert.deepEqual(e,{recognizedAccounts:3,unknownFeeds:1,unscopedFeeds:2,
   sharedAccountGroups:1,sharedAccountsAcrossScopes:1,sharedAccountsWithUnscopedFeeds:1,
   sharedAccountsAboveKnownLimit:1,providerQuotaIndependenceVerified:false});
 assert.doesNotMatch(JSON.stringify(e),/private-user|private-pass|example\.com|550e8400/);
});
test('account collision evidence does not mistake authorized multi-channel delivery for above-limit admission',()=>{
 const scope='550e8400-e29b-41d4-a716-446655440000';
 const rows=['1','2'].map(id=>({sourceUrl:'https://example.com/live/u/p/'+id+'.ts',licensedSourceId:scope,providerMaxConcurrentFeeds:2}));
 const e=liveAccountCollisionEvidence(rows);
 assert.equal(e.sharedAccountGroups,1);assert.equal(e.sharedAccountsAboveKnownLimit,0);
 assert.equal(e.sharedAccountsAcrossScopes,0);
 assert.equal(liveAccountCollisionEvidence([{sourceUrl:'https://example.com/live/%FF/p/1.ts'}]).unknownFeeds,1);
});

test('opt-in drain grace saves a progressing sole viewer but does not extend a stalled viewer',{timeout:10000},async()=>{
  for(const progressing of [true,false]){
    let writer;
    const upstream=new ReadableStream({start(c){writer=c}});
    const broker=createLiveFanout({
      lookup:async()=>[{address:'8.8.8.8',family:4}],
      acquireIngressHold:async()=>({ok:true,close:async()=>true}),
      maxViewerQueueBytes:512*1024,progressAwarePacing:true,
      fetchImpl:async()=>new Response(upstream)
    });
    class Viewer extends EventEmitter{
      headersSent=false;destroyed=false;writableEnded=false;writes=0;firstAt=null;
      writeHead(){this.headersSent=true}
      get writableLength(){
        this.firstAt??=performance.now();
        const elapsed=performance.now()-this.firstAt;
        return progressing?(elapsed>=2200?0:elapsed>=1700?480*1024:512*1024):512*1024;
      }
      write(){this.writes++;return true}
      destroy(){this.destroyed=true;this.emit('close')}
      end(){this.writableEnded=true;this.emit('close')}
    }
    const viewer=new Viewer();
    try{
      await broker.handle({method:'GET'},viewer,SOURCE);
      writer.enqueue(Buffer.concat(Array.from({length:200},()=>packet)));
      const until=performance.now()+3500;
      while(!viewer.writes&&!viewer.destroyed&&performance.now()<until)
        await new Promise(r=>setTimeout(r,20));
      const stats=broker.stats();
      assert.equal(stats.progressAwarePacingEnabled,true);
      assert.equal(stats.viewerProgressGraceWaits,progressing?1:0);
      assert.equal(viewer.writes,progressing?1:0);
      assert.equal(viewer.destroyed,!progressing);
      assert.equal(stats.slowViewerDisconnects,progressing?0:1);
      assert.ok(stats.viewerPaceWaitMs<2900);
    }finally{broker.close()}
  }
});


test('V5.2 one progress grace survives multiple slices of the same burst',{timeout:6500},async()=>{
  let writer;
  const upstream=new ReadableStream({start(c){writer=c}});
  const broker=createLiveFanout({
    lookup:async()=>[{address:'8.8.8.8',family:4}],
    acquireIngressHold:async()=>({ok:true,close:async()=>true}),
    maxViewerQueueBytes:512*1024,progressAwarePacing:true,
    fetchImpl:async()=>new Response(upstream)
  });
  class Viewer extends EventEmitter{
    headersSent=false;destroyed=false;writableEnded=false;writes=0;firstAt=null;
    writeHead(){this.headersSent=true}
    get writableLength(){
      this.firstAt??=performance.now();
      const elapsed=performance.now()-this.firstAt;
      if(this.writes===0)return elapsed>=2200?380*1024:elapsed>=1700?480*1024:512*1024;
      return elapsed>=2450?0:512*1024;
    }
    write(){this.writes++;return true}
    destroy(){this.destroyed=true;this.emit('close')}
    end(){this.writableEnded=true;this.emit('close')}
  }
  const viewer=new Viewer();
  try{
    await broker.handle({method:'GET'},viewer,SOURCE);
    // packet contains three TS packets (564 bytes). Use exactly two
    // output slices; the second must use the remaining original grace.
    const burst=Buffer.concat(Array.from({length:333},()=>packet));
    assert.ok(burst.length>128*1024&&burst.length<=256*1024);
    writer.enqueue(burst);
    const until=performance.now()+3500;
    while(viewer.writes<2&&!viewer.destroyed&&performance.now()<until)
      await new Promise(r=>setTimeout(r,20));
    assert.equal(viewer.writes,2);
    assert.equal(viewer.destroyed,false);
    const stats=broker.stats();
    assert.equal(stats.viewerProgressGraceWaits,1);
    assert.equal(stats.slowViewerDisconnects,0);
    assert.ok(stats.viewerPaceWaitMs<2900);
  }finally{broker.close()}
});


test('V5.2 lab compares retained HTTP with response reset after measured transport gap',{timeout:12000},async()=>{
  for(const reset of [null,5000]){
    let calls=0,now=1000,writer;
    const restored=Buffer.from(packet);restored[10]=0x55;
    await service(async(base,broker)=>{
      const response=await fetch(base+'/live',{signal:AbortSignal.timeout(5000)});
      const reader=response.body.getReader();
      try{
        assert.deepEqual(Buffer.from((await reader.read()).value),packet);
        writer.close();
        if(reset===null){
          assert.deepEqual(Buffer.from((await reader.read()).value),restored);
          assert.equal(broker.stats().experimentalRecoveryViewerResets,0);
        }else{
          // The old HTTP response must not carry the new source session.
          // A real external player may or may not reconnect automatically.
          const result=await reader.read().then(x=>({done:x.done}),()=>({done:true}));
          assert.equal(result.done,true);
          const next=await fetch(base+'/live',{signal:AbortSignal.timeout(5000)});
          const fresh=next.body.getReader();
          try{
            assert.deepEqual(Buffer.from((await fresh.read()).value),restored);
            assert.equal(broker.stats().experimentalRecoveryViewerResets,1);
            assert.equal(broker.stats().viewers,1);
          }finally{await fresh.cancel();}
        }
        const stats=broker.stats();
        assert.equal(calls,2);
        assert.equal(stats.recoveryTransportGapSamples,1);
        assert.equal(stats.maxRecoveryTransportGapMs,6000);
        assert.equal(stats.experimentalRecoveryResetEnabled,reset!==null);
      }finally{await reader.cancel().catch(()=>{});}
    },{clock:()=>now,reconnectOnUpstreamEnd:true,experimentalResetAfterRecoveryGapMs:reset,
      acquireIngressHold:async()=>({ok:true,close:async()=>true}),
      fetchImpl:async()=>{
        calls++;
        if(calls===1)return new Response(new ReadableStream({start(c){writer=c;c.enqueue(packet)}}));
        now=7000;
        return new Response(new ReadableStream({start(c){c.enqueue(restored)}}));
      }});
  }
});
test('V5.2 recovery reset experiment is disabled by default and rejects unsafe configurations',()=>{
  assert.throws(()=>createLiveFanout({experimentalResetAfterRecoveryGapMs:5000}),/fanout_experimental_recovery_reset_invalid/);
  assert.throws(()=>createLiveFanout({reconnectOnUpstreamEnd:true,experimentalResetAfterRecoveryGapMs:99}),/fanout_experimental_recovery_reset_invalid/);
  assert.throws(()=>createLiveFanout({reconnectOnUpstreamEnd:true,experimentalResetAfterRecoveryGapMs:5000,experimentalRemuxFactory:()=>{}}),/fanout_experimental_recovery_reset_invalid/);
  const broker=createLiveFanout();
  try{assert.equal(broker.stats().experimentalRecoveryResetEnabled,false);}finally{broker.close();}
});

test('V5.2 fault ring survives ordinary connection churn and remains bounded',{timeout:20000},async()=>{
 let now=1000,calls=0;
 await service(async(base,broker)=>{
   for(let i=0;i<70;i++){
     const response=await fetch(base+'/live',{signal:AbortSignal.timeout(3000)});
     assert.equal(response.status,502);
     await response.text();
     // Allow the async pump finally to release the row before the next GET.
     for(let j=0;j<100&&broker.stats().activeFeeds;j++)
       await new Promise(r=>setTimeout(r,5));
     assert.equal(broker.stats().activeFeeds,0);
     now+=1000;
   }
   let stats=broker.stats();
   assert.equal(stats.recentIncidents.length,64);
   assert.equal(stats.recentIncidents[0].channel,70);
   assert.equal(stats.recentIncidents.at(-1).channel,7);
   for(let i=0;i<35;i++){
     const response=await fetch(base+'/live',{signal:AbortSignal.timeout(3000)});
     assert.equal(response.status,200);
     await response.arrayBuffer();
     for(let j=0;j<100&&broker.stats().activeFeeds;j++)
       await new Promise(r=>setTimeout(r,5));
     assert.equal(broker.stats().activeFeeds,0);
     now+=1000;
   }
   stats=broker.stats();
   assert.equal(stats.events.length,32);
   assert.equal(stats.recentIncidents.length,64);
   assert.equal(stats.recentIncidents[0].channel,105);
   assert.equal(stats.recentIncidents[0].upstreamEnd.reason,'fanout_upstream_ended');
   assert.ok(stats.recentIncidents.some(x=>x.channel===70&&x.reason==='provider_denied'));
   assert.doesNotMatch(JSON.stringify(stats.recentIncidents),/licensed\\.example|channel\\.ts/);
 },{clock:()=>now,providerCooldownMs:20,maxProviderCooldownMs:20,
    acquireIngressHold:async()=>({ok:true,close:async()=>true}),
    fetchImpl:async()=>++calls<=70?new Response('denied',{status:403}):new Response(packet)});
});

test('V5.2 group pacing is bounded and never delays a healthy peer',{timeout:6000},async()=>{
  for(const scenario of ['both-drain','healthy-peer','both-stuck','disabled']){
    let writer;
    const broker=createLiveFanout({
      minViewersToStart:2,maxViewerQueueBytes:512*1024,groupProgressPacing:scenario!=='disabled',
      lookup:async()=>[{address:'8.8.8.8',family:4}],
      acquireIngressHold:async()=>({ok:true,close:async()=>true}),
      fetchImpl:async()=>new Response(new ReadableStream({start(c){writer=c}}))
    });
    class Viewer extends EventEmitter{
      headersSent=false;destroyed=false;writableEnded=false;writes=0;
      constructor(blocked){super();this.blocked=blocked;}
      writeHead(){this.headersSent=true;}
      get writableLength(){return this.blocked?512*1024:0;}
      write(){this.writes++;return !this.blocked;}
      destroy(){this.destroyed=true;this.emit('close');}
      end(){this.writableEnded=true;this.emit('close');}
    }
    const a=new Viewer(true),b=new Viewer(scenario!=='healthy-peer');
    let timer;
    try{
      await broker.handle({method:'GET'},a,SOURCE);
      await broker.handle({method:'GET'},b,SOURCE);
      for(let i=0;i<200&&!writer;i++)await new Promise(r=>setTimeout(r,5));
      assert.ok(writer);
      if(scenario==='both-drain')timer=setTimeout(()=>{a.blocked=false;b.blocked=false;},60);
      writer.enqueue(packet);
      for(let i=0;i<200&&!(a.writes||a.destroyed);i++)await new Promise(r=>setTimeout(r,5));
      const stats=broker.stats();
      if(scenario==='both-drain'){
        assert.equal(a.writes,1);assert.equal(b.writes,1);
        assert.equal(stats.slowViewerDisconnects,0);
        assert.equal(stats.viewerGroupPaceWaits,1);
      }else if(scenario==='healthy-peer'){
        assert.equal(a.destroyed,true);assert.equal(b.writes,1);
        assert.equal(stats.viewerGroupPaceWaits,0);
        assert.equal(stats.slowViewerDisconnects,1);
      }else{
        assert.equal(a.destroyed,true);assert.equal(b.destroyed,true);
        assert.equal(stats.slowViewerDisconnects,2);
        assert.equal(stats.viewerGroupPaceWaits,scenario==='disabled'?0:1);
      }
      assert.ok(stats.viewerGroupPaceWaitMs<450);
      assert.equal(stats.maxViewerQueueBytes,512*1024);
    }finally{clearTimeout(timer);broker.close();}
  }
});

test('smart bootstrap skips optional cache when live queue headroom is insufficient',{timeout:5000},async()=>{
 let writer;
 const broker=createLiveFanout({
  smartBootstrap:true,maxViewerQueueBytes:512*1024,
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  acquireIngressHold:async()=>({ok:true,close:async()=>true}),
  fetchImpl:async()=>new Response(new ReadableStream({start(c){writer=c}}))
 });
 class Viewer extends EventEmitter{
  headersSent=false;destroyed=false;writableEnded=false;writes=[];
  constructor(queued){super();this.writableLength=queued}
  writeHead(){this.headersSent=true}
  write(bytes){this.writes.push(Buffer.from(bytes));return true}
  destroy(){this.destroyed=true;this.emit('close')}
  end(){this.writableEnded=true;this.emit('close')}
 }
 const old=new Viewer(0),fresh=new Viewer(512*1024-128*1024);
 const valid=Buffer.alloc(188*4,0x11);
 for(let i=0;i<valid.length;i+=188){valid[i]=0x47;valid[i+3]=0x10;}
 const next=Buffer.from(valid);next[10]=0x33;
 const wait=async predicate=>{
  for(let i=0;i<200&&!predicate();i++)await new Promise(r=>setTimeout(r,5));
  assert.ok(predicate());
 };
 try{
  await broker.handle({method:'GET'},old,SOURCE);await wait(()=>writer);
  writer.enqueue(valid);await wait(()=>old.writes.length===1);
  await broker.handle({method:'GET'},fresh,SOURCE);
  assert.equal(fresh.destroyed,false);assert.equal(fresh.writes.length,0);
  assert.equal(broker.stats().bootstrapQueueBudgetSkips,1);
  fresh.writableLength=0;
  writer.enqueue(next);await wait(()=>fresh.writes.length===1);
  assert.deepEqual(fresh.writes[0],next);
  assert.deepEqual(old.writes,[valid,next]);
  assert.equal(broker.stats().slowViewerDisconnects,0);
  assert.equal(broker.stats().viewers,2);
 }finally{broker.close();}
});

test('viewer write error does not reconnect source or interrupt healthy viewer',{timeout:5000},async()=>{
 let writer,calls=0;
 const broker=createLiveFanout({
  minViewersToStart:2,reconnectOnUpstreamEnd:true,
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  acquireIngressHold:async()=>({ok:true,close:async()=>true}),
  fetchImpl:async()=>{calls++;return new Response(new ReadableStream({start(c){writer=c}}));}
 });
 class Viewer extends EventEmitter{
  headersSent=false;destroyed=false;writableEnded=false;writableLength=0;writes=[];
  constructor(failing){super();this.failing=failing}
  writeHead(){this.headersSent=true}
  write(bytes){if(this.failing)throw Error('private viewer error');this.writes.push(Buffer.from(bytes));return true}
  destroy(){this.destroyed=true;this.emit('close')}
  end(){this.writableEnded=true;this.emit('close')}
 }
 const bad=new Viewer(true),good=new Viewer(false);
 const until=async predicate=>{
  for(let i=0;i<200&&!predicate();i++)await new Promise(r=>setTimeout(r,5));
  assert.ok(predicate());
 };
 try{
  await broker.handle({method:'GET'},bad,SOURCE);
  await broker.handle({method:'GET'},good,SOURCE);
  await until(()=>writer);
  writer.enqueue(packet);await until(()=>good.writes.length===1);
  writer.enqueue(packet);await until(()=>good.writes.length===2);
  assert.equal(bad.destroyed,true);assert.equal(good.destroyed,false);
  assert.deepEqual(good.writes,[packet,packet]);
  const s=broker.stats();
  assert.equal(calls,1);assert.equal(s.activeFeeds,1);assert.equal(s.viewers,1);
  assert.equal(s.upstreamReconnects,0);assert.equal(s.viewerWriteFailures,1);
  assert.ok(s.recentIncidents.some(e=>e.kind==='viewer_write_failed'));
  assert.ok(!JSON.stringify(s).includes('private viewer error'));
 }finally{broker.close()}
});

test('adaptive pacing detects mixed short transient flaps without penalizing a recovered source',()=>{
 let streak=0;
 streak=relayFlapStreak(streak,'fanout_upstream_ended',12000,200);
 assert.equal(streak,1);assert.equal(relayFlapDelayMs(100,streak),100);
 streak=relayFlapStreak(streak,'other_transport',11000,200);
 streak=relayFlapStreak(streak,'fanout_read_idle_timeout',14000,200);
 assert.equal(streak,3);assert.equal(relayFlapDelayMs(100,streak),500);
 streak=relayFlapStreak(streak,'provider_unavailable',null,503);
 assert.equal(streak,4);
 assert.equal(relayFlapStreak(streak,'provider_denied',null,403),4);
 assert.equal(relayFlapStreak(streak,'provider_unavailable',null,404),4);
 for(let i=0;i<20;i++)streak=relayFlapStreak(streak,'other_transport',10000,200);
 assert.equal(streak,6);assert.equal(relayFlapDelayMs(100,streak),2000);
 assert.equal(relayFlapStreak(streak,'fanout_upstream_ended',60000,200),0);
 assert.equal(relayFlapStreak(0,'relay_private_origin',null,null),0);
});

test('async response error during upstream idle affects only the failed viewer',{timeout:5000},async()=>{
 let writer,calls=0;
 const broker=createLiveFanout({
  minViewersToStart:2,reconnectOnUpstreamEnd:true,
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  acquireIngressHold:async()=>({ok:true,close:async()=>true}),
  fetchImpl:async()=>{calls++;return new Response(new ReadableStream({start(c){writer=c}}));}
 });
 class Viewer extends EventEmitter{
  headersSent=false;destroyed=false;writableEnded=false;writableLength=0;writes=[];
  writeHead(){this.headersSent=true}
  write(bytes){this.writes.push(Buffer.from(bytes));return true}
  destroy(){this.destroyed=true;this.emit('close')}
  end(){this.writableEnded=true;this.emit('close')}
 }
 const bad=new Viewer(),good=new Viewer();
 const until=async predicate=>{
  for(let i=0;i<200&&!predicate();i++)await new Promise(r=>setTimeout(r,5));
  assert.ok(predicate());
 };
 try{
  await broker.handle({method:'GET'},bad,SOURCE);
  await broker.handle({method:'GET'},good,SOURCE);
  await until(()=>writer);
  writer.enqueue(packet);await until(()=>good.writes.length===1);
  bad.emit('error',Error('private transport details'));
  bad.emit('error',Error('duplicate error'));
  assert.equal(bad.destroyed,true);
  assert.equal(broker.stats().viewers,1);
  writer.enqueue(packet);await until(()=>good.writes.length===2);
  assert.deepEqual(good.writes,[packet,packet]);
  const s=broker.stats();
  assert.equal(calls,1);assert.equal(s.upstreamReconnects,0);
  assert.equal(s.viewerTransportErrors,1);
  assert.ok(s.recentIncidents.some(e=>e.kind==='viewer_transport_error'));
  assert.ok(!JSON.stringify(s).includes('private transport details'));
 }finally{broker.close()}
});

test('viewer header or end failure is isolated from healthy shared response and drain',{timeout:5000},async()=>{
 for(const stage of ['headers','end']){
  let writer,calls=0;
  const broker=createLiveFanout({
   minViewersToStart:2,reconnectOnUpstreamEnd:true,
   lookup:async()=>[{address:'8.8.8.8',family:4}],
   acquireIngressHold:async()=>({ok:true,close:async()=>true}),
   fetchImpl:async()=>{calls++;return new Response(new ReadableStream({start(c){writer=c}}));}
  });
  class Viewer extends EventEmitter{
   headersSent=false;destroyed=false;writableEnded=false;writableLength=0;writes=[];
   constructor(failing){super();this.failing=failing}
   writeHead(){if(this.failing&&stage==='headers')throw Error('private header error');this.headersSent=true}
   write(bytes){this.writes.push(Buffer.from(bytes));return true}
   destroy(){this.destroyed=true;this.emit('close')}
   end(){if(this.failing&&stage==='end')throw Error('private end error');this.writableEnded=true;this.emit('close')}
  }
  const bad=new Viewer(true),good=new Viewer(false);
  const until=async predicate=>{for(let i=0;i<200&&!predicate();i++)await new Promise(r=>setTimeout(r,5));assert.ok(predicate())};
  try{
   await broker.handle({method:'GET'},bad,SOURCE);
   await broker.handle({method:'GET'},good,SOURCE);
   await until(()=>writer);
   writer.enqueue(packet);await until(()=>good.writes.length===1);
   writer.enqueue(packet);await until(()=>good.writes.length===2);
   assert.deepEqual(good.writes,[packet,packet]);
   assert.equal(calls,1);assert.equal(broker.stats().upstreamReconnects,0);
   broker.drain();
   assert.equal(bad.destroyed,true);assert.equal(good.writableEnded,true);
   const stats=broker.stats();
   assert.equal(stats.activeFeeds,0);assert.equal(stats.viewers,0);
   assert.equal(stats.viewerWriteFailures,1);
   assert.ok(!JSON.stringify(stats).includes('private'));
  }finally{broker.close()}
 }
});

test('abandoned source-release waiters detach without releasing the provider fence',async()=>{
 const {createPendingReleaseWaiter}=await import('../src/live-fanout.mjs');
 const wait=createPendingReleaseWaiter();
 let release,subscriptions=0;
 const pending=new Promise(r=>release=r);
 const nativeThen=pending.then.bind(pending);
 pending.then=(...args)=>{subscriptions++;return nativeThen(...args)};
 const viewers=Array.from({length:100},()=>new EventEmitter());
 const waits=viewers.map(v=>wait(pending,v,()=>false,500));
 for(const v of viewers)v.emit('close');
 assert.ok((await Promise.all(waits)).every(x=>x===false));
 assert.ok(viewers.every(v=>v.listenerCount('close')===0));
 const timedOut=new EventEmitter();
 assert.equal(await wait(pending,timedOut,()=>false,10),false);
 assert.equal(timedOut.listenerCount('close'),0);
 assert.equal(subscriptions,1);
 const fresh=new EventEmitter();
 let completed=false;
 const remaining=wait(pending,fresh,()=>false,500).then(ok=>{completed=true;return ok});
 await Promise.resolve();
 assert.equal(completed,false);
 release();
 assert.equal(await remaining,true);
 assert.equal(fresh.listenerCount('close'),0);
 assert.equal(subscriptions,1);
});

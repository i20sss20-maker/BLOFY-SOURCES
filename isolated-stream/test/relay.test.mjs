import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createStreamServer} from '../src/server.mjs';
import {assertPublicMediaUrl} from '../src/relay-guard.mjs';
import {createRelayBroker} from '../src/relay-broker.mjs';

const shared='isolated-relay-test-secret-abcdefghijklmnopqrstuvwxyz123456789';
const licensedSourceId='d2bb0397-1c56-4751-adc9-1a17758022f6';
const ts=Buffer.alloc(188*3,0x11);
for(let i=0;i<ts.length;i+=188)ts[i]=0x47;

async function host(fn,{token=shared,fetchImpl=async()=>new Response(ts,{headers:{'content-type':'video/mp2t','accept-ranges':'bytes'}}),clock,redirectSourceOrigin='',firstByteTimeoutMs=12000,sharedLiveEnabled=false}={}){
  const server=createStreamServer({relaySharedToken:token,
    relayRedirectSourceOrigin:redirectSourceOrigin,
    relayFirstByteTimeoutMs:firstByteTimeoutMs,
    sharedLiveEnabled,
    relayFetchImpl:fetchImpl,
    relayLookup:async()=>[{address:'93.184.216.34',family:4}],
    fetchImpl:async()=>{throw new Error('mock only')},
    port:3000,runBootCanary:false});
  server.app.listen(0,'127.0.0.1');await once(server.app,'listening');
  const origin='http://127.0.0.1:'+server.app.address().port;
  try{await fn(origin,server)}finally{
    server.app.closeAllConnections();
    await new Promise(resolve=>server.app.close(resolve));
  }
}
async function issue(base,body={kind:'live',sourceUrl:'https://allowed.example/live/u/p/3.ts'},token=shared){
  return fetch(base+'/internal/relay-grants',{method:'POST',
    headers:{authorization:'Bearer '+token,'content-type':'application/json'},
    body:JSON.stringify(body)});
}
test('relay grant path is opaque, short-lived and does not expose provider credentials',async()=>{
  const calls=[];
  await host(async origin=>{
    const granted=await issue(origin);
    assert.equal(granted.status,201);
    const j=await granted.json();
    assert.equal(j.ok,true);
    assert.match(j.path,/^\/relay\/[0-9a-f]{48}$/);
    assert.doesNotMatch(JSON.stringify(j),/allowed\.example|\/u\/p\/|BLOFY_STREAM/);
    const result=await fetch(origin+j.path,{headers:{Range:'bytes=30-'}});
    assert.equal(result.status,200);
    assert.equal(result.headers.get('content-type'),'video/mp2t');
    assert.deepEqual(Buffer.from(await result.arrayBuffer()),ts);
    assert.equal(result.headers.get('cache-control'),'no-store');
    assert.equal(calls.length,1);
    assert.equal(calls[0].headers.range,'bytes=30-');
    assert.equal(calls[0].headers.cookie,undefined);
  },{fetchImpl:async(url,opts)=>{
    calls.push({path:url.pathname,headers:opts.headers});
    return new Response(ts,{headers:{'content-type':'video/mp2t'}});
  }});
});
test('issue endpoint requires service-to-service secret; no token means disabled',async()=>{
  await host(async origin=>{
    const attempt=await issue(origin,undefined,'incorrect');
    assert.equal(attempt.status,401);
    assert.equal((await attempt.json()).code,'relay_issuer_unauthorized');
  });
  await host(async origin=>{
    const attempt=await issue(origin);
    assert.equal(attempt.status,503);
    const health=await fetch(origin+'/health').then(r=>r.json());
    assert.equal(health.relayCapabilityReady,false);
  },{token:''});
});
test('provider URLs and player-controlled arbitrary URL are never accepted',async()=>{
  let calls=0;
  await host(async origin=>{
    for(const url of ['http://127.0.0.1:3000/x.ts','http://169.254.169.254/metadata',
      'http://10.0.0.1/play','http://blofy-stream-media.railway.internal:8888/smoke/seg.ts',
      'file:///etc/passwd','https://localhost:443/private',
      'http://allowed.example/player\nuser=abc']){
      const res=await issue(origin,{kind:'live',sourceUrl:url});
      assert.equal(res.status,400,url);
    }
    const unknown=await fetch(origin+'/relay/'+('a'.repeat(48))+'?url=http://localhost/');
    assert.equal(unknown.status,410);
    assert.equal(calls,0);
  },{fetchImpl:async()=>{calls++;return new Response(ts)}});
});
test('provider HTML/HLS denials cannot be passed as video',async()=>{
  await host(async origin=>{
    const a=await issue(origin);
    const g=await a.json();
    const r=await fetch(origin+g.path);
    assert.equal(r.status,502);
    assert.equal((await r.json()).code,'relay_not_playable_media');
  },{fetchImpl:async()=>new Response('#EXTM3U\n#EXTINF:-1\nhttps://outside.example/x.ts')});
});
test('reader does not follow cross-origin 302 and cannot leak a source credential',async()=>{
  let calls=0;
  await host(async origin=>{
    const granted=await issue(origin);
    const j=await granted.json();
    const resp=await fetch(origin+j.path);
    assert.equal(resp.status,502);
    assert.equal(calls,1);
    const body=await resp.text();
    assert.doesNotMatch(body,/u\/p|allowed\.example|private\.example/);
  },{fetchImpl:async()=>{
    calls++;return new Response(null,{status:302,headers:{location:'http://private.example/secure'}});
  }});
});
test('HEAD responds without copying upstream body; canary never changes old subscriber routes',async()=>{
  let lastMethod='';
  await host(async origin=>{
    const granted=await issue(origin,{kind:'movie',sourceUrl:'https://allowed.example/movie/u/p/7.mp4'});
    const j=await granted.json();
    const resp=await fetch(origin+j.path,{method:'HEAD'});
    assert.equal(resp.status,206);
    assert.equal(lastMethod,'HEAD');
    assert.equal(resp.headers.get('content-range'),'bytes 0-99/100');
    assert.equal(resp.headers.get('cache-control'),'no-store');
    const nonexistent=await fetch(origin+'/player_api.php');
    assert.equal(nonexistent.status,404);
  },{fetchImpl:async(_url,opts)=>{
    lastMethod=opts.method;
    return new Response(null,{status:206,headers:{'content-range':'bytes 0-99/100'}});
  }});
});
test('isolated relay rejects private DNS answers even for valid public hostnames',async()=>{
  await assert.rejects(assertPublicMediaUrl('https://provider.example/video.ts',
    {lookup:async()=>[{address:'192.168.1.2',family:4}]}),/relay_private_origin/);
  await assert.rejects(assertPublicMediaUrl('https://provider.example/video.ts',
    {lookup:async()=>[{address:'8.8.8.8',family:4},{address:'10.0.0.1',family:4}]}),
    /relay_private_origin/);
});

test('cross-project bridge health checks bearer without source data',async()=>{
  await host(async origin=>{
    const denied=await fetch(origin+'/internal/relay-health');
    assert.equal(denied.status,401);
    const ok=await fetch(origin+'/internal/relay-health',
      {headers:{authorization:'Bearer '+shared}});
    assert.equal(ok.status,200);
    const body=await ok.json();
    assert.equal(body.role,'media_plane');
    assert.equal(body.customerTrafficEnabled,false);
    assert.equal(body.relayReady,true);
    assert.doesNotMatch(JSON.stringify(body),/token|secret|sourceUrl/);
  });
});

test('provider-issued public CDN redirect is followed ONLY for an explicit approved source origin',async()=>{
  const visited=[];
  await host(async origin=>{
    const issued=await issue(origin,{kind:'live',
      sourceUrl:'http://annkel.com/live/account/password/42.ts'});
    assert.equal(issued.status,201);
    const {path}=await issued.json();
    const response=await fetch(origin+path);
    assert.equal(response.status,200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),ts);
    assert.equal(visited.length,2);
    assert.equal(visited[0].host,'annkel.com');
    assert.equal(visited[1].host,'cdn.example');
    assert.equal(visited[1].headers.authorization,undefined);
    assert.equal(visited[1].headers.cookie,undefined);
    assert.equal(visited[1].headers.referer,undefined);
  },{
    redirectSourceOrigin:'http://annkel.com',
    fetchImpl:async(url,opts)=>{
      visited.push({host:url.hostname,headers:opts.headers});
      if(visited.length===1)
        return new Response(null,{status:302,headers:{location:'https://cdn.example/authorized/42.ts'}});
      return new Response(ts,{status:200,headers:{'content-type':'video/mp2t'}});
    }
  });
});
test('unrelated providers cannot use approved cross-origin policy',async()=>{
  let calls=0;
  await host(async origin=>{
    const created=await issue(origin,{kind:'live',sourceUrl:'http://other.example/live/u/p/42.ts'});
    const {path}=await created.json();
    const res=await fetch(origin+path);
    assert.equal(res.status,502);
    assert.equal((await res.json()).code,'relay_redirect_denied');
    assert.equal(calls,1);
  },{
    redirectSourceOrigin:'http://annkel.com',
    fetchImpl:async()=>{
      calls++;
      return new Response(null,{status:302,headers:{location:'https://cdn.example/item.ts'}});
    }
  });
});
test('SSRF guard denies private redirect destination even for allowlisted source',async()=>{
  let calls=0;
  await host(async origin=>{
    const created=await issue(origin,{kind:'live',sourceUrl:'http://annkel.com/live/u/p/42.ts'});
    const {path}=await created.json();
    const res=await fetch(origin+path);
    assert.equal(res.status,502);
    assert.equal((await res.json()).code,'relay_private_origin');
    assert.equal(calls,1);
  },{
    redirectSourceOrigin:'http://annkel.com',
    fetchImpl:async()=>{
      calls++;return new Response(null,{status:302,
        headers:{location:'http://169.254.169.254/metadata'}});
    }
  });
});
test('bounded CDN policy prevents chains spanning two additional public origins',async()=>{
  let calls=0;
  await host(async origin=>{
    const created=await issue(origin,{kind:'live',sourceUrl:'http://annkel.com/live/u/p/42.ts'});
    const {path}=await created.json();
    const res=await fetch(origin+path);
    assert.equal(res.status,502);
    assert.equal((await res.json()).code,'relay_redirect_denied');
    assert.equal(calls,2);
  },{
    redirectSourceOrigin:'http://annkel.com',
    fetchImpl:async()=>{
      calls++;
      const host=calls===1?'cdn-a.example':'cdn-b.example';
      return new Response(null,{status:302,headers:{location:'https://'+host+'/media.ts'}});
    }
  });
});

test('HTTP 200 with stalled first media byte returns a bounded sanitized 502',async()=>{
  let aborted=false;
  await host(async origin=>{
    const created=await issue(origin);
    const {path}=await created.json();
    const res=await fetch(origin+path);
    assert.equal(res.status,502);
    const body=await res.json();
    assert.equal(body.code,'relay_first_byte_timeout');
    assert.equal(aborted,true);
    assert.equal(JSON.stringify(body).includes('allowed.example'),false);
    assert.equal(JSON.stringify(body).includes('/u/p/'),false);
  },{firstByteTimeoutMs:35,fetchImpl:async(_url,opts)=>{
    const stream=new ReadableStream({start(controller){
      opts.signal.addEventListener('abort',()=>{
        aborted=true;
        controller.error(new Error('upstream aborted'));
      },{once:true});
    }});
    return new Response(stream,{status:200,headers:{'content-type':'video/mp2t'}});
  }});
});

test('confirmed provider 404 is distinguished from generic 502 without leaking provider URL',async()=>{
  await host(async origin=>{
    const created=await issue(origin);
    const {path}=await created.json();
    const res=await fetch(origin+path);
    assert.equal(res.status,502);
    const body=await res.json();
    assert.equal(body.code,'relay_provider_not_found');
    assert.equal(body.upstreamStatus,404);
    assert.equal(JSON.stringify(body).includes('allowed.example'),false);
    assert.equal(JSON.stringify(body).includes('/u/p/'),false);
  },{fetchImpl:async()=>new Response('Not found',{status:404})});
});
test('other provider failures retain bounded generic classification',async()=>{
  await host(async origin=>{
    const created=await issue(origin);
    const {path}=await created.json();
    const res=await fetch(origin+path);
    assert.equal(res.status,502);
    const body=await res.json();
    assert.equal(body.code,'relay_provider_unavailable');
    assert.equal(body.upstreamStatus,503);
  },{fetchImpl:async()=>new Response('Unavailable',{status:503})});
});

test('first-byte movie Range 404 retries once as a plain GET and streams valid media',async()=>{
  const visited=[];
  await host(async origin=>{
    const issued=await issue(origin,{kind:'movie',sourceUrl:'https://allowed.example/movie/u/p/7.mp4'});
    const {path}=await issued.json();
    const response=await fetch(origin+path,{headers:{range:'bytes=0-1023','if-range':'etag'}});
    assert.equal(response.status,200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()),ts);
    assert.deepEqual(visited.map(x=>x.range),['bytes=0-1023',undefined]);
    assert.equal(visited[1].ifRange,undefined);
  },{fetchImpl:async(_url,opts)=>{
    visited.push({range:opts.headers.range,ifRange:opts.headers['if-range']});
    return visited.length===1?new Response('range unsupported',{status:404}):
      new Response(ts,{status:200,headers:{'content-type':'video/mp2t'}});
  }});
});
test('first-byte episode Range 416 gets one bounded plain GET',async()=>{
  let calls=0;
  await host(async origin=>{
    const issued=await issue(origin,{kind:'series',sourceUrl:'https://allowed.example/series/u/p/7.mp4'});
    const {path}=await issued.json();
    const response=await fetch(origin+path,{headers:{range:'bytes=0-2047'}});
    assert.equal(response.status,200);
    assert.equal(calls,2);
  },{fetchImpl:async(_url,opts)=>{
    calls++;
    if(calls===1)return new Response('bad range',{status:416});
    assert.equal(opts.headers.range,undefined);
    return new Response(ts,{status:200,headers:{'content-type':'video/mp2t'}});
  }});
});
test('confirmed 404 remains 404 when plain GET also fails; never retry indefinitely',async()=>{
  let calls=0;
  await host(async origin=>{
    const issued=await issue(origin,{kind:'movie',sourceUrl:'https://allowed.example/movie/u/p/7.mp4'});
    const {path}=await issued.json();
    const response=await fetch(origin+path,{headers:{range:'bytes=0-1023'}});
    assert.equal(response.status,502);
    assert.equal((await response.json()).code,'relay_provider_not_found');
    assert.equal(calls,2);
  },{fetchImpl:async()=>{calls++;return new Response('missing',{status:404})}});
});
test('seek, live and provider denials never use Range bypass',async()=>{
 for(const [kind,range,status] of [
  ['movie','bytes=500-1000',404],['live','bytes=0-1023',404],
  ['movie','bytes=0-1023',403],['movie','bytes=0-1023',456]
 ]){
  let calls=0;
  await host(async origin=>{
    const sourceUrl='https://allowed.example/'+(kind==='live'?'live':'movie')+'/u/p/7.ts';
    const issued=await issue(origin,{kind,sourceUrl});
    const {path}=await issued.json();
    const response=await fetch(origin+path,{headers:{range}});
    assert.equal(response.status,502);
    assert.equal(calls,1,kind+' '+range+' '+status);
  },{fetchImpl:async()=>{calls++;return new Response('denied',{status})}});
 }
});

test('ten independent authorized relay grants share a single TS source and tolerate viewer exits',async()=>{
  let upstreamCalls=0,controller,ticker;
  const upstream=new ReadableStream({
    start(c){
      controller=c;
      ticker=setInterval(()=>{try{c.enqueue(new Uint8Array(ts))}catch{}},20);
    },
    cancel(){clearInterval(ticker)}
  });
  try{
    await host(async origin=>{
      const grants=await Promise.all(Array.from({length:10},()=>issue(origin,{
        kind:'live',sourceUrl:'https://allowed.example/live/u/p/3.ts',sharedLive:true,licensedSourceId,providerMaxConcurrentFeeds:1
      })));
      assert.ok(grants.every(g=>g.status===201));
      const issued=await Promise.all(grants.map(g=>g.json()));
      assert.equal(new Set(issued.map(g=>g.path)).size,10,
        'each subscriber has a distinct limited capability');
      const responses=await Promise.all(issued.map(g=>fetch(origin+g.path)));
      assert.ok(responses.every(r=>r.status===200));
      const readers=responses.map(r=>r.body.getReader());
      const first=await Promise.all(readers.map(r=>r.read()));
      assert.ok(first.every(x=>!x.done&&x.value.length>=188));
      assert.equal(upstreamCalls,1,'one source session for ten separate grants');
      await readers[0].cancel();
      const remaining=await Promise.all(readers.slice(1).map(r=>r.read()));
      assert.ok(remaining.every(x=>!x.done&&x.value.length>=188),
        'disconnecting one viewer must not disconnect remaining viewers');
      assert.equal(upstreamCalls,1);
      await Promise.all(readers.slice(1).map(r=>r.cancel().catch(()=>{})));
    },{sharedLiveEnabled:true,fetchImpl:async()=>{
      upstreamCalls++;
      return new Response(upstream,{headers:{'content-type':'video/mp2t'}});
    }});
  }finally{
    clearInterval(ticker);
    try{await controller?.close()}catch{}
  }
});

test('bridge issuance throttles authenticated floods without revealing any secret',async()=>{
  const {createServer}=await import('node:http');
  const broker=createRelayBroker({
    sharedToken:shared,maxTickets:8,maxIssuesPerSecond:2,maxIssuesPerMinute:3,
    lookup:async()=>[{address:'93.184.216.34',family:4}]
  });
  const server=createServer((req,res)=>void broker.issue(req,res));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  try{
    for(let i=0;i<2;i++)assert.equal((await issue(origin)).status,201);
    const flood=await issue(origin);
    assert.equal(flood.status,429);
    assert.equal(flood.headers.get('retry-after'),'1');
    assert.equal((await flood.json()).code,'relay_issuer_rate_limited');
    const stats=broker.stats();
    assert.equal(stats.security.grantsIssued,2);
    assert.equal(stats.security.issuanceThrottled,1);
    assert.doesNotMatch(JSON.stringify(stats),/allowed.example|password|account/);
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
});
test('invalid bearer flood never spends the valid bridge issuance quota',async()=>{
  const {createServer}=await import('node:http');
  const broker=createRelayBroker({
    sharedToken:shared,maxIssuesPerSecond:1,maxIssuesPerMinute:2,
    lookup:async()=>[{address:'93.184.216.34',family:4}]
  });
  const server=createServer((req,res)=>void broker.issue(req,res));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  try{
    for(let i=0;i<15;i++)assert.equal((await issue(origin,undefined,'wrong')).status,401);
    assert.equal((await issue(origin)).status,201);
    assert.equal(broker.stats().security.issuerAuthDenied,15);
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
});
test('full ticket capacity rejects new grants without revoking existing viewer token',async()=>{
  const {createServer}=await import('node:http');
  const broker=createRelayBroker({
    sharedToken:shared,maxTickets:1,
    lookup:async()=>[{address:'93.184.216.34',family:4}],
    fetchImpl:async()=>new Response(ts,{headers:{'content-type':'video/mp2t'}})
  });
  const server=createServer((req,res)=>{
    if(req.url?.startsWith('/internal/relay-grants'))void broker.issue(req,res);
    else void broker.relay(req,res);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  try{
    const first=await issue(origin);
    assert.equal(first.status,201);
    const token=await first.json();
    const second=await issue(origin);
    assert.equal(second.status,429);
    assert.equal((await second.json()).code,'relay_grant_capacity_reached');
    const media=await fetch(origin+token.path);
    assert.equal(media.status,200);
    assert.deepEqual(Buffer.from(await media.arrayBuffer()),ts);
    assert.equal(broker.stats().security.capacityRejected,1);
  }finally{server.closeAllConnections();await new Promise(r=>server.close(r))}
});


test('signed licensed shared ticket follows one validated public source-issued CDN redirect',async()=>{
 let upstreamCalls=0;
 await host(async origin=>{
  const response=await issue(origin,{kind:'live',
   sourceUrl:'https://allowed.example/live/u/p/3.ts',
   sharedLive:true,licensedSourceId,providerMaxConcurrentFeeds:1,licensedCdnRedirect:true});
  assert.equal(response.status,201);
  const ticket=await response.json();
  assert.equal(ticket.sharedLiveGranted,true);
  const media=await fetch(origin+ticket.path);
  assert.equal(media.status,200);
  const reader=media.body.getReader();
  const part=await reader.read();
  assert.deepEqual(Buffer.from(part.value),ts);
  assert.equal(upstreamCalls,2);
  const health=await fetch(origin+'/internal/relay-health',{
   headers:{authorization:'Bearer '+shared}});
  assert.equal(health.status,200);
  const h=await health.json();
  assert.equal(h.fanout.upstreamReconnects,0);
  assert.ok(h.fanout.sourceBytesReceived>=ts.length);
  assert.ok(h.fanout.viewerBytesQueued>=ts.length);
  await reader.cancel();
 },{sharedLiveEnabled:true,fetchImpl:async(url,opts)=>{
  upstreamCalls++;
  if(upstreamCalls===1)return new Response(null,{status:302,
   headers:{location:'https://source-cdn.example/broadcast.ts'}});
  assert.equal(url.hostname,'source-cdn.example');
  assert.equal(opts.headers.authorization,undefined);
  assert.equal(opts.headers.cookie,undefined);
  // Keep the licensed live feed open until its subscriber cancels.
  // A finite buffer ends with EOF and correctly causes sequential reconnects.
  return new Response(new ReadableStream({
   start(controller){controller.enqueue(new Uint8Array(ts));}
  }),{headers:{'content-type':'video/mp2t'}});
 }});
});
test('shared tickets without licensed CDN scope still deny external redirect',async()=>{
 let calls=0;
 await host(async origin=>{
  const response=await issue(origin,{kind:'live',
   sourceUrl:'https://allowed.example/live/u/p/3.ts',sharedLive:true,licensedSourceId,providerMaxConcurrentFeeds:1});
  const ticket=await response.json();
  assert.equal(ticket.sharedLiveGranted,true);
  const media=await fetch(origin+ticket.path);
  assert.equal(media.status,502);
  assert.equal(calls,1);
 },{sharedLiveEnabled:true,fetchImpl:async()=>{
  calls++;return new Response(null,{status:302,
   headers:{location:'https://unapproved-cdn.example/live.ts'}});
 }});
});


test('confirmed provider 509 is carried as a fixed no-secret diagnostic; relay does not retry or widen source sessions',async()=>{
  let upstreamCalls=0;
  await host(async origin=>{
    const granted=await issue(origin,{
      kind:'live',sourceUrl:'https://allowed.example/live/user/private-pass/3.ts'
    });
    assert.equal(granted.status,201);
    const {path}=await granted.json();
    const response=await fetch(origin+path);
    assert.equal(response.status,502);
    const result=await response.json();
    assert.deepEqual({ok:result.ok,code:result.code,upstreamStatus:result.upstreamStatus},
      {ok:false,code:'relay_provider_http_509',upstreamStatus:509});
    assert.equal(upstreamCalls,1);
    assert.doesNotMatch(JSON.stringify(result),/private-pass|allowed.example|secret|upstream capacity message/);
  },{fetchImpl:async()=>{
    upstreamCalls++;
    return new Response('upstream capacity message password=SECRET',{status:509});
  }});
});
test('provider 503 remains transient/unavailable, not mislabeled as 509',async()=>{
  await host(async origin=>{
    const grant=await issue(origin);
    const {path}=await grant.json();
    const response=await fetch(origin+path);
    assert.equal(response.status,502);
    const body=await response.json();
    assert.equal(body.code,'relay_provider_unavailable');
    assert.equal(body.upstreamStatus,503);
  },{fetchImpl:async()=>new Response('secret body',{status:503})});
});


test('direct movie relay in-flight is counted and released when its HTTP request completes',{timeout:8500},async()=>{
 let notifySourceStarted,releaseProvider;
 const started=new Promise(resolve=>notifySourceStarted=resolve);
 const gate=new Promise(resolve=>releaseProvider=resolve);
 let requests=0;
 const fetchImpl=async()=>{
  requests++;
  notifySourceStarted();
  await gate;
  return new Response(ts,{status:200,headers:{'content-type':'video/mp2t'}})
 };
 try{
  await host(async(base,service)=>{
   const grant=await issue(base,{kind:'movie',sourceUrl:'https://allowed.example/movie/a/b/1.mp4'});
   assert.equal(grant.status,201);
   const {path}=await grant.json();
   const viewerPromise=fetch(base+path);
   await Promise.race([started,new Promise((_,reject)=>setTimeout(()=>reject(Error('source_did_not_start')),2500))]);
   assert.equal(service.relayStats().activeDirectMediaClients,1,
    'an in-flight direct media request must block isolated source watchdog');
   const before=await fetch(base+'/internal/relay-health',{
    headers:{authorization:'Bearer '+shared}});
   assert.equal(before.status,200);
   assert.equal((await before.json()).activeDirectMediaClients,1);
   releaseProvider();
   const viewer=await viewerPromise;
   assert.equal(viewer.status,200);
   const result=Buffer.from(await viewer.arrayBuffer());
   assert.deepEqual(result,ts);
   let cleared=false;
   for(let i=0;i<40;i++){
    if(service.relayStats().activeDirectMediaClients===0){cleared=true;break}
    await new Promise(resolve=>setTimeout(resolve,25))
   }
   assert.equal(cleared,true,'a completed media response releases the direct reader count');
   assert.equal(requests,1);
  },{fetchImpl});
 }finally{releaseProvider?.()}
});

for(const stage of ['dns','provider-response','first-media']){
 test('direct media cannot start after drain during '+stage,{timeout:5000},async()=>{
  const {createServer}=await import('node:http');
  let release,entered;
  const gate=new Promise(r=>release=r);
  const waiting=new Promise(r=>entered=r);
  let lookups=0,calls=0,cancels=0;
  const broker=createRelayBroker({sharedToken:shared,runtimeLeaseEnv:{},
   allowIngress:async()=>true,acquireIngressHold:async()=>({ok:true,close:async()=>true}),
   lookup:async()=>{
    if(++lookups===2&&stage==='dns'){entered();await gate;}
    return [{address:'93.184.216.34',family:4}];
   },
   fetchImpl:async()=>{
    calls++;
    if(stage==='provider-response'){entered();await gate;}
    return new Response(new ReadableStream({
     async pull(c){if(stage==='first-media'){entered();await gate;}c.enqueue(ts);},
     cancel(){cancels++;}
    }),{headers:{'content-type':'video/mp2t'}});
   }
  });
  const server=createServer((req,res)=>{
   if(req.url?.startsWith('/internal/relay-grants'))void broker.issue(req,res);
   else void broker.relay(req,res);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  try{
   const grant=await issue(origin,{kind:'movie',sourceUrl:'https://allowed.example/movie/u/p/3.ts'});
   assert.equal(grant.status,201);
   const token=await grant.json();
   const request=fetch(origin+token.path,{signal:AbortSignal.timeout(3500)});
   await waiting;
   const draining=broker.drain();release();
   const response=await request;
   assert.equal(response.status,503);
   assert.equal((await response.json()).code,'relay_draining');
   await draining;
   assert.equal(calls,stage==='dns'?0:1);
   assert.equal(cancels,stage==='dns'?0:1);
   assert.equal(broker.stats().pendingIngressHolds,0);
   assert.equal(broker.stats().activeDirectMediaClients,0);
  }finally{release();void broker.drain();server.closeAllConnections();await new Promise(r=>server.close(r));}
 });
}

test('direct HEAD remains counted during admission, fetch and hold cleanup',{timeout:5000},async()=>{
 const {createServer}=await import('node:http');
 function gate(){let release,entered;const waiting=new Promise(r=>entered=r);const done=new Promise(r=>release=r);return {waiting,release,hold:async()=>{entered();await done;}};}
 const admission=gate(),provider=gate(),cleanup=gate();
 const broker=createRelayBroker({sharedToken:shared,runtimeLeaseEnv:{},
  allowIngress:async()=>true,acquireIngressHold:async()=>{await admission.hold();return {ok:true,close:async()=>{await cleanup.hold();return true;}};},
  lookup:async()=>[{address:'93.184.216.34',family:4}],
  fetchImpl:async()=>{await provider.hold();return new Response(null,{headers:{'content-type':'video/mp2t'}});}
 });
 const server=createServer((req,res)=>{
  if(req.url?.startsWith('/internal/relay-grants'))void broker.issue(req,res);
  else void broker.relay(req,res);
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const origin='http://127.0.0.1:'+server.address().port;
 try{
  const grant=await issue(origin);assert.equal(grant.status,201);
  const token=await grant.json();
  const request=fetch(origin+token.path,{method:'HEAD',signal:AbortSignal.timeout(4000)});
  for(const phase of [admission,provider,cleanup]){
   await phase.waiting;
   const s=broker.stats();
   assert.equal(s.activeDirectRequests,1);
   assert.equal(s.activeDirectMediaClients,0);
   phase.release();
  }
  assert.equal((await request).status,200);
  await broker.drain();
  for(let i=0;i<100&&broker.stats().activeDirectRequests;i++)await new Promise(r=>setTimeout(r,5));
  assert.equal(broker.stats().activeDirectRequests,0);
  assert.equal(broker.stats().draining,true);
 }finally{admission.release();provider.release();cleanup.release();void broker.drain();server.closeAllConnections();await new Promise(r=>server.close(r));}
});

test('direct reader is unlocked after invalid first chunk or first read error',async()=>{
 for(const stage of ['invalid-media','read-error']){
  let upstream;
  await host(async origin=>{
   const grant=await issue(origin,{kind:'live',sourceUrl:'https://allowed.example/live/u/p/3.ts'});
   assert.equal(grant.status,201);
   const token=await grant.json();
   const response=await fetch(origin+token.path);
   assert.equal(response.status,502);
   await response.text();
   for(let i=0;i<100&&upstream.body.locked;i++)await new Promise(r=>setTimeout(r,5));
   assert.equal(upstream.body.locked,false);
  },{fetchImpl:async()=>{
   upstream=new Response(new ReadableStream({
    start(controller){
     if(stage==='read-error')controller.error(Error('fixture read failure'));
     else {controller.enqueue(Buffer.from('<html>fixture error</html>'));controller.close();}
    }
   }),{headers:{'content-type':'video/mp2t'}});
   return upstream;
  }});
 }
});

test('empty first chunks do not reject a subsequent playable direct stream',async()=>{
 const bytes=Buffer.alloc(188*3,0x11);
 for(let i=0;i<bytes.length;i+=188)bytes[i]=0x47;
 await host(async origin=>{
  const grant=await issue(origin,{kind:'live',sourceUrl:'https://allowed.example/live/u/p/3.ts'});
  assert.equal(grant.status,201);
  const token=await grant.json();
  const response=await fetch(origin+token.path);
  assert.equal(response.status,200);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()),bytes);
 },{fetchImpl:async()=>new Response(new ReadableStream({
  start(controller){controller.enqueue(new Uint8Array(0));controller.enqueue(new Uint8Array(0));controller.enqueue(bytes);controller.close();}
 }),{headers:{'content-type':'video/mp2t'}})});
});

test('relay health excludes expired capabilities without new grant issuance',async()=>{
 const {createServer}=await import('node:http');
 let now=100000;
 const broker=createRelayBroker({sharedToken:shared,clock:()=>now,runtimeLeaseEnv:{},
  allowIngress:async()=>true,lookup:async()=>[{address:'93.184.216.34',family:4}]});
 const server=createServer((req,res)=>void broker.issue(req,res));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const origin='http://127.0.0.1:'+server.address().port;
 try{
  assert.equal((await issue(origin)).status,201);
  assert.equal(broker.stats().activeTickets,1);
  now+=44999;
  assert.equal(broker.stats().activeTickets,1);
  now++;
  assert.equal(broker.stats().activeTickets,0);
  assert.equal(broker.stats().security.grantsIssued,1);
 }finally{await broker.drain();server.closeAllConnections();await new Promise(r=>server.close(r));}
});

test('drain completion waits for an admission in flight to release its hold',async()=>{
 const {createServer}=await import('node:http');
 let enterAdmission,releaseAdmission,enterCleanup,releaseCleanup;
 const admissionEntered=new Promise(r=>enterAdmission=r);
 const admissionGate=new Promise(r=>releaseAdmission=r);
 const cleanupEntered=new Promise(r=>enterCleanup=r);
 const cleanupGate=new Promise(r=>releaseCleanup=r);
 let fetchCalls=0;
 const broker=createRelayBroker({sharedToken:shared,runtimeLeaseEnv:{},
  allowIngress:async()=>true,
  lookup:async()=>[{address:'93.184.216.34',family:4}],
  acquireIngressHold:async()=>{
   enterAdmission();await admissionGate;
   return {ok:true,close:async()=>{enterCleanup();await cleanupGate;return true;}};
  },
  fetchImpl:async()=>{fetchCalls++;return new Response(ts);}
 });
 const server=createServer((req,res)=>{
  if(req.url?.startsWith('/internal/relay-grants'))void broker.issue(req,res);
  else void broker.relay(req,res);
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const origin='http://127.0.0.1:'+server.address().port;
 try{
  const grant=await issue(origin);assert.equal(grant.status,201);
  const token=await grant.json();
  const request=fetch(origin+token.path,{signal:AbortSignal.timeout(4000)});
  await admissionEntered;
  let drained=false;
  const drain=broker.drain().then(result=>{drained=true;return result;});
  releaseAdmission();
  await cleanupEntered;
  assert.equal(drained,false);
  assert.equal(broker.stats().pendingIngressHolds,1);
  releaseCleanup();
  assert.equal((await request).status,503);
  assert.equal((await drain).unconfirmedIngressReleases,0);
  assert.equal(broker.stats().activeDirectRequests,0);
  assert.equal(broker.stats().pendingIngressHolds,0);
  assert.equal(fetchCalls,0);
 }finally{
  releaseAdmission();releaseCleanup();await broker.drain();
  server.closeAllConnections();await new Promise(r=>server.close(r));
 }
});

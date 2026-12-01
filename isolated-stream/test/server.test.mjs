import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createStreamServer} from '../src/server.mjs';

const baseOpts={engineUrl:'http://blofy-stream-media.railway.internal:8888',runBootCanary:false};
async function withApp(handler,options={}){
  const {app}=createStreamServer({...baseOpts,port:3000,...options});
  app.listen(0,'127.0.0.1');
  await once(app,'listening');
  const origin='http://127.0.0.1:'+app.address().port;
  try{await handler(origin)}finally{app.closeAllConnections();await new Promise(resolve=>app.close(resolve));}
}
test('standalone /health claims only isolated API, never real playback or subscriber migration',async()=>{
  await withApp(async url=>{
    const r=await fetch(url+'/health');
    assert.equal(r.status,200);
    const j=await r.json();
    assert.equal(j.service,'BLOFY-STREAM');
    assert.equal(j.customerTrafficEnabled,false);
    assert.equal(j.xtreamAccountMigrationComplete,false);
    assert.equal(j.realSourceVerified,false);
    assert.equal(r.headers.get('cache-control'),'no-store');
  });
});
test('no public proxy, client login, M3U or account admin can accidentally run',async()=>{
  await withApp(async url=>{
    for(const p of ['/player_api.php','/get.php','/live/demo/x/7.ts',
      '/admin','/stream','/internal/smoke']){
      const r=await fetch(url+p);
      assert.equal(r.status,404,p);
    }
    const r=await fetch(url+'/internal/smoke',{method:'POST'});
    assert.equal(r.status,401);
  });
});
test('unconfigured media health never claims success',async()=>{
  await withApp(async url=>{
    const r=await fetch(url+'/health/media');
    assert.equal(r.status,503);
    const j=await r.json();
    assert.equal(j.ok,false);
  });
});
test('reject cross-project/other origins by construction',()=>{
  assert.throws(()=>createStreamServer({...baseOpts,engineUrl:'http://blofy-restream-engine.railway.internal:8888'}),
    /blofy_stream_media_origin_not_private_peer/);
  assert.throws(()=>createStreamServer({...baseOpts,engineUrl:'https://outside.example'}),
    /blofy_restream_engine_invalid_private_url/);
});

test('public transport fixture is tiny, static, nonsensitive and not mistaken for decoded A/V',async()=>{
  await withApp(async url=>{
    const response=await fetch(url+'/synthetic/transport.ts');
    assert.equal(response.status,200);
    assert.equal(response.headers.get('content-type'),'video/mp2t');
    assert.equal(response.headers.get('cache-control'),'no-store');
    const bytes=Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length,564);
    for(const offset of [0,188,376])assert.equal(bytes[offset],0x47);
  });
});

test('relay health provides bounded transport latency only to authenticated internal callers',async()=>{
 const token='synthetic-test-relay-token-0123456789abcdef';
 await withApp(async url=>{
  const blocked=await fetch(url+'/internal/relay-health');
  assert.equal(blocked.status,401);
  const unauthorized=await fetch(url+'/internal/relay-health',{headers:{authorization:'Bearer incorrect'}});
  assert.equal(unauthorized.status,401);
  const response=await fetch(url+'/internal/relay-health',{headers:{authorization:'Bearer '+token}});
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  const body=await response.json();
  assert.equal(body.customerTrafficEnabled,false);
  assert.equal(body.fanout.pendingSourceHandoffs,0);
  assert.equal(body.fanout.bufferedBootstrapBytes,0);
  assert.equal(body.pendingIngressHolds,0);
  assert.equal(body.unconfirmedIngressReleases,0);
  assert.equal(body.activeTickets,0);
  assert.equal(typeof body.runtimeLease.enabled,'boolean');
  assert.equal(body.fanout.viewerWriteFailures,0);
  assert.equal(body.fanout.viewerTransportErrors,0);
  assert.equal(body.fanout.bootstrapQueueBudgetSkips,0);
  assert.equal(body.fanout.viewerGroupPaceWaits,0);
  assert.ok(body.fanout.maxViewerQueueBytes>=512*1024);
  assert.deepEqual(body.fanout.channels,[]);
  assert.deepEqual(body.fanout.events,[]);
  assert.deepEqual(body.fanout.recentIncidents,[]);
  assert.deepEqual(body.fanout.failureReasons,{});

  const timings=body.fanout.mediaLatency;
  assert.equal(timings.scope,'shared_ts_transport_only');
  assert.equal(timings.decodedVideoVerified,false);
  assert.equal(timings.windowMs,3600000);
  assert.equal(timings.maxSamplesPerKind,64);
  assert.deepEqual(timings.admissionToFirstBytes,{samples:0,p50Ms:null,p95Ms:null,maxMs:null});
  assert.deepEqual(timings.lastBytesToRecoveredBytes,{samples:0,p50Ms:null,p95Ms:null,maxMs:null});
  assert.equal(JSON.stringify(body).includes(token),false);
 },{relaySharedToken:token,sharedLiveEnabled:true});
});

test('compact relay health is authenticated and does not expose detailed diagnostics',async()=>{
 const token='synthetic-test-relay-token-0123456789abcdef';
 for(const maintenance of [false,true]){
  await withApp(async url=>{
   const path=url+'/internal/relay-health?detail=summary';
   assert.equal((await fetch(path)).status,401);
   const response=await fetch(path,{headers:{authorization:'Bearer '+token}});
   assert.equal(response.status,200);
   assert.equal(response.headers.get('cache-control'),'no-store');
   assert.deepEqual(await response.json(),{ok:true,service:'BLOFY-STREAM',
    role:'media_plane',relayReady:!maintenance,customerTrafficEnabled:false,detail:'summary'});
  },{relaySharedToken:token,sharedLiveEnabled:true,maintenance,retired:false});
 }
});

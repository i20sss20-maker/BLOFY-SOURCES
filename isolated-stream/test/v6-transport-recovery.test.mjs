import test from 'node:test';
import assert from 'node:assert/strict';
import {createTransportRecovery} from '../src/v6-transport-recovery.mjs';
function harness(proof={},flip=false){
 let now=10000,reads=0,https=0,srt=0;
 const r=createTransportRecovery({enabled:true,clock:()=>now,
  readOwner:async()=>({mode:'active',engineId:'hostbrr',epoch:flip&&reads++?8:7,observedAt:now}),
  srtFetch:async()=>{srt++;throw Error('ambiguous')},httpsFetch:async()=>{https++;return new Response('ok')},
  readReleaseProof:async({url})=>({transportKey:url,authoritative:true,scope:'exact_transport_and_source_admission',
   engineId:'hostbrr',epoch:7,nativeClosed:true,sourceAdmissionReleased:true,observedAt:now,...proof})});
 return {r,counts:()=>({srt,https})};
}
test('V6.4 fallback requires explicit native and source release, and same fresh owner',async()=>{
 const h=harness();assert.equal(await (await h.r.fetchMedia('https://peer.example/internal/v6/edge-media/a')).text(),'ok');
 assert.deepEqual(h.counts(),{srt:1,https:1});
 await assert.rejects(h.r.fetchMedia('https://peer.example/internal/v6/edge-media/a'),/cooldown/);
});
test('V6.4 ambiguous stop or owner change never opens HTTPS fallback',async()=>{
 for(const [proof,flip] of [[{nativeClosed:false},false],[{sourceAdmissionReleased:false},false],
  [{scope:'all_paths_unknown'},false],[{transportKey:'https://peer.example/internal/v6/edge-media/b'},false],[{observedAt:1},false],[{},true]]){
  const h=harness(proof,flip);await assert.rejects(h.r.fetchMedia('https://peer.example/internal/v6/edge-media/a'));
  assert.deepEqual(h.counts(),{srt:1,https:0});
 }
});
test('V6.4 disabled mode preserves HTTPS without starting SRT',async()=>{
 const r=createTransportRecovery({httpsFetch:async()=>new Response('old')});
 assert.equal(await(await r.fetchMedia('https://peer.example/internal/v6/edge-media/a')).text(),'old');
 assert.equal(r.stats().srt,0);
});

test('V6.4 failed channel cooldown cannot block a different channel',async()=>{
 let now=10000,calls=0;
 const r=createTransportRecovery({enabled:true,clock:()=>now,readOwner:async()=>({mode:'active',engineId:'hostbrr',epoch:7,observedAt:now}),
  srtFetch:async url=>{calls++;if(url.endsWith('/a'))throw Error('failed');return new Response('healthy')},
  httpsFetch:async()=>{throw Error('must not fallback')}});
 const base='https://peer.example/internal/v6/edge-media/';
 await assert.rejects(r.fetchMedia(base+'a'),/release_unknown/);
 await assert.rejects(r.fetchMedia(base+'a'),/cooldown/);
 assert.equal(await(await r.fetchMedia(base+'b')).text(),'healthy');
 assert.equal(calls,2);assert.equal(r.stats().coolingFeeds,1);
 now+=15000;assert.equal(r.stats().coolingFeeds,0);
});
test('V6.4 bounded tracker rejects overlapping attempt and invalid target',async()=>{
 let release;
 const r=createTransportRecovery({enabled:true,maxTrackedFeeds:1,readOwner:async()=>({mode:'active',engineId:'hostbrr',epoch:7,observedAt:Date.now()}),
  srtFetch:()=>new Promise(resolve=>{release=resolve}),httpsFetch:async()=>new Response('old')});
 const base='https://peer.example/internal/v6/edge-media/';
 const pending=r.fetchMedia(base+'a');
 await assert.rejects(r.fetchMedia(base+'a'),/cooldown/);
 await assert.rejects(r.fetchMedia(base+'b'),/capacity/);
 await assert.rejects(r.fetchMedia('https://peer.example/not-media'),/target_invalid/);
 release(new Response('ok'));assert.equal(await(await pending).text(),'ok');
 assert.equal(r.stats().pendingAttempts,0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createTransportRecovery} from '../src/v6-transport-recovery.mjs';
function harness(proof={},flip=false){
 let now=10000,reads=0,https=0,srt=0;
 const r=createTransportRecovery({enabled:true,clock:()=>now,
  readOwner:async()=>({mode:'active',engineId:'hostbrr',epoch:flip&&reads++?8:7,observedAt:now}),
  srtFetch:async()=>{srt++;throw Error('ambiguous')},httpsFetch:async()=>{https++;return new Response('ok')},
  readReleaseProof:async()=>({authoritative:true,scope:'exact_transport_and_source_admission',
   engineId:'hostbrr',epoch:7,nativeClosed:true,sourceAdmissionReleased:true,observedAt:now,...proof})});
 return {r,counts:()=>({srt,https})};
}
test('V6.4 fallback requires explicit native and source release, and same fresh owner',async()=>{
 const h=harness();assert.equal(await (await h.r.fetchMedia('https://peer.example/media')).text(),'ok');
 assert.deepEqual(h.counts(),{srt:1,https:1});
 await assert.rejects(h.r.fetchMedia('https://peer.example/media'),/cooldown/);
});
test('V6.4 ambiguous stop or owner change never opens HTTPS fallback',async()=>{
 for(const [proof,flip] of [[{nativeClosed:false},false],[{sourceAdmissionReleased:false},false],
  [{scope:'all_paths_unknown'},false],[{observedAt:1},false],[{},true]]){
  const h=harness(proof,flip);await assert.rejects(h.r.fetchMedia('https://peer.example/media'));
  assert.deepEqual(h.counts(),{srt:1,https:0});
 }
});
test('V6.4 disabled mode preserves HTTPS without starting SRT',async()=>{
 const r=createTransportRecovery({httpsFetch:async()=>new Response('old')});
 assert.equal(await(await r.fetchMedia('https://peer.example/media')).text(),'old');
 assert.equal(r.stats().srt,0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {readV6RuntimeConfig} from '../src/v6-runtime-config.mjs';
const env={BLOFY_V6_ORIGIN_EDGE_ENABLED:'1',BLOFY_V6_ENGINE_ID:'linode',
 BLOFY_RELAY_ENGINE_OWNERSHIP:'1',BLOFY_RELAY_INGRESS_FENCE:'1',BLOFY_RELAY_INGRESS_HOLDS:'1',
 BLOFY_RELAY_RUNTIME_LEASE:'1',BLOFY_STREAM_SHARED_LIVE_ENABLED:'1',
 BLOFY_RELAY_CLEANUP_JOURNAL_DIR:'/var/lib/blofy/cleanup',
 BLOFY_V6_INCOMING_PEER_SECRET:'i'.repeat(40),BLOFY_V6_OUTGOING_PEER_SECRET:'o'.repeat(40),
 BLOFY_RELAY_ENGINE_HOLD_TOKEN:'h'.repeat(40),BLOFY_V6_GATEWAY_REGISTRY_TOKEN:'g'.repeat(40),
 BLOFY_V6_MAPPING_KEY:'m'.repeat(40),BLOFY_V6_HOSTBRR_VIEWER_KEY:'v'.repeat(40),
 BLOFY_V6_LINODE_VIEWER_KEY:'l'.repeat(40),BLOFY_STREAM_RELAY_SHARED_TOKEN:'s'.repeat(40),
 BLOFY_V6_PEER_GRANT_KEY_HEX:'ab'.repeat(32)};
test('V6 runtime remains disabled unless explicitly selected',()=>{
 assert.equal(readV6RuntimeConfig({}),null);
 assert.equal(readV6RuntimeConfig({...env,BLOFY_V6_ORIGIN_EDGE_ENABLED:'0'}),null);
});
test('V6 runtime pins peer origins and local viewer credentials',()=>{
 const c=readV6RuntimeConfig(env);
 assert.equal(c.peerBase,'https://media2.blofyplayer.com');
 assert.equal(c.gatewayCatalog.viewerKey,env.BLOFY_V6_LINODE_VIEWER_KEY);
 const h=readV6RuntimeConfig({...env,BLOFY_V6_ENGINE_ID:'hostbrr'});
 assert.equal(h.peerBase,'https://media.blofyplayer.com');
 assert.equal(h.gatewayCatalog.viewerKey,env.BLOFY_V6_HOSTBRR_VIEWER_KEY);
 assert.equal(h.grantKey.length,32);
});
test('V6 runtime rejects missing fence, journal, identity or reused credentials',()=>{
 for(const patch of [{BLOFY_RELAY_RUNTIME_LEASE:'0'},{BLOFY_RELAY_INGRESS_HOLDS:'0'},
  {BLOFY_RELAY_CLEANUP_JOURNAL_DIR:''},{BLOFY_V6_ENGINE_ID:'unknown'},
  {BLOFY_V6_MAPPING_KEY:env.BLOFY_STREAM_RELAY_SHARED_TOKEN},
  {BLOFY_V6_PEER_GRANT_KEY_HEX:'bad'}])
  assert.throws(()=>readV6RuntimeConfig({...env,...patch}),/v6_runtime_/);
});

test('V6 SRT runtime pilot requires explicit reviewed network and bounded configuration',()=>{
 const pilot={...env,BLOFY_V6_SRT_PILOT:'1',BLOFY_V6_SRT_NETWORK_ACL_REVIEWED:'1',
  BLOFY_V6_TS_TRANSPORT_INTEGRITY:'1',BLOFY_V6_SRT_BINARY:'/usr/local/bin/blofy-srt-pipe',
  BLOFY_V6_SRT_LOCAL_IPV4:'10.0.0.1',BLOFY_V6_SRT_PEER_IPV4:'10.0.0.2',
  BLOFY_V6_SRT_MIN_PORT:'41000',BLOFY_V6_SRT_MAX_PORT:'41003',
  BLOFY_V6_SRT_MAX_SESSIONS:'4',BLOFY_V6_SRT_LATENCY_MS:'400',PORT:'3000'};
 assert.equal(readV6RuntimeConfig(env).srtPilot,null);
 const v=readV6RuntimeConfig(pilot);assert.equal(v.srtPilot.localOriginBase,'http://127.0.0.1:3000');
 assert.equal(v.srtPilot.maxSessions,4);assert.equal(v.srtPilot.network.peerAddress,'10.0.0.2');
 for(const patch of [{BLOFY_V6_SRT_NETWORK_ACL_REVIEWED:'0'},{BLOFY_V6_TS_TRANSPORT_INTEGRITY:'0'},
  {BLOFY_V6_SRT_PEER_IPV4:'0.0.0.0'},{BLOFY_V6_SRT_MAX_SESSIONS:'5'},
  {BLOFY_V6_SRT_BINARY:'/tmp/srt'},{PORT:'abc'},{BLOFY_V6_SRT_LATENCY_MS:'0'}])
  assert.throws(()=>readV6RuntimeConfig({...pilot,...patch}));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createV6SrtRuntime} from '../src/v6-srt-runtime.mjs';
import {createOriginEdgeGrants} from '../src/origin-edge-grants.mjs';
const grants=createOriginEdgeGrants({secret:Buffer.alloc(32,9),engines:['hostbrr','linode']});
const config={localEngine:'hostbrr',peer:'linode',peerBase:'https://media.blofyplayer.com',
 incomingPeerSecret:'a'.repeat(40),outgoingPeerSecret:'b'.repeat(40),grants,
 readOwner:async()=>null,binary:'/usr/local/bin/srt-pipe',localOriginBase:'http://127.0.0.1:12345'};
test('V6.3 optional runtime starts without worker, source or transport fallback',()=>{
 const r=createV6SrtRuntime(config);
 assert.equal(r.stats().supervisor.registry.occupied,0);
 assert.equal(r.stats().automaticFallback,false);
 r.close();assert.equal(r.stats().supervisor.closed,true);
});
test('V6.3 rejects non-loopback origin adapter and relative binary',()=>{
 assert.throws(()=>createV6SrtRuntime({...config,localOriginBase:'http://192.0.2.1:12345'}));
 assert.throws(()=>createV6SrtRuntime({...config,binary:'srt-pipe'}));
});

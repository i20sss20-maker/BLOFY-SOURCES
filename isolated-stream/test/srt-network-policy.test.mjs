import test from 'node:test';
import assert from 'node:assert/strict';
import {createSrtNetworkPolicy,isSrtHostAddress} from '../src/srt-network-policy.mjs';
test('V6.3 explicit peer addresses and bounded port pool',()=>{
 const p=createSrtNetworkPolicy({localAddress:'127.0.0.2',peerAddress:'127.0.0.3',minPort:41000,maxPort:41001});
 assert.equal(p.reserve('a'),41000);assert.equal(p.reserve('b'),41001);assert.equal(p.reserve('c'),null);
 assert.equal(p.reserve('a'),null);assert.equal(p.release('a'),true);assert.equal(p.reserve('c'),41000);
});
test('V6.3 denies wildcard, hostname, multicast, oversized range',()=>{
 for(const s of ['0.0.0.0','example.org','224.0.0.1','169.254.1.2','::1'])assert.equal(isSrtHostAddress(s),false);
 assert.throws(()=>createSrtNetworkPolicy({localAddress:'10.0.0.1',peerAddress:'10.0.0.2',minPort:40000,maxPort:40100}));
});

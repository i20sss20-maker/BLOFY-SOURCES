import test from 'node:test';
import assert from 'node:assert/strict';
import {srtTransportProfile} from '../src/srt-transport-profile.mjs';
test('V6.3 transport profile bounds latency and uses whole TS packets',()=>{
 const a=srtTransportProfile({rttMs:10}),b=srtTransportProfile({rttMs:80,jitterMs:20});
 assert.equal(a.latencyMs,120);assert.equal(b.latencyMs,360);
 assert.equal(b.latencyUs,360000);assert.equal(b.payloadBytes,188*7);
 assert.equal(b.encryptionKeyBytes,32);assert.equal(b.enforcedEncryption,true);
 assert.equal(b.autoCutover,false);
});
test('V6.3 poor or unknown transport cannot qualify for automatic use',()=>{
 assert.equal(srtTransportProfile({rttMs:600}).eligible,false);
 assert.equal(srtTransportProfile({rttMs:20,lossPercent:6}).eligible,false);
 assert.throws(()=>srtTransportProfile({rttMs:NaN}));
 assert.throws(()=>srtTransportProfile({rttMs:20,jitterMs:-1}));
});

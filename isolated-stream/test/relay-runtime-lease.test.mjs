import test from 'node:test';
import assert from 'node:assert/strict';
import {createRelayRuntimeLease} from '../src/relay-runtime-lease.mjs';
test('standby remains idle until an authenticated grant; expiry is irreversible in this process',async()=>{
 let now=100,granted=false,revoked=0;
 const lease=createRelayRuntimeLease({enabled:true,configured:true,readPermit:async()=>granted,clock:()=>now,autoStart:false,onExpired:()=>revoked++});
 assert.equal(lease.allows(),false);assert.equal(await lease.refresh(),false);assert.equal(revoked,0);
 granted=true;assert.equal(await lease.refresh(),true);assert.equal(lease.allows(),true);
 now=8100;assert.equal(await lease.refresh(),true);
 now=12000;granted=false;assert.equal(await lease.refresh(),true);
 now=18100;assert.equal(lease.allows(),false);assert.equal(revoked,1);
 granted=true;assert.equal(await lease.refresh(),false);assert.equal(revoked,1);
});
test('delayed response cannot extend the permit past its request-start deadline',async()=>{
 let now=0;
 const lease=createRelayRuntimeLease({enabled:true,configured:true,clock:()=>now,autoStart:false,readPermit:async()=>{now=10001;return true}});
 assert.equal(await lease.refresh(),false);assert.equal(lease.allows(),false);
});
test('an inflight response cannot resurrect an expired permit',async()=>{
 let now=0,read=0,resolve;
 const lease=createRelayRuntimeLease({enabled:true,configured:true,clock:()=>now,autoStart:false,readPermit:()=>++read===1?true:new Promise(r=>resolve=r)});
 assert.equal(await lease.refresh(),true);now=9000;const p=lease.refresh();now=10001;
 assert.equal(lease.allows(),false);resolve(true);assert.equal(await p,false);
});
test('defaults preserve production behavior and misconfiguration fails closed',async()=>{
 assert.equal(createRelayRuntimeLease().allows(),true);
 const lease=createRelayRuntimeLease({enabled:true,configured:false});
 assert.equal(lease.allows(),false);assert.equal(await lease.refresh(),false);
});

test('lease health distinguishes standby, renewal trouble, expiry and manual stop without claiming upstream release',async()=>{
 let now=100,mode='deny',resolve;
 const lease=createRelayRuntimeLease({enabled:true,configured:true,clock:()=>now,autoStart:false,
  readPermit:async()=>{if(mode==='grant')return true;if(mode==='error')throw Error('private transport');if(mode==='pending')return new Promise(r=>resolve=r);return false}});
 assert.equal(lease.status().lastGrantAgeMs,null);
 assert.equal(lease.status().remainingMs,0);
 assert.equal(await lease.refresh(),false);
 mode='grant';now=200;assert.equal(await lease.refresh(),true);
 now=1200;
 let s=lease.status();
 assert.equal(s.remainingMs,9000);assert.equal(s.lastGrantAgeMs,1000);
 assert.equal(s.successfulRenewals,1);assert.equal(s.unsuccessfulRenewals,1);
 mode='error';assert.equal(await lease.refresh(),true);
 assert.equal(lease.status().unsuccessfulRenewals,2);
 mode='pending';now=2200;const pending=lease.refresh();
 assert.equal(lease.status().renewalInFlight,true);
 now=10200;s=lease.status();
 assert.equal(s.revoked,true);assert.equal(s.remainingMs,0);
 assert.equal(s.providerReleaseVerified,false);
 resolve(true);assert.equal(await pending,false);
 assert.equal(lease.status().successfulRenewals,1);
 assert.equal(lease.status().renewalInFlight,false);
 assert.ok(!JSON.stringify(lease.status()).includes('private transport'));
 const stopped=createRelayRuntimeLease({enabled:true,configured:true,autoStart:false,readPermit:async()=>true});
 assert.equal(await stopped.refresh(),true);stopped.stop();
 assert.equal(stopped.status().stopped,true);assert.equal(stopped.status().remainingMs,0);
 assert.equal(stopped.status().permitted,false);
});

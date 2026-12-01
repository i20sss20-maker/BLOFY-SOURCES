import test from 'node:test';
import assert from 'node:assert/strict';
import {createTsJoinBootstrap} from '../src/ts-join-bootstrap.mjs';
const p=n=>{const b=Buffer.alloc(188,n);b[0]=0x47;b[1]=0;b[2]=32;b[3]=0x10|(n&15);return b};
test('V6.2 join cache retains newest contiguous whole packets under byte pressure',()=>{
 const b=createTsJoinBootstrap({maxBytes:800});
 const x=Buffer.concat([p(1),p(2),p(3)]),y=Buffer.concat([p(4),p(5),p(6)]);
 b.push(x);b.push(y);
 assert.equal(b.stats().bytes,752);
 assert.deepEqual(b.snapshot().bytes,Buffer.concat([p(3),p(4),p(5),p(6)]));
 b.clear();assert.equal(b.stats().bytes,0);
});
test('V6.2 join cache expires old media and rejects incomplete packets',()=>{
 let now=0;const b=createTsJoinBootstrap({clock:()=>now,maxAgeMs:100});
 b.push(Buffer.concat([p(1),p(2),p(3)]));
 assert.equal(b.snapshot().bytes.length,564);
 now=101;assert.equal(b.snapshot().bytes.length,0);
 assert.throws(()=>b.push(Buffer.alloc(187)),/ts_join_bootstrap_unaligned/);
});
test('V6.2 join cache does not retain backing memory for oversized input',()=>{
 const b=createTsJoinBootstrap({maxBytes:564});
 const large=Buffer.concat(Array.from({length:1000},(_,i)=>p(i%16)));
 b.push(large);const expected=Buffer.from(large.subarray(-564));large.fill(0);
 assert.deepEqual(b.snapshot().bytes,expected);
});

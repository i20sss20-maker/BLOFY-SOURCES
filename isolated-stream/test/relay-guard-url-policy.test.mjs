import test from 'node:test';
import assert from 'node:assert/strict';
import {assertPublicMediaUrl} from '../src/relay-guard.mjs';

test('ambiguous raw URL characters are rejected before DNS',async()=>{
 let calls=0;
 const lookup=async()=>{calls++;return [{address:'8.8.8.8',family:4}]};
 for(const raw of [' https://media.example/a','https://media.example/a ','https://media.example/a b','https://me\tdia.example/a','https://media.example/a\x00','https://media.example/a\x7f']){
  await assert.rejects(assertPublicMediaUrl(raw,{lookup}),/relay_bad_origin/);
 }
 assert.equal(calls,0);
});

test('absolute internal DNS names are rejected before resolution',async()=>{
 let calls=0;
 const lookup=async()=>{calls++;return [{address:'8.8.8.8',family:4}]};
 for(const host of ['localhost.','test.localhost.','service.local.','service.railway.internal.']){
  await assert.rejects(assertPublicMediaUrl('https://'+host+'/a',{lookup}),/relay_private_origin/);
 }
 assert.equal(calls,0);
});

test('public absolute DNS names preserve the exact resolver name and encoded path',async()=>{
 const seen=[];
 const url=await assertPublicMediaUrl('https://media.example./a%20b',{lookup:async name=>{
  seen.push(name);return [{address:'8.8.8.8',family:4}];
 }});
 assert.deepEqual(seen,['media.example.']);
 assert.equal(url.href,'https://media.example./a%20b');
});

test('mixed public and private DNS answers remain rejected',async()=>{
 await assert.rejects(assertPublicMediaUrl('https://media.example/a',{lookup:async()=>[
  {address:'8.8.8.8',family:4},{address:'127.0.0.1',family:4}
 ]}),/relay_private_origin/);
});

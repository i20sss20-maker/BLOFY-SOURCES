import test from 'node:test';
import assert from 'node:assert/strict';
import {createV6OwnerReader} from '../src/v6-owner-reader.mjs';
const good={ok:true,mode:'active',engineId:'hostbrr',epoch:3,observedAt:9900};
const token='q'.repeat(40);
const response=(body,status=200)=>new Response(JSON.stringify(body),{status});
test('V6.1 reads current central owner over fixed authenticated endpoint',async()=>{
 const read=createV6OwnerReader({token,clock:()=>10000,fetchImpl:async(url,opts)=>{
  assert.equal(url,'https://blofy-activation-portal-production.up.railway.app/internal/legacy-ingress');
  assert.equal(opts.redirect,'error');assert.equal(opts.headers.authorization,'Bearer '+token);
  assert.equal(opts.headers['x-blofy-v6-owner'],'1');return response(good);
 }});
 assert.deepEqual(await read(),{mode:'active',engineId:'hostbrr',epoch:3,observedAt:9900});
});
test('V6.1 central reader fails closed on stale, invalid or legacy response',async()=>{
 for(const body of [{...good,observedAt:6000},{...good,observedAt:10001},
  {...good,epoch:0},{...good,engineId:'unknown'},{...good,mode:'draining'},
  {...good,extra:1},{ok:true,mode:'legacy',observedAt:9900},{blob:'x'.repeat(600)}]){
  const read=createV6OwnerReader({token,clock:()=>10000,fetchImpl:async()=>response(body)});
  assert.equal(await read(),null);
 }
 for(const status of [403,503])assert.equal(await createV6OwnerReader({token,
  fetchImpl:async()=>response({},status)})(),null);
 assert.throws(()=>createV6OwnerReader({token:'short'}));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {createOriginEdgeGrants} from '../src/origin-edge-grants.mjs';
const secret=Buffer.alloc(32,17);
function setup(){
 let now=10000;
 const owner={mode:'active',engineId:'engine-02',epoch:7,observedAt:now};
 const grants=createOriginEdgeGrants({secret,engines:['engine-01','engine-02'],
  clock:()=>now,maxAgeMs:3000,ttlMs:10000});
 const issue=()=>grants.issue({owner,edge:'engine-01',content:'channel_42'});
 const context=()=>({owner,localOrigin:'engine-02',requestingEdge:'engine-01',content:'channel_42'});
 return {owner,grants,issue,context,advance(ms){now+=ms},refresh(){owner.observedAt=now}};
}
test('V6.1 authenticated internal grant binds origin, edge, channel and ownership generation',()=>{
 const h=setup(),token=h.issue();
 assert.equal(typeof token,'string');
 const result=h.grants.verify(token,h.context());
 assert.deepEqual(result,{origin:'engine-02',edge:'engine-01',epoch:7,
  content:'channel_42',expiresAt:20000});
 assert.equal(Object.isFrozen(result),true);
 for(const patch of [{localOrigin:'engine-01'},{requestingEdge:'engine-02'},
  {content:'channel_43'},{requestingEdge:'unknown'}])
  assert.equal(h.grants.verify(token,{...h.context(),...patch}),null);
});
test('V6.1 stale, draining or superseded ownership fails closed',()=>{
 const h=setup(),token=h.issue();
 h.advance(3001);
 assert.equal(h.issue(),null);
 assert.equal(h.grants.verify(token,h.context()),null);
 h.refresh();h.owner.mode='draining';
 assert.equal(h.issue(),null);
 assert.equal(h.grants.verify(token,h.context()),null);
 h.owner.mode='active';h.owner.epoch++;
 assert.equal(h.grants.verify(token,h.context()),null);
 h.owner.epoch--;h.owner.engineId='engine-01';
 assert.equal(h.grants.verify(token,h.context()),null);
});
test('V6.1 expired or altered grants and wrong signing key are rejected',()=>{
 const h=setup(),token=h.issue(),[data,sig]=token.split('.');
 const other=createOriginEdgeGrants({secret:Buffer.alloc(32,18),
  engines:['engine-01','engine-02'],clock:()=>10000});
 assert.equal(other.verify(token,h.context()),null);
 const modified=Buffer.from(JSON.stringify({...JSON.parse(Buffer.from(data,'base64url')),
  content:'channel_43'})).toString('base64url');
 for(const bad of [modified+'.'+sig,token+'.extra',data+'.'+'A'.repeat(43),token+'=','x'.repeat(1025)])
  assert.equal(h.grants.verify(bad,h.context()),null);
 h.advance(10000);h.refresh();
 assert.equal(h.grants.verify(token,h.context()),null);
});
test('V6.1 no arbitrary destination, self-loop, URL, missing owner or future observation',()=>{
 const h=setup();
 for(const [edge,content] of [['engine-02','channel_42'],['unknown','channel_42'],
  ['https://untrusted.example','channel_42'],['engine-01','https://provider.example/live/secret']])
  assert.equal(h.grants.issue({owner:h.owner,edge,content}),null);
 assert.equal(h.grants.issue({edge:'engine-01',content:'channel_42'}),null);
 h.owner.observedAt++;
 assert.equal(h.issue(),null);
 assert.throws(()=>createOriginEdgeGrants({secret:Buffer.alloc(8),engines:['a','b']}));
 assert.throws(()=>createOriginEdgeGrants({secret,engines:['a','a']}));
});

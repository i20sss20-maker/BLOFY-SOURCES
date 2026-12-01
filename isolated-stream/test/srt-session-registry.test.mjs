import test from 'node:test';
import assert from 'node:assert/strict';
import {createOriginEdgeGrants} from '../src/origin-edge-grants.mjs';
import {createSrtSessionRegistry} from '../src/srt-session-registry.mjs';
function fixture(){
 let now=10000,epoch=7,mode='active';
 const owner=()=>({mode,engineId:'hostbrr',epoch,observedAt:now});
 const grants=createOriginEdgeGrants({secret:Buffer.alloc(32,7),engines:['hostbrr','linode'],clock:()=>now});
 const r=createSrtSessionRegistry({localOrigin:'hostbrr',grants,readOwner:async()=>owner(),
  clock:()=>now,maxSessions:1});
 const request=(content='channel_42')=>({authenticatedEdge:'linode',content,
  grant:grants.issue({owner:owner(),edge:'linode',content}),latencyMs:400});
 return {r,request,advance:ms=>{now+=ms},flip:()=>{epoch++;mode='draining'}};
}
test('V6.3 SRT reservation requires existing scoped origin grant and starts once',async()=>{
 const {r,request}=fixture(),q=request();
 assert.equal(await r.reserve({...q,authenticatedEdge:'hostbrr'}),null);
 assert.equal(await r.reserve({...q,content:'different'}),null);
 const a=await r.reserve(q);assert.match(a.sessionId,/^[a-f0-9]{48}$/);
 assert.match(a.passphrase,/^[A-Za-z0-9_-]{43}$/);
 assert.equal(await r.reserve(q),null);
 assert.equal(await r.start({sessionId:a.sessionId,authenticatedEdge:'hostbrr'}),null);
 const starts=await Promise.all([r.start({sessionId:a.sessionId,authenticatedEdge:'linode'}),
  r.start({sessionId:a.sessionId,authenticatedEdge:'linode'})]);
 assert.equal(starts.filter(Boolean).length,1);
 assert.equal(starts.find(Boolean).passphrase,a.passphrase);
 assert.deepEqual(r.stats(),{reserved:0,active:1,retiring:0,occupied:1,closed:false});
 assert.equal(JSON.stringify(r.stats()).includes(a.passphrase),false);
});
test('V6.3 ownership revocation aborts worker but reserves capacity until confirmed closure',async()=>{
 const {r,request,flip}=fixture(),a=await r.reserve(request());
 const running=await r.start({sessionId:a.sessionId,authenticatedEdge:'linode'});
 flip();await r.revalidate();
 assert.equal(running.signal.aborted,true);assert.equal(r.stats().retiring,1);
 assert.equal(r.stats().occupied,1);
 assert.equal(await r.reserve(request('different')),null);
 r.close();assert.equal(r.stats().occupied,1);
 assert.equal(r.confirmWorkerClosed(a.sessionId),true);assert.equal(r.stats().occupied,0);
});
test('V6.3 expired unstarted sessions are released; stale ownership cannot start',async()=>{
 const {r,request,advance,flip}=fixture(),a=await r.reserve(request());
 advance(5001);assert.equal(r.stats().occupied,0);
 assert.equal(await r.start({sessionId:a.sessionId,authenticatedEdge:'linode'}),null);
 const b=await r.reserve(request());assert.notEqual(a.passphrase,b.passphrase);
 flip();assert.equal(await r.start({sessionId:b.sessionId,authenticatedEdge:'linode'}),null);
 assert.equal(r.stats().occupied,0);
});

test('V6.3 hung authority check times out and does not admit a session',async()=>{
 const r=createSrtSessionRegistry({localOrigin:'hostbrr',grants:{verify(){throw Error('must not verify')}},
  readOwner:()=>new Promise(()=>{}),ownerTimeoutMs:50});
 assert.equal(await r.reserve({authenticatedEdge:'linode',content:'channel_42',grant:'x',latencyMs:400}),null);
 assert.equal(r.stats().occupied,0);r.close();
});

test('V6 active negotiation confirmation rechecks owner, rejects retired sessions and stale generations',async()=>{
 const {r,request,flip}=fixture(),a=await r.reserve(request());
 await r.start({sessionId:a.sessionId,authenticatedEdge:'linode'});
 assert.equal(await r.confirmActiveSession(a.sessionId,'linode',7),true);
 assert.equal(await r.confirmActiveSession(a.sessionId,'linode',8),false);
 flip();
 assert.equal(await r.confirmActiveSession(a.sessionId,'linode',7),false);
 assert.equal(r.stats().retiring,1);assert.equal(r.stats().occupied,1);
 assert.equal(r.ownsSession(a.sessionId,'linode'),true,'stop remains authenticated');
});

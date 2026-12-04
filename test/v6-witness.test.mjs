import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {initializeEmptyJournal,openExistingJournal,createWitnessRoute} from '../src/v6-witness.mjs';
const identity=()=>({requestId:randomUUID(),previousOwner:'hostbrr',nextOwner:'linode',scope:'media'});
const config=root=>({BLOFY_WITNESS_ENABLED:'1',BLOFY_WITNESS_DATA_DIR:root,BLOFY_WITNESS_CONTROLLER_TOKEN:'a'.repeat(64),BLOFY_WITNESS_HOSTBRR_TOKEN:'b'.repeat(64),BLOFY_WITNESS_LINODE_TOKEN:'c'.repeat(64)});
const setup=t=>{const p=mkdtempSync(join(tmpdir(),'blofy-witness-'));t.after(()=>rmSync(p,{recursive:true,force:true}));return p;};
test('empty journal must be initialized explicitly, never reset',t=>{
 const p=setup(t); assert.throws(()=>openExistingJournal(p));assert.equal(existsSync(join(p,'fence.sqlite')),false);
 initializeEmptyJournal(p);assert.throws(()=>initializeEmptyJournal(p));const a=openExistingJournal(p);assert.equal(a.read().sequence,0);a.close();
});
test('exclusive durable reservation across handles and restart',t=>{
 const p=setup(t);initializeEmptyJournal(p);
 const a=openExistingJournal(p),b=openExistingJournal(p),id=identity();
 try{
 const r=a.reserve(id);assert.equal(r.ok,true);assert.equal(b.reserve(id).reused,true);
 assert.equal(b.reserve({...identity(),previousOwner:'linode',nextOwner:'hostbrr'}).reason,'exclusive_operation_pending');
 assert.equal(a.advance({...id,fenceId:r.record.fenceId,sequence:1,phase:'promotion_recorded'}).reason,'phase_order');
 assert.equal(a.advance({...id,fenceId:r.record.fenceId,sequence:1,phase:'off_observed'}).ok,true);
 }finally{a.close();b.close();}
 const c=openExistingJournal(p);try{assert.equal(c.read().phase,'off_observed');assert.equal(c.reserve(identity()).ok,false);}finally{c.close();}
});
async function withRoute(env,fn){
 const route=createWitnessRoute({env});
 const server=createServer(async(req,res)=>{if(!await route.handle(req,res)){res.writeHead(200);res.end('catalog');}});
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 const url='http://127.0.0.1:'+server.address().port;
 try{await fn(url);}finally{await new Promise(resolve=>server.close(resolve));route.close();}
}
test('disabled and missing journal never affect other service routes',async t=>{
 const p=setup(t);
 await withRoute({},async u=>{assert.equal((await fetch(u+'/v6/fence-journal')).status,404);assert.equal(await (await fetch(u+'/health')).text(),'catalog');});
 await withRoute(config(p),async u=>{assert.equal((await fetch(u+'/v6/fence-journal')).status,503);assert.equal(await (await fetch(u+'/health')).text(),'catalog');});
 assert.equal(existsSync(join(p,'fence.sqlite')),false);
});
test('HTTP roles and proof:false; simultaneous opposing requests cannot both succeed',async t=>{
 const p=setup(t);initializeEmptyJournal(p);
 await withRoute(config(p),async u=>{
  const path=u+'/v6/fence-journal',h=token=>({authorization:'Bearer '+token,'content-type':'application/json'});
  assert.equal((await fetch(path)).status,401);
  const read=await fetch(path,{headers:h('b'.repeat(64))});assert.equal(read.status,200);assert.equal((await read.json()).proof,false);
  const req=(token,id)=>fetch(path+'/reserve',{method:'POST',headers:h(token),body:JSON.stringify(id)});
  assert.equal((await req('c'.repeat(64),identity())).status,403);
  const replies=await Promise.all([req('a'.repeat(64),identity()),req('a'.repeat(64),{...identity(),previousOwner:'linode',nextOwner:'hostbrr'})]);
  assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
  for(const r of replies)assert.equal((await r.json()).proof,false);
  assert.equal((await fetch(path+'/release',{method:'POST',headers:h('a'.repeat(64))})).status,404);
 });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {once} from 'node:events';
import {createHmac} from 'node:crypto';
import {createV6CatalogRegistry,v6ViewerAuthorized} from '../src/v6-gateway-catalog.mjs';
const key='g'.repeat(40),mapKey='m'.repeat(40);
const item={licensedSourceId:'12345678-1234-4234-8234-123456789abc',gatewayId:'42',
 sourceUrl:'https://licensed.example/live/account/secret/42.ts',providerMaxConcurrentFeeds:5,
 approvedProviderRedirect:true,epoch:7};
test('V6 origin catalog registers only authenticated gateway mappings and preserves restrictive scope',async()=>{
 let epoch=7,now=1000;
 const r=createV6CatalogRegistry({gatewaySecret:key,mappingKey:mapKey,localEngine:'hostbrr',
  readOwner:async()=>({mode:'active',engineId:'hostbrr',epoch}),lookup:async()=>[{address:'8.8.8.8',family:4}],
  clock:()=>now,maxEntries:1});
 const server=http.createServer((req,res)=>void r.register(req,res));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const url='http://127.0.0.1:'+server.address().port;
 const post=(data=item,token=key)=>fetch(url,{method:'POST',headers:{authorization:'Bearer '+token,
  'content-type':'application/json'},body:JSON.stringify(data)});
 try{
  assert.equal((await post(item,'wrong')).status,403);
  const a=await post(),body=await a.json();assert.equal(a.status,201);
  assert.match(body.content,/^[a-f0-9]{64}$/);assert.deepEqual(Object.keys(body).sort(),['content','epoch','ok']);
  assert.equal(r.resolveContent(body.content,{epoch:7}).providerMaxConcurrentFeeds,5);
  const b=await post({...item,providerMaxConcurrentFeeds:2,approvedProviderRedirect:false});
  assert.equal((await b.json()).content,body.content);
  assert.equal(r.resolveContent(body.content,{epoch:7}).providerMaxConcurrentFeeds,2);
  assert.equal(r.resolveContent(body.content,{epoch:7}).approvedProviderRedirect,false);
  assert.equal((await post({...item,gatewayId:'43'})).status,503);
  assert.equal(r.resolveContent(body.content,{epoch:8}),null);
  epoch=8;assert.equal((await post()).status,503);
  const newer=await post({...item,epoch:8});assert.equal(newer.status,201);
  const next=await newer.json();assert.notEqual(next.content,body.content);
  assert.equal(r.resolveContent(body.content,{epoch:7}),null);
  assert.equal(r.resolveContent(body.content,{epoch:8}),null);
  const expires=now+25000;
  const signature=createHmac('sha256',key).update(JSON.stringify(['blofy-v6-viewer','linode',body.content,expires])).digest('hex');
  const req={headers:{'x-blofy-v6-viewer':expires+'.'+signature}};
  assert.equal(v6ViewerAuthorized(req,next.content,{key,edge:'linode',clock:()=>now}),false);
  assert.equal(r.stats().entries,1);
  now+=60001;assert.equal(r.resolveContent(next.content,{epoch:8}),null);
 }finally{r.close();server.closeAllConnections();await new Promise(done=>server.close(done))}
});
test('V6 viewer capability is restricted to edge, content and expiry',()=>{
 const content='a'.repeat(64),expiry=20000;
 const sig=createHmac('sha256',key).update(JSON.stringify(['blofy-v6-viewer','linode',content,expiry])).digest('hex');
 const req={headers:{'x-blofy-v6-viewer':expiry+'.'+sig}};
 assert.equal(v6ViewerAuthorized(req,content,{key,edge:'linode',clock:()=>10000}),true);
 assert.equal(v6ViewerAuthorized(req,content,{key,edge:'hostbrr',clock:()=>10000}),false);
 assert.equal(v6ViewerAuthorized(req,'b'.repeat(64),{key,edge:'linode',clock:()=>10000}),false);
 assert.equal(v6ViewerAuthorized(req,content,{key,edge:'linode',clock:()=>20000}),false);
});

test('V6.4 incomplete catalog body times out and frees pending admission', {timeout:5000},async()=>{
 const r=createV6CatalogRegistry({gatewaySecret:key,mappingKey:mapKey,localEngine:'hostbrr',
  readOwner:async()=>null,bodyTimeoutMs:100});
 const server=http.createServer((req,res)=>void r.register(req,res));
 server.listen(0,'127.0.0.1');await once(server,'listening');
 let request;
 try{
  await new Promise((resolve,reject)=>{
   request=http.request({hostname:'127.0.0.1',port:server.address().port,method:'POST',
    headers:{authorization:'Bearer '+key,'content-type':'application/json','content-length':'1000'}},
    res=>{res.resume();reject(Error('unexpected response'))});
   request.on('error',resolve);request.write('{');
  });
  const end=Date.now()+1000;
  while(r.stats().pending&&Date.now()<end)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(r.stats().pending,0);assert.equal(r.stats().entries,0);
 }finally{request?.destroy();r.close();server.closeAllConnections();await new Promise(done=>server.close(done))}
});

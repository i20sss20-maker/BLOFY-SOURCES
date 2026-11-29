import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {vodResumePlan,resumableVodBody} from '../src/vod-safe-resume.mjs';

test('native fetch TCP reset must not reopen an unconfirmed provider slot', {timeout:5000}, async t=>{
  const server=http.createServer((req,res)=>{
    res.writeHead(206,{'content-length':'6','content-range':'bytes 10-15/30',etag:'"same"'});
    res.write('abc',()=>setTimeout(()=>res.socket?.destroy(),100));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const response=await fetch('http://127.0.0.1:'+server.address().port);
  const reader=response.body.getReader();
  const first=await reader.read();
  assert.equal(Buffer.from(first.value).toString(),'abc');
  let reopened=false;
  const chunks=[];
  await assert.rejects(async()=>{
    for await(const chunk of resumableVodBody({reader,first:first.value,
      plan:vodResumePlan(response),signal:new AbortController().signal,
      openResume:async()=>{reopened=true;throw Error('unexpected reopen')}})) chunks.push(chunk);
  },/relay_vod_release_unconfirmed/);
  assert.equal(reopened,false);
  assert.equal(Buffer.concat(chunks).toString(),'abc');
});

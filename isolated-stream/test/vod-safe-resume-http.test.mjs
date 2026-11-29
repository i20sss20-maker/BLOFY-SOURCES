import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {createRelayBroker} from '../src/relay-broker.mjs';

async function exercise(t, enabled, changed=false){
  const token='x'.repeat(48);
  let calls=0, closes=0;
  const broker=createRelayBroker({
    sharedToken:token, lookup:async()=>[{address:'93.184.216.34',family:4}],
    runtimeLeaseEnv:enabled?{BLOFY_RELAY_VOD_SAFE_RESUME:'1'}:{},
    allowIngress:async()=>true,
    acquireIngressHold:async()=>({ok:true,close:async()=>{closes++;return true;}}),
    fetchImpl:async(url,opts)=>{
      assert.equal(url.hostname,'media.example.com');
      calls++;
      const hdr={'content-type':'video/mp4','etag':'"same"','content-length':'6','content-range':'bytes 10-15/30'};
      if(calls===1){
        assert.equal(opts.headers.range,'bytes=10-15');
        return new Response(new ReadableStream({start(c){c.enqueue(Buffer.from('abc'));c.close();}}),{status:206,headers:hdr});
      }
      assert.equal(calls,2);
      assert.equal(opts.headers.range,'bytes=13-15');
      assert.equal(opts.headers['if-range'],'"same"');
      assert.equal(opts.redirect,'manual');
      return new Response('def',{status:206,headers:{...hdr,'content-length':'3','content-range':'bytes 13-15/30',etag:changed?'"changed"':'"same"'}});
    }
  });
  const server=http.createServer((req,res)=>{
    const handler=req.url==='/internal/relay-grants'?broker.issue:broker.relay;
    void handler(req,res).catch(()=>res.destroy());
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await broker.drain();});
  const base='http://127.0.0.1:'+server.address().port;
  const grant=await fetch(base+'/internal/relay-grants',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({kind:'movie',sourceUrl:'https://media.example.com/movie/test'})});
  assert.equal(grant.status,201);
  const path=(await grant.json()).path;
  const result=await fetch(base+path,{headers:{range:'bytes=10-15'}});
  assert.equal(result.status,206);
  if(enabled&&!changed)assert.equal(await result.text(),'abcdef');
  else await assert.rejects(result.text());
  assert.equal(calls,enabled?2:1);
  for(let i=0;i<30&&closes===0;i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(closes,1);
}
test('HTTP broker resumes exact bytes in the existing response',t=>exercise(t,true));
test('HTTP broker flag off preserves existing behavior',t=>exercise(t,false));
test('HTTP broker rejects changed representation after headers',t=>exercise(t,true,true));

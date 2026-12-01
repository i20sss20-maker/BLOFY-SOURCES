import test from 'node:test';
import assert from 'node:assert/strict';
import {createSrtNegotiationClient} from '../src/srt-negotiation-client.mjs';
const key='p'.repeat(40),id='a'.repeat(48),passphrase='b'.repeat(43),now=10000;
const headers={authorization:'Bearer '+key,'x-blofy-edge-id':'linode','x-blofy-edge-grant':'signed'};
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json'}});
const ok={ok:true,sessionId:id,passphrase,port:12345,latencyMs:400,epoch:7,expiresAt:now+5000};
function harness(response=ok){
 const calls=[];
 const negotiate=createSrtNegotiationClient({originBase:'https://media2.blofyplayer.com',localEdge:'linode',
  peerSecret:key,clock:()=>now,fetchImpl:async(url,opts)=>{
   calls.push({url,opts});
   return opts.method==='DELETE'?json({ok:true,closureConfirmed:false},202):json(response);
  }});
 return {negotiate,calls};
}
test('V6.3 client uses pinned HTTPS and acknowledges stop without claiming closure',async()=>{
 const h=harness(),s=await h.negotiate({content:'channel_42',headers});
 assert.equal(s.port,12345);assert.equal(s.epoch,7);
 assert.equal(h.calls[0].url,'https://media2.blofyplayer.com/internal/v6/srt-session/channel_42');
 assert.equal(h.calls[0].opts.redirect,'error');
 assert.deepEqual(await s.stop(),{acknowledged:true,closureConfirmed:false});
 await s.stop();assert.equal(h.calls.length,2);
});
test('V6.3 client rejects wrong peer, malformed IDs and unexpected response fields',async()=>{
 const h=harness({...ok,host:'untrusted.example'});
 await assert.rejects(h.negotiate({content:'channel_42',headers:{...headers,authorization:'wrong'}}));
 await assert.rejects(h.negotiate({content:'../x',headers}));
 assert.equal(h.calls.length,0);
 await assert.rejects(h.negotiate({content:'channel_42',headers}),/unavailable/);
 assert.equal(h.calls.length,2);assert.equal(h.calls[1].opts.method,'DELETE');
});
test('V6.3 client rejects stale response and oversized response',async()=>{
 const h=harness({...ok,expiresAt:now});
 await assert.rejects(h.negotiate({content:'channel_42',headers}));
 const big=harness({...ok,extra:'x'.repeat(2000)});
 await assert.rejects(big.negotiate({content:'channel_42',headers}));
 assert.equal(big.calls.length,1);
});

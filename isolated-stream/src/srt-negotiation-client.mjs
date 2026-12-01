// Strict control-plane client. Only a configured HTTPS peer is contacted.
// Negotiation errors may have created a remote worker: never auto-fallback.
// A stop response acknowledges a request, not source release.
const ID=/^[a-f0-9]{48}$/;
const CONTENT=/^[A-Za-z0-9_-]{1,128}$/;
const SECRET=/^[A-Za-z0-9_-]{32,128}$/;
export function createSrtNegotiationClient({originBase,localEdge,peerSecret,latencyMs=400,
 fetchImpl=fetch,clock=Date.now,timeoutMs=3500}={}){
 const origin=new URL(originBase);
 if(origin.protocol!=='https:'||origin.href!==origin.origin+'/'||origin.username||origin.password||
  !['hostbrr','linode'].includes(localEdge)||!SECRET.test(peerSecret||'')||
  !Number.isInteger(latencyMs)||latencyMs<120||latencyMs>2000||
  !Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>5000)
  throw Error('srt_client_config_invalid');
 const base=origin.origin+'/internal/v6/srt-session/';
 async function request(path,method,headers,signal){
  const controller=new AbortController();
  const abort=()=>controller.abort();
  if(signal?.aborted)throw Error('srt_negotiation_aborted');
  signal?.addEventListener('abort',abort,{once:true});
  const timer=setTimeout(abort,timeoutMs);
  try{
   const res=await fetchImpl(base+path,{method,redirect:'error',cache:'no-store',signal:controller.signal,
    headers:{authorization:'Bearer '+peerSecret,'x-blofy-edge-id':localEdge,...headers}});
   const type=res.headers.get('content-type')||'';
   if(!/^application\/json(?:\s*;|$)/i.test(type)||!res.body){
    await res.body?.cancel();throw Error('srt_negotiation_response');
   }
   const reader=res.body.getReader(),parts=[];let size=0,done=false;
   try{
    for(;;){
     const p=await reader.read();if(p.done){done=true;break}
     size+=p.value.length;if(size>1024)throw Error('srt_negotiation_response');
     parts.push(Buffer.from(p.value));
    }
   }finally{if(!done)await reader.cancel().catch(()=>{});reader.releaseLock()}
   if(controller.signal.aborted)throw Error('srt_negotiation_aborted');
   return {status:res.status,data:JSON.parse(Buffer.concat(parts).toString('utf8'))};
  }finally{clearTimeout(timer);signal?.removeEventListener('abort',abort)}
 }
 return async function negotiate({content,headers,signal}={}){
  const grant=headers?.['x-blofy-edge-grant'];
  if(typeof content!=='string'||!CONTENT.test(content)||
   headers?.authorization!=='Bearer '+peerSecret||headers?.['x-blofy-edge-id']!==localEdge||
   typeof grant!=='string'||!grant.length||grant.length>1024||signal?.aborted)
   throw Error('srt_negotiation_request');
  let sessionId;
  const stop=async()=>{
   if(!sessionId)return {acknowledged:false,closureConfirmed:false};
   try{
    const r=await request(sessionId,'DELETE',{},undefined);
    return {acknowledged:r.status===202&&r.data?.ok===true&&r.data?.closureConfirmed===false,
     closureConfirmed:false};
   }catch{return {acknowledged:false,closureConfirmed:false}}
  };
  try{
   const r=await request(content,'POST',{'x-blofy-edge-grant':grant,
    'x-blofy-srt-latency-ms':String(latencyMs)},signal),s=r.data;
   if(typeof s?.sessionId==='string'&&ID.test(s.sessionId))sessionId=s.sessionId;
   const now=clock();
   if(r.status!==200||s?.ok!==true||!sessionId||
    Object.keys(s).sort().join(',')!=='epoch,expiresAt,latencyMs,ok,passphrase,port,sessionId'||
    typeof s.passphrase!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(s.passphrase)||
    !Number.isInteger(s.port)||s.port<1||s.port>65535||s.latencyMs!==latencyMs||
    !Number.isSafeInteger(s.epoch)||s.epoch<1||!Number.isSafeInteger(s.expiresAt)||
    s.expiresAt<=now||s.expiresAt>now+10000||signal?.aborted)
    throw Error('srt_negotiation_response');
   let stopped;
   return Object.freeze({port:s.port,latencyMs,passphrase:s.passphrase,epoch:s.epoch,
    stop:()=>stopped??=stop()});
  }catch{
   if(sessionId)await stop();
   throw Error('srt_negotiation_unavailable');
  }
 };
}

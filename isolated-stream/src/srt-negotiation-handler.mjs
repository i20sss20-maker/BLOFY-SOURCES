import {timingSafeEqual} from 'node:crypto';
const PATH=/^\/internal\/v6\/srt-session\/([A-Za-z0-9_-]{1,128})$/;
const ID=/^[a-f0-9]{48}$/;
const SECRET=/^[A-Za-z0-9_-]{32,128}$/;
function eq(a,b){if(typeof a!=='string')return false;const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y)}
// Mount only on a trusted TLS listener. No caller-supplied network address,
// provider URL or credential. A failed/ambiguous negotiation never authorizes
// automatic HTTPS fallback; native closure and source release are separate.
export function createSrtNegotiationHandler({edge,peerSecret,registry,supervisor,getBound,maxPending=16,bindTimeoutMs=2500}={}){
 if(!['hostbrr','linode'].includes(edge)||!SECRET.test(peerSecret||'')||
  typeof registry?.reserve!=='function'||typeof registry?.ownsSession!=='function'||
  typeof registry?.confirmActiveSession!=='function'||
  typeof supervisor?.start!=='function'||typeof supervisor?.requestStop!=='function'||
  typeof getBound!=='function'||!Number.isSafeInteger(maxPending)||maxPending<1||maxPending>64||
  !Number.isSafeInteger(bindTimeoutMs)||bindTimeoutMs<100||bindTimeoutMs>5000)throw Error('srt_negotiation_config');
 let pending=0,closed=false;
 function reply(res,status,data){
  if(res.destroyed||res.writableEnded)return;
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store',
   'referrer-policy':'no-referrer','x-content-type-options':'nosniff'});
  res.end(JSON.stringify(data));
 }
 async function handle(req,res){
  const m=PATH.exec(req.url||'');
  if(!m)return false;
  if(closed){reply(res,503,{ok:false});return true}
  if(req.headers['x-blofy-edge-id']!==edge||!eq(req.headers.authorization,'Bearer '+peerSecret)){
   reply(res,403,{ok:false});return true
  }
  if(req.method==='DELETE'){
   if(ID.test(m[1])&&registry.ownsSession(m[1],edge))supervisor.requestStop(m[1]);
   // A stop acknowledgement is NOT closure or provider release proof.
   reply(res,202,{ok:true,closureConfirmed:false});return true
  }
  if(req.method!=='POST'){reply(res,405,{ok:false});return true}
  if(req.headers['transfer-encoding']||req.headers['content-length']&&req.headers['content-length']!=='0'){
   reply(res,400,{ok:false});return true
  }
  const grant=req.headers['x-blofy-edge-grant'],raw=req.headers['x-blofy-srt-latency-ms'];
  if(typeof grant!=='string'||grant.length>1024||typeof raw!=='string'||!/^\d{3,4}$/.test(raw)){
   reply(res,403,{ok:false});return true
  }
  if(pending>=maxPending){reply(res,503,{ok:false});return true}
  pending++;
  let reservation,timer,success=false;
  const stop=()=>{if(reservation&&!success)supervisor.requestStop(reservation.sessionId)};
  res.once('close',stop);
  try{
   reservation=await registry.reserve({authenticatedEdge:edge,content:m[1],grant,latencyMs:Number(raw)});
   if(!reservation||closed||res.destroyed){reply(res,503,{ok:false});return true}
   const started=await supervisor.start({sessionId:reservation.sessionId,authenticatedEdge:edge});
   if(!started||closed||res.destroyed){reply(res,503,{ok:false});return true}
   const port=await Promise.race([Promise.resolve().then(()=>getBound(reservation.sessionId)),
    new Promise(resolve=>{timer=setTimeout(()=>resolve(null),bindTimeoutMs)})]);
   if(!Number.isSafeInteger(port)||port<1||port>65535||closed||res.destroyed||
    !await registry.confirmActiveSession(reservation.sessionId,edge,reservation.epoch)||closed||res.destroyed||Date.now()>=reservation.expiresAt){
    reply(res,503,{ok:false});return true
   }
   success=true;
   reply(res,200,{ok:true,sessionId:reservation.sessionId,passphrase:reservation.passphrase,
    port,latencyMs:reservation.latencyMs,epoch:reservation.epoch,expiresAt:reservation.expiresAt});
   return true;
  }catch{reply(res,503,{ok:false});return true}
  finally{clearTimeout(timer);res.off('close',stop);stop();pending--}
 }
 return Object.freeze({handle,close(){closed=true;supervisor.close()},stats:()=>({pending,closed})});
}

import {randomBytes} from 'node:crypto';
// Control-plane only. Caller MUST authenticate the requesting engine over
// TLS before calling reserve; no public route, no native socket or upstream
// opened here. A retired slot remains occupied until its worker confirms close.
const ID=/^[a-f0-9]{48}$/;
const CONTENT=/^[A-Za-z0-9_-]{1,128}$/;
const ENGINE=/^(hostbrr|linode)$/;
export function createSrtSessionRegistry({localOrigin,grants,readOwner,clock=Date.now,
 maxSessions=32,reservationMs=5000,maxOwnerAgeMs=3000,ownerTimeoutMs=750}={}){
 if(!ENGINE.test(localOrigin||'')||typeof grants?.verify!=='function'||
  typeof readOwner!=='function'||typeof clock!=='function'||
  !Number.isSafeInteger(maxSessions)||maxSessions<1||maxSessions>64||
  !Number.isSafeInteger(reservationMs)||reservationMs<100||reservationMs>10000||
  !Number.isSafeInteger(ownerTimeoutMs)||ownerTimeoutMs<50||ownerTimeoutMs>1500||
  !Number.isSafeInteger(maxOwnerAgeMs)||maxOwnerAgeMs<100||maxOwnerAgeMs>5000)
  throw Error('srt_session_config_invalid');
 const rows=new Map();let closed=false;
 const fresh=(o,now)=>Number.isSafeInteger(now)&&o?.mode==='active'&&o.engineId===localOrigin&&
  Number.isSafeInteger(o.epoch)&&o.epoch>0&&Number.isSafeInteger(o.observedAt)&&
  o.observedAt<=now&&now-o.observedAt<=maxOwnerAgeMs;
 let pendingRead=null;
 const read=()=>{
  if(pendingRead)return pendingRead;
  const controller=new AbortController();let timer;
  const work=Promise.resolve().then(()=>readOwner({signal:controller.signal})).catch(()=>null);
  const timeout=new Promise(resolve=>{timer=setTimeout(()=>{controller.abort();resolve(null)},ownerTimeoutMs)});
  pendingRead=Promise.race([work,timeout]).finally(()=>{clearTimeout(timer);pendingRead=null});
  return pendingRead;
 };
 function prune(now){
  for(const [id,r] of rows)if(r.state==='reserved'&&now>=r.expiresAt)rows.delete(id);
 }
 function retire(r){
  if(r.state==='active'){
   r.state='retiring';r.controller.abort();r.passphrase=null;
  }
 }
 async function reserve({authenticatedEdge,content,grant,latencyMs}={}){
  if(closed||!ENGINE.test(authenticatedEdge||'')||authenticatedEdge===localOrigin||
   typeof content!=='string'||!CONTENT.test(content)||!Number.isSafeInteger(latencyMs)||
   latencyMs<120||latencyMs>2000)return null;
  const owner=await read(),now=clock();
  if(closed||!fresh(owner,now))return null;
  const authorization=grants.verify(grant,{owner,localOrigin,requestingEdge:authenticatedEdge,content});
  if(!authorization||!Number.isSafeInteger(authorization.expiresAt)||authorization.expiresAt<=now)return null;
  prune(now);
  // At most one SRT reservation/worker per edge/content, including retirement.
  if(rows.size>=maxSessions||[...rows.values()].some(r=>r.edge===authenticatedEdge&&r.content===content))return null;
  const sessionId=randomBytes(24).toString('hex'),passphrase=randomBytes(32).toString('base64url');
  const expiresAt=Math.min(authorization.expiresAt,now+reservationMs);
  rows.set(sessionId,{state:'reserved',edge:authenticatedEdge,content,epoch:owner.epoch,
   expiresAt,passphrase,grant,latencyMs,controller:new AbortController()});
  return Object.freeze({sessionId,passphrase,expiresAt,epoch:owner.epoch,latencyMs});
 }
 // Trusted native-worker supervisor calls this BEFORE opening its socket.
 // The passphrase never needs to be returned through public API/stats.
 async function start({sessionId,authenticatedEdge}={}){
  if(closed||typeof sessionId!=='string'||!ID.test(sessionId))return null;
  const r=rows.get(sessionId);
  if(!r||r.state!=='reserved'||r.edge!==authenticatedEdge)return null;
  const owner=await read(),now=clock();
  if(closed||rows.get(sessionId)!==r||r.state!=='reserved')return null;
  if(!fresh(owner,now)||owner.epoch!==r.epoch||now>=r.expiresAt){rows.delete(sessionId);return null}
  r.state='active';
  const passphrase=r.passphrase,grant=r.grant;r.passphrase=null;r.grant=null;
  return Object.freeze({sessionId,content:r.content,edge:r.edge,epoch:r.epoch,
   passphrase,grant,latencyMs:r.latencyMs,signal:r.controller.signal});
 }
 // Must be called by a supervised periodic owner check in an actual runtime.
 async function revalidate(){
  const owner=await read(),now=clock();
  prune(now);
  for(const [id,r] of rows){
   if(closed||!fresh(owner,now)||owner.epoch!==r.epoch){
    if(r.state==='reserved')rows.delete(id);else retire(r);
   }
  }
 }
 function requestStop(sessionId){
  const r=rows.get(sessionId);
  if(!r)return false;
  if(r.state==='reserved')rows.delete(sessionId);else retire(r);
  return true;
 }
 // Internal trusted worker lifecycle callback, NOT a peer-supplied proof.
 // Does not prove provider release; original ingress/hold guard owns that.
 function confirmWorkerClosed(sessionId){
  const r=rows.get(sessionId);
  if(!r||r.state==='reserved')return false;
  retire(r);rows.delete(sessionId);return true;
 }
 function close(){
  closed=true;
  for(const [id,r] of rows){if(r.state==='reserved')rows.delete(id);else retire(r)}
 }
 function stats(){
  prune(clock());
  const counts={reserved:0,active:0,retiring:0};
  for(const r of rows.values())counts[r.state]++;
  return {...counts,occupied:rows.size,closed};
 }
 function ownsSession(id,edge){const r=rows.get(id);return !!r&&r.edge===edge}
 async function confirmActiveSession(id,edge,epoch){
  const r=rows.get(id);
  if(closed||!r||r.state!=='active'||r.edge!==edge||r.epoch!==epoch)return false;
  const owner=await read(),now=clock();
  if(closed||rows.get(id)!==r||r.state!=='active')return false;
  if(!fresh(owner,now)||owner.epoch!==r.epoch||now>=r.expiresAt){retire(r);return false}
  return true;
 }
 return Object.freeze({reserve,start,revalidate,requestStop,confirmWorkerClosed,close,stats,ownsSession,confirmActiveSession});
}

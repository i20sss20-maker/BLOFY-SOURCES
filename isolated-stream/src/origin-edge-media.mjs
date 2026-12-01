import {timingSafeEqual} from 'node:crypto';
const PATH=/^\/internal\/v6\/edge-media\/([A-Za-z0-9_-]{1,128})$/;
const ENGINE=/^[a-z0-9][a-z0-9-]{0,47}$/;
const validId=id=>typeof id==='string'&&ENGINE.test(id);
const validSecret=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{32,128}$/.test(s);
function same(a,b){
 if(typeof a!=='string'||typeof b!=='string')return false;
 const x=Buffer.from(a),y=Buffer.from(b);
 return x.length===y.length&&timingSafeEqual(x,y);
}
const gone=(req,res)=>req.aborted||res.destroyed||res.writableEnded;
function reject(req,res,status,code){
 if(gone(req,res))return;
 if(res.headersSent){res.destroy();return}
 res.writeHead(status,{'content-type':'application/json','cache-control':'no-store',
  'referrer-policy':'no-referrer','x-content-type-options':'nosniff'});
 res.end(JSON.stringify({ok:false,code}));
}
// Mount only behind authenticated TLS. readOwner is a trusted central API
// adapter, never request input. resolveContent must be an authorized catalog
// lookup returning existing licensed metadata, never a URL supplied by edge.
export function createOriginEdgeMediaHandler({localOrigin,edgeSecrets,grants,readOwner,
 resolveContent,broker,clock=Date.now,pollMs=1000,ownerTimeoutMs=750,maxOwnerAgeMs=3000,
 maxSessions=64}={}){
 if(!validId(localOrigin)||!edgeSecrets||typeof edgeSecrets!=='object'||
    !grants||typeof grants.verify!=='function'||typeof readOwner!=='function'||
    typeof resolveContent!=='function'||typeof broker?.serveAuthorizedEdge!=='function'||
    typeof clock!=='function'||!Number.isInteger(pollMs)||pollMs<100||pollMs>2000||
    !Number.isInteger(ownerTimeoutMs)||ownerTimeoutMs<50||ownerTimeoutMs>2000||
    !Number.isInteger(maxOwnerAgeMs)||maxOwnerAgeMs<100||maxOwnerAgeMs>5000||
    !Number.isInteger(maxSessions)||maxSessions<1||maxSessions>512)
  throw Error('edge_media_config_invalid');
 const secrets=new Map(Object.entries(edgeSecrets));
 if(!secrets.size||secrets.size>15||[...secrets].some(([id,s])=>
    !validId(id)||id===localOrigin||!validSecret(s))||
    new Set(secrets.values()).size!==secrets.size)throw Error('edge_media_config_invalid');
 const sessions=new Set();
 let closed=false,ownerRead=null,timer=null,polling=false;
 const counts={accepted:0,authDenied:0,ownerDenied:0,revoked:0,capacityDenied:0};
 const fresh=(o,epoch)=>{const now=clock();return o?.mode==='active'&&
   o.engineId===localOrigin&&Number.isSafeInteger(o.epoch)&&o.epoch>0&&
   (epoch===undefined||o.epoch===epoch)&&Number.isSafeInteger(now)&&
   Number.isSafeInteger(o.observedAt)&&o.observedAt<=now&&now-o.observedAt<=maxOwnerAgeMs};
 // Coalesce central reads, bound time and abort the transport on timeout.
 function ownerSnapshot(){
  if(ownerRead)return ownerRead;
  const controller=new AbortController();
  let timeout;
  const work=Promise.resolve().then(()=>readOwner({signal:controller.signal})).catch(()=>null);
  const limit=new Promise(resolve=>{timeout=setTimeout(()=>{controller.abort();resolve(null)},ownerTimeoutMs)});
  ownerRead=Promise.race([work,limit]).finally(()=>{clearTimeout(timeout);ownerRead=null});
  return ownerRead;
 }
 function remove(s){
  sessions.delete(s);
  if(!sessions.size&&timer){clearInterval(timer);timer=null}
 }
 function revoke(s){
  if(!sessions.has(s))return;
  remove(s);counts.revoked++;
  s.res.destroy();
 }
 async function poll(){
  if(polling||closed||!sessions.size)return;
  polling=true;
  try{
   const owner=await ownerSnapshot();
   for(const s of sessions)if(s.epoch!==null&&!fresh(owner,s.epoch))revoke(s);
  }finally{polling=false}
 }
 function startPoll(){
  if(timer)return;
  timer=setInterval(()=>void poll(),pollMs);timer.unref?.();
 }
 async function handle(req,res){
  if(closed)return reject(req,res,503,'edge_media_closed');
  const match=PATH.exec(req.url||'');
  if(!match)return reject(req,res,404,'edge_media_not_found');
  if(req.method!=='GET')return reject(req,res,405,'edge_media_method');
  const edge=req.headers['x-blofy-edge-id'],credential=req.headers.authorization,
   grant=req.headers['x-blofy-edge-grant'],content=match[1];
  if(!validId(edge)||!secrets.has(edge)||!same(credential,'Bearer '+secrets.get(edge))||
     typeof grant!=='string'||grant.length>1024){
   counts.authDenied++;return reject(req,res,403,'edge_media_denied');
  }
  if(sessions.size>=maxSessions){counts.capacityDenied++;return reject(req,res,503,'edge_media_capacity')}
  const session={res,epoch:null};
  sessions.add(session);res.once('close',()=>remove(session));res.once('finish',()=>remove(session));
  try{
   const owner=await ownerSnapshot();
   if(gone(req,res)||closed||!sessions.has(session))return;
   const verified=fresh(owner)?grants.verify(grant,{owner,localOrigin,requestingEdge:edge,content}):null;
   if(!verified){counts.ownerDenied++;return reject(req,res,403,'edge_media_denied')}
   session.epoch=verified.epoch;startPoll();
   const row=await resolveContent(content,{edge,epoch:verified.epoch});
   if(gone(req,res)||closed||!sessions.has(session))return;
   // Fresh central ownership after potentially asynchronous catalog lookup.
   const current=await ownerSnapshot();
   if(gone(req,res)||closed||!sessions.has(session))return;
   if(!fresh(current,verified.epoch)||!grants.verify(grant,{owner:current,localOrigin,requestingEdge:edge,content})){
    counts.ownerDenied++;return reject(req,res,403,'edge_media_denied');
   }
   if(!row)return reject(req,res,404,'edge_media_content_unavailable');
   counts.accepted++;
   await broker.serveAuthorizedEdge(req,res,row);
  }catch{
   reject(req,res,503,'edge_media_unavailable');
  }
 }
 function close(){
  closed=true;for(const s of [...sessions])revoke(s);
  if(timer)clearInterval(timer);timer=null;
 }
 return Object.freeze({handle,close,stats:()=>({...counts,activeSessions:sessions.size,closed})});
}

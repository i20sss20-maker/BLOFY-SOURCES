import {createHmac,timingSafeEqual} from 'node:crypto';
import {assertPublicMediaUrl} from './relay-guard.mjs';
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const ID=/^[1-9][0-9]{0,19}$/;
const CONTENT=/^[a-f0-9]{64}$/;
const validSecret=s=>typeof s==='string'&&/^[A-Za-z0-9_-]{32,128}$/.test(s);
const equal=(a,b)=>{if(typeof a!=='string'||typeof b!=='string')return false;
 const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y)};
const mac=(key,parts)=>createHmac('sha256',key).update(JSON.stringify(parts)).digest('hex');
const reply=(res,status,body)=>{if(res.destroyed||res.writableEnded)return;
 res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
 res.end(JSON.stringify(body))};
// Gateway-only viewer capability, not an Xtream customer credential.
// The gateway must complete subscriber/catalog/rights checks before issuing.
export function v6ViewerAuthorized(req,content,{key,edge,clock=Date.now}){
 if(!validSecret(key)||!['hostbrr','linode'].includes(edge)||!CONTENT.test(content))return false;
 const raw=req.headers['x-blofy-v6-viewer'];
 if(typeof raw!=='string'||raw.length>100)return false;
 const m=/^([0-9]{1,16})\.([a-f0-9]{64})$/.exec(raw);
 if(!m)return false;
 const expires=Number(m[1]),now=clock();
 return Number.isSafeInteger(expires)&&Number.isSafeInteger(now)&&expires>now&&
  expires-now<=30000&&equal(m[2],mac(key,['blofy-v6-viewer',edge,content,expires]));
}
// Volatile origin-only mapping. Does not fetch media, and never returns URLs.
// A new mapping may only be registered by the trusted authenticated gateway.
export function createV6CatalogRegistry({gatewaySecret,mappingKey,localEngine,readOwner,
 lookup,clock=Date.now,maxEntries=4096,ttlMs=60000,bodyTimeoutMs=2000}={}){
 if(!validSecret(gatewaySecret)||!validSecret(mappingKey)||gatewaySecret===mappingKey||
  !['hostbrr','linode'].includes(localEngine)||typeof readOwner!=='function'||
  !Number.isInteger(bodyTimeoutMs)||bodyTimeoutMs<100||bodyTimeoutMs>5000||
  !Number.isInteger(maxEntries)||maxEntries<1||maxEntries>16384||
  !Number.isInteger(ttlMs)||ttlMs<30000||ttlMs>120000)throw Error('v6_catalog_config_invalid');
 const rows=new Map();let pending=0,closed=false;
 const prune=()=>{const now=clock();for(const [id,row] of rows)if(row.expiresAt<=now)rows.delete(id)};
 async function register(req,res){
  if(closed)return reply(res,503,{ok:false});
  if(req.method!=='POST')return reply(res,405,{ok:false});
  if(!equal(req.headers.authorization,'Bearer '+gatewaySecret))return reply(res,403,{ok:false});
  if(pending>=32)return reply(res,503,{ok:false});
  pending++;
  let bodyTimer=setTimeout(()=>req.destroy(),bodyTimeoutMs);bodyTimer.unref?.();
  try{
   if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))return reply(res,415,{ok:false});
   let size=0;const parts=[];
   for await(const chunk of req){size+=chunk.length;if(size>4096){req.destroy();return}parts.push(chunk)}
   clearTimeout(bodyTimer);bodyTimer=null;
   const data=JSON.parse(Buffer.concat(parts).toString('utf8'));
   if(!UUID.test(data?.licensedSourceId||'')||typeof data.gatewayId!=='string'||!ID.test(data.gatewayId)||
    typeof data.sourceUrl!=='string'||!Number.isSafeInteger(data.providerMaxConcurrentFeeds)||
    data.providerMaxConcurrentFeeds<1||data.providerMaxConcurrentFeeds>64||
    !Number.isSafeInteger(data.epoch)||data.epoch<1||
    typeof data.approvedProviderRedirect!=='boolean')return reply(res,400,{ok:false});
   const url=await assertPublicMediaUrl(data.sourceUrl,{lookup});
   const owner=await readOwner();
   if(closed||req.aborted||res.destroyed||!owner||owner.engineId!==localEngine||
    owner.mode!=='active'||owner.epoch!==data.epoch)return reply(res,503,{ok:false});
   prune();
   // The authoritative epoch is monotonic; remove obsolete mappings before
   // capacity admission and never reuse a private viewer capability.
   for(const [id,row] of rows)if(row.epoch!==owner.epoch)rows.delete(id);
   // Include canonical upstream identity; changed mappings do not silently
   // splice streams. HMAC prevents exposed IDs from revealing credentials.
   const scope=data.licensedSourceId.toLowerCase();
   const content=mac(mappingKey,['blofy-v6-content',scope,data.gatewayId,url.href,owner.epoch]);
   if(!rows.has(content)&&rows.size>=maxEntries)return reply(res,503,{ok:false});
   const old=rows.get(content);
   const quota=old?.epoch===data.epoch?Math.min(old.providerMaxConcurrentFeeds,data.providerMaxConcurrentFeeds):data.providerMaxConcurrentFeeds;
   const redirect=old?.epoch===data.epoch?old.approvedProviderRedirect&&data.approvedProviderRedirect:data.approvedProviderRedirect;
   rows.set(content,{sourceUrl:url.href,licensedSourceId:scope,providerMaxConcurrentFeeds:quota,
    approvedProviderRedirect:redirect,epoch:data.epoch,expiresAt:clock()+ttlMs});
   return reply(res,201,{ok:true,content,epoch:data.epoch});
  }catch{return reply(res,400,{ok:false})}finally{clearTimeout(bodyTimer);pending--}
 }
 function resolveContent(content,{epoch}={}){
  const row=rows.get(content);
  if(closed||!row||row.expiresAt<=clock()||row.epoch!==epoch)return null;
  const {sourceUrl,licensedSourceId,providerMaxConcurrentFeeds,approvedProviderRedirect}=row;
  return {sourceUrl,licensedSourceId,providerMaxConcurrentFeeds,approvedProviderRedirect};
 }
 function close(){closed=true;rows.clear()}
 return Object.freeze({register,resolveContent,close,stats:()=>({entries:rows.size,pending,closed})});
}

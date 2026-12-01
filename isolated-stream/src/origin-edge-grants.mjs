import {createHmac,timingSafeEqual} from 'node:crypto';

// Internal V6 origin/edge grant contract, not a customer ticket or provider URL.
// The caller must obtain the owner snapshot from the authenticated central
// authority; a self-reported engine status is not ownership evidence.
const ENGINE=/^[a-z0-9][a-z0-9-]{0,47}$/;
const CONTENT=/^[A-Za-z0-9_-]{1,128}$/;
const MAX_TOKEN=1024;
const fields=['v','origin','edge','epoch','content','issuedAt','expiresAt'];
const domain='blofy:v6:edge-media:';
function validEngine(v){return typeof v==='string'&&ENGINE.test(v)}
function validContent(v){return typeof v==='string'&&CONTENT.test(v)}
function int(v){return Number.isSafeInteger(v)&&v>=0}
function validOwner(owner,now,maxAgeMs){
 return owner?.mode==='active'&&validEngine(owner.engineId)&&
  int(owner.epoch)&&owner.epoch>0&&int(owner.observedAt)&&
  owner.observedAt<=now&&now-owner.observedAt<=maxAgeMs;
}
function validGrant(g){
 return g&&Object.keys(g).length===fields.length&&fields.every(f=>Object.hasOwn(g,f))&&
  g.v===1&&validEngine(g.origin)&&validEngine(g.edge)&&g.origin!==g.edge&&
  int(g.epoch)&&g.epoch>0&&validContent(g.content)&&int(g.issuedAt)&&
  int(g.expiresAt)&&g.expiresAt>g.issuedAt;
}
function parse64(s){
 if(typeof s!=='string'||!/^[A-Za-z0-9_-]+$/.test(s))return null;
 const b=Buffer.from(s,'base64url');
 return b.toString('base64url')===s?b:null;
}
export function createOriginEdgeGrants({secret,engines,clock=Date.now,
 maxAgeMs=3000,ttlMs=10000}={}){
 if(!Buffer.isBuffer(secret)||secret.length<32||secret.length>128||
    !Array.isArray(engines)||engines.length<2||engines.length>16||
    engines.some(id=>!validEngine(id))||new Set(engines).size!==engines.length||
    typeof clock!=='function'||!int(maxAgeMs)||maxAgeMs<100||maxAgeMs>5000||
    !int(ttlMs)||ttlMs<100||ttlMs>15000)throw Error('edge_grant_config_invalid');
 const key=Buffer.from(secret),allowed=new Set(engines);
 const mac=s=>createHmac('sha256',key).update(domain+s).digest();
 function issue({owner,edge,content}={}){
  const now=clock();
  if(!int(now)||!int(now+ttlMs)||!validOwner(owner,now,maxAgeMs)||
     !allowed.has(owner.engineId)||!allowed.has(edge)||
     owner.engineId===edge||!validContent(content))return null;
  const g={v:1,origin:owner.engineId,edge,epoch:owner.epoch,content,
   issuedAt:now,expiresAt:now+ttlMs};
  const data=Buffer.from(JSON.stringify(g)).toString('base64url');
  return data+'.'+mac(data).toString('base64url');
 }
 function verify(token,{owner,localOrigin,requestingEdge,content}={}){
  const now=clock();
  if(!int(now)||!validOwner(owner,now,maxAgeMs)||owner.engineId!==localOrigin||
     !allowed.has(localOrigin)||!allowed.has(requestingEdge)||
     localOrigin===requestingEdge||!validContent(content)||
     typeof token!=='string'||token.length>MAX_TOKEN)return null;
  const parts=token.split('.');
  if(parts.length!==2)return null;
  const [data,signature]=parts,raw=parse64(data),sig=parse64(signature);
  if(!raw||!sig||sig.length!==32||!timingSafeEqual(mac(data),sig))return null;
  let g;
  try{g=JSON.parse(raw.toString('utf8'))}catch{return null}
  if(!validGrant(g)||g.origin!==localOrigin||g.edge!==requestingEdge||
     g.epoch!==owner.epoch||g.content!==content||g.issuedAt>now||
     g.expiresAt<=now||g.expiresAt-g.issuedAt>ttlMs)return null;
  return Object.freeze({origin:g.origin,edge:g.edge,epoch:g.epoch,content:g.content,
   expiresAt:g.expiresAt});
 }
 return Object.freeze({issue,verify});
}

// Read-only adapter for the existing authenticated portal fence endpoint.
// Never use this snapshot as an upstream ingress hold or provider release proof.
const PORTAL='https://blofy-activation-portal-production.up.railway.app';
const ids=new Set(['hostbrr','linode']);
export function createV6OwnerReader({token,fetchImpl=fetch,clock=Date.now,maxAgeMs=3000}={}){
 if(typeof token!=='string'||token.length<32||token.length>256||
    typeof fetchImpl!=='function'||typeof clock!=='function'||
    !Number.isSafeInteger(maxAgeMs)||maxAgeMs<100||maxAgeMs>5000)
  throw Error('v6_owner_reader_invalid');
 return async function readOwner({signal}={}){
  try{
   const timeout=AbortSignal.timeout(1500);
   const combined=signal?AbortSignal.any([signal,timeout]):timeout;
   const r=await fetchImpl(PORTAL+'/internal/legacy-ingress',{
    method:'GET',redirect:'error',cache:'no-store',signal:combined,
    headers:{authorization:'Bearer '+token,'x-blofy-v6-owner':'1',accept:'application/json'}});
   if(r.status!==200||!r.body){void r.body?.cancel().catch(()=>{});return null}
   const reader=r.body.getReader();let total=0;const chunks=[];
   try{
    for(;;){const part=await reader.read();if(part.done)break;
     total+=part.value.byteLength;if(total>512)return null;chunks.push(Buffer.from(part.value))}
   }finally{void reader.cancel().catch(()=>{});try{reader.releaseLock()}catch{}}
   const body=JSON.parse(Buffer.concat(chunks).toString('utf8')),now=clock();
   if(combined.aborted||body?.ok!==true||body.mode!=='active'||!ids.has(body.engineId)||
      !Number.isSafeInteger(body.epoch)||body.epoch<1||
      !Number.isSafeInteger(body.observedAt)||!Number.isSafeInteger(now)||
      body.observedAt>now||now-body.observedAt>maxAgeMs||
      Object.keys(body).sort().join(',')!=='engineId,epoch,mode,observedAt,ok')return null;
   return Object.freeze({mode:'active',engineId:body.engineId,epoch:body.epoch,observedAt:body.observedAt});
  }catch{return null}
 };
}

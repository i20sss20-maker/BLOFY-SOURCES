// V6.4 safe transport selection before media admission.
// No automatic retry of a possibly admitted SRT session. A failed request
// may have opened a source, so retry only after a trusted, fresh owner
// proof AND explicit closure/release proof from the existing authority.
const validOwner=(o,now)=>o?.mode==='active'&&['hostbrr','linode'].includes(o.engineId)&&
 Number.isSafeInteger(o.epoch)&&o.epoch>0&&Number.isSafeInteger(o.observedAt)&&
 o.observedAt<=now&&now-o.observedAt<=3000;
export function createTransportRecovery({srtFetch,httpsFetch,readOwner,readReleaseProof,
 clock=Date.now,enabled=false,cooldownMs=15000}={}){
 if(typeof httpsFetch!=='function'||typeof clock!=='function'||
  !Number.isInteger(cooldownMs)||cooldownMs<1000||cooldownMs>60000||
  enabled&&(typeof srtFetch!=='function'||typeof readOwner!=='function'))
  throw Error('v6_recovery_config');
 let blockedUntil=0;
 const counts={https:0,srt:0,srtFailures:0,fallbacks:0,denied:0};
 function https(url,opts){counts.https++;return httpsFetch(url,opts)}
 async function fetchMedia(url,opts={}){
  if(!enabled)return https(url,opts);
  if(opts.signal?.aborted)throw Error('v6_transport_aborted');
  // Cooldown does not itself prove release. Without proof, only the current
  // SRT request may proceed after cooldown; HTTPS is not silently selected.
  if(clock()<blockedUntil){counts.denied++;throw Error('v6_transport_cooldown')}
  const before=await readOwner({signal:opts.signal});
  if(!validOwner(before,clock())||opts.signal?.aborted)throw Error('v6_transport_owner_unknown');
  const identity=Object.freeze({engineId:before.engineId,epoch:before.epoch});
  counts.srt++;
  try{return await srtFetch(url,opts)}
  catch{
   counts.srtFailures++;blockedUntil=clock()+cooldownMs;
   if(opts.signal?.aborted||typeof readReleaseProof!=='function')throw Error('v6_transport_release_unknown');
   const proof=await readReleaseProof({url,identity,signal:opts.signal});
   const now=clock();
   if(proof?.authoritative!==true||proof.scope!=='exact_transport_and_source_admission'||
    proof.engineId!==identity.engineId||proof.epoch!==identity.epoch||
    proof.nativeClosed!==true||proof.sourceAdmissionReleased!==true||
    !Number.isSafeInteger(proof.observedAt)||proof.observedAt>now||now-proof.observedAt>3000)
    throw Error('v6_transport_release_unknown');
   const after=await readOwner({signal:opts.signal});
   if(!validOwner(after,clock())||after.engineId!==identity.engineId||after.epoch!==identity.epoch||
    opts.signal?.aborted||clock()-proof.observedAt>3000)throw Error('v6_transport_owner_changed');
   counts.fallbacks++;
   return https(url,opts);
  }
 }
 return Object.freeze({fetchMedia,stats:()=>({...counts,enabled,cooldownActive:clock()<blockedUntil})});
}

// Conservative transport profile, no network operations or credentials.
export function srtTransportProfile({rttMs,jitterMs=0,lossPercent=0}={}){
 if(!Number.isFinite(rttMs)||rttMs<0||rttMs>1000||
  !Number.isFinite(jitterMs)||jitterMs<0||jitterMs>500||
  !Number.isFinite(lossPercent)||lossPercent<0||lossPercent>100)
  throw Error('srt_profile_invalid');
 // Initial engineering policy, not a measured SLA or automatic cutover.
 const latencyMs=Math.min(2000,Math.max(120,Math.ceil((4*rttMs+2*jitterMs)/20)*20));
 return Object.freeze({latencyMs,latencyUs:latencyMs*1000,payloadBytes:1316,
  encryptionKeyBytes:32,enforcedEncryption:true,eligible:rttMs<=400&&lossPercent<=5,
  autoCutover:false,httpsFallbackRequiresAuthorization:true});
}

import {createSrtNetworkPolicy} from './srt-network-policy.mjs';
const ORIGINS=Object.freeze({hostbrr:'https://media2.blofyplayer.com',linode:'https://media.blofyplayer.com'});
const flags=['BLOFY_RELAY_ENGINE_OWNERSHIP','BLOFY_RELAY_INGRESS_FENCE','BLOFY_RELAY_INGRESS_HOLDS','BLOFY_RELAY_RUNTIME_LEASE','BLOFY_STREAM_SHARED_LIVE_ENABLED'];
// Disabled by default. Configuration alone never grants source ownership;
// central fencing, runtime lease and durable holds remain mandatory.
export function readV6RuntimeConfig(env=process.env){
 if(env.BLOFY_V6_ORIGIN_EDGE_ENABLED!=='1')return null;
 const localEngine=env.BLOFY_V6_ENGINE_ID;
 if(!Object.hasOwn(ORIGINS,localEngine)||!flags.every(k=>env[k]==='1')||
  !String(env.BLOFY_RELAY_CLEANUP_JOURNAL_DIR||'').startsWith('/'))throw Error('v6_runtime_prerequisites');
 const peer=localEngine==='hostbrr'?'linode':'hostbrr';
 const incomingPeerSecret=env.BLOFY_V6_INCOMING_PEER_SECRET;
 const outgoingPeerSecret=env.BLOFY_V6_OUTGOING_PEER_SECRET;
 const ownerToken=env.BLOFY_RELAY_ENGINE_HOLD_TOKEN;
 const gatewaySecret=env.BLOFY_V6_GATEWAY_REGISTRY_TOKEN;
 const mappingKey=env.BLOFY_V6_MAPPING_KEY;
 const viewerKey=env[localEngine==='hostbrr'?'BLOFY_V6_HOSTBRR_VIEWER_KEY':'BLOFY_V6_LINODE_VIEWER_KEY'];
 const grant=env.BLOFY_V6_PEER_GRANT_KEY_HEX,relayToken=env.BLOFY_STREAM_RELAY_SHARED_TOKEN;
 const values=[incomingPeerSecret,outgoingPeerSecret,ownerToken,gatewaySecret,mappingKey,viewerKey,relayToken];
 if(values.some(s=>typeof s!=='string'||!/^[A-Za-z0-9_-]{32,128}$/.test(s))||
  new Set(values).size!==values.length||typeof grant!=='string'||!/^[a-f0-9]{64}$/.test(grant)||
  values.includes(grant)||values.some(s=>Buffer.from(s).equals(Buffer.from(grant,'hex'))))
  throw Error('v6_runtime_credentials_invalid');
 let srtPilot=null;
 if(env.BLOFY_V6_SRT_PILOT==='1'){
  // This is an explicit, separately reviewed host pilot, never the default.
  if(env.BLOFY_V6_SRT_NETWORK_ACL_REVIEWED!=='1'||env.BLOFY_V6_TS_TRANSPORT_INTEGRITY!=='1'||
   env.BLOFY_V6_SRT_BINARY!=='/usr/local/bin/blofy-srt-pipe')throw Error('v6_srt_pilot_prerequisites');
  const decimal=(key,min,max)=>{
   const raw=String(env[key]??'');
   if(!/^[0-9]{1,5}$/.test(raw)||Number(raw)<min||Number(raw)>max)throw Error('v6_srt_pilot_config');
   return Number(raw);
  };
  const network={localAddress:env.BLOFY_V6_SRT_LOCAL_IPV4,peerAddress:env.BLOFY_V6_SRT_PEER_IPV4,
   minPort:decimal('BLOFY_V6_SRT_MIN_PORT',1024,65535),maxPort:decimal('BLOFY_V6_SRT_MAX_PORT',1024,65535)};
  const policy=createSrtNetworkPolicy(network);
  const maxSessions=decimal('BLOFY_V6_SRT_MAX_SESSIONS',1,32);
  if(maxSessions>policy.stats().capacity)throw Error('v6_srt_pilot_config');
  const port=decimal('PORT',1,65535);
  srtPilot={binary:env.BLOFY_V6_SRT_BINARY,localOriginBase:'http://127.0.0.1:'+port,
   network,maxSessions,latencyMs:decimal('BLOFY_V6_SRT_LATENCY_MS',120,2000)};
 }
 return {localEngine,peerBase:ORIGINS[peer],incomingPeerSecret,outgoingPeerSecret,
  ownerToken,grantKey:Buffer.from(grant,'hex'),gatewayCatalog:{gatewaySecret,mappingKey,viewerKey},
  srtPilot,edgeOptions:{transportIntegrity:env.BLOFY_V6_TS_TRANSPORT_INTEGRITY==='1'}};
}

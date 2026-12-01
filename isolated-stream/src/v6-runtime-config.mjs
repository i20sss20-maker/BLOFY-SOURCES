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
 return {localEngine,peerBase:ORIGINS[peer],incomingPeerSecret,outgoingPeerSecret,
  ownerToken,grantKey:Buffer.from(grant,'hex'),gatewayCatalog:{gatewaySecret,mappingKey,viewerKey},
  edgeOptions:{transportIntegrity:env.BLOFY_V6_TS_TRANSPORT_INTEGRITY==='1'}};
}

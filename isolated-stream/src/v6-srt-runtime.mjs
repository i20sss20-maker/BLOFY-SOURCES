import {isAbsolute} from 'node:path';
import {createSrtNetworkPolicy} from './srt-network-policy.mjs';
import {createSrtSessionRegistry} from './srt-session-registry.mjs';
import {createSrtWorkerSupervisor} from './srt-worker-supervisor.mjs';
import {createAuthorizedSrtSender} from './srt-authorized-sender.mjs';
import {createSrtNegotiationHandler} from './srt-negotiation-handler.mjs';
import {createSrtNegotiationClient} from './srt-negotiation-client.mjs';
import {createSrtEdgeFetch} from './srt-edge-fetch.mjs';
// Explicit pilot composition; cross-host policy must be operator supplied.
// This is not a production cross-host rollout or automatic fallback.
export function createV6SrtRuntime({localEngine,peer,peerBase,incomingPeerSecret,outgoingPeerSecret,
 grants,readOwner,binary,localOriginBase,negotiationFetch=fetch,localFetch=fetch,clock=Date.now,
 latencyMs=400,maxSessions=16,network=null}={}){
 if(!['hostbrr','linode'].includes(localEngine)||!['hostbrr','linode'].includes(peer)||peer===localEngine||
  typeof binary!=='string'||!isAbsolute(binary)||!Number.isInteger(maxSessions)||maxSessions<1||maxSessions>32)
  throw Error('v6_srt_runtime_config');
 const local=new URL(localOriginBase);
 if(local.protocol!=='http:'||local.hostname!=='127.0.0.1'||!local.port||local.href!==local.origin+'/')
  throw Error('v6_srt_runtime_config');
 const registry=createSrtSessionRegistry({localOrigin:localEngine,grants,readOwner,clock,maxSessions});
 const senders=new Map();
 const policy=network===null?null:createSrtNetworkPolicy(network);
 const supervisor=createSrtWorkerSupervisor({registry,createWorker:session=>{
  const port=policy?.reserve(session.sessionId);
  if(policy&&!port)throw Error('srt_port_capacity');
  const worker=createAuthorizedSrtSender({session,binary,originBase:local.origin,
   peerSecret:incomingPeerSecret,grant:session.grant,fetchImpl:localFetch,
   network:policy?{...policy.addresses,port}:undefined});
  senders.set(session.sessionId,worker);
  void worker.completed.then(()=>{senders.delete(session.sessionId);policy?.release(session.sessionId)},()=>{});
  return worker;
 }});
 const negotiation=createSrtNegotiationHandler({edge:peer,peerSecret:incomingPeerSecret,registry,supervisor,
  getBound:id=>senders.get(id)?.bound??null});
 const negotiate=createSrtNegotiationClient({originBase:peerBase,localEdge:localEngine,
  peerSecret:outgoingPeerSecret,latencyMs,fetchImpl:negotiationFetch,clock});
 const edgeFetch=createSrtEdgeFetch({binary,originBase:peerBase,negotiate,network:policy?{...policy.addresses,minPort:policy.minPort,maxPort:policy.maxPort}:undefined});
 return Object.freeze({handle:negotiation.handle,edgeFetch,close:negotiation.close,
  stats:()=>({mode:policy?'restricted_network_pilot':'local_pilot',negotiation:negotiation.stats(),supervisor:supervisor.stats(),
   automaticFallback:false})});
}

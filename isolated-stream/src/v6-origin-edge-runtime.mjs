import {createOriginEdgeGrants} from './origin-edge-grants.mjs';
import {createOriginEdgeMediaHandler} from './origin-edge-media.mjs';
import {createEdgeDistributor} from './edge-distributor.mjs';
import {createV6OwnerReader} from './v6-owner-reader.mjs';
import {createV6CatalogRegistry,v6ViewerAuthorized} from './v6-gateway-catalog.mjs';
import {createV6SrtRuntime} from './v6-srt-runtime.mjs';
import {createTransportRecovery} from './v6-transport-recovery.mjs';
const MEDIA=/^\/internal\/v6\/edge-media\/([A-Za-z0-9_-]{1,128})$/;
const VIEW=/^\/internal\/v6\/viewer\/([A-Za-z0-9_-]{1,128})$/;
const engines=['hostbrr','linode'];
// Explicit opt-in composition. Production must supply trusted subscriber
// authorization, stable catalog mapping, dedicated keys and TLS configuration.
// Never derive a source URL, ownership snapshot or peer from viewer input.
export function createV6OriginEdgeRuntime({localEngine,peerBase,incomingPeerSecret,
 outgoingPeerSecret,grantKey,ownerToken,authorizeViewer,resolveContent,broker,
 ownerFetch=fetch,edgeFetch=fetch,clock=Date.now,originOptions={},edgeOptions={},gatewayCatalog=null,srtPilot=null}={}){
 if(!engines.includes(localEngine)||(!gatewayCatalog&&(typeof authorizeViewer!=='function'||
  typeof resolveContent!=='function'))||typeof broker?.serveAuthorizedEdge!=='function'||
  incomingPeerSecret===outgoingPeerSecret||incomingPeerSecret===ownerToken||
  outgoingPeerSecret===ownerToken||typeof incomingPeerSecret!=='string'||
  typeof outgoingPeerSecret!=='string'||!Buffer.isBuffer(grantKey)||
  [incomingPeerSecret,outgoingPeerSecret,ownerToken].some(s=>typeof s==='string'&&
   grantKey.equals(Buffer.from(s))))throw Error('v6_runtime_config_invalid');
 const peer=engines.find(x=>x!==localEngine);
 const readOwner=createV6OwnerReader({token:ownerToken,fetchImpl:ownerFetch,clock});
 const grants=createOriginEdgeGrants({secret:grantKey,engines,clock});
 if(gatewayCatalog){
  const secrets=[incomingPeerSecret,outgoingPeerSecret,ownerToken,gatewayCatalog.gatewaySecret,gatewayCatalog.mappingKey,gatewayCatalog.viewerKey];
  if(new Set(secrets).size!==secrets.length||secrets.some(s=>typeof s!=='string'||grantKey.equals(Buffer.from(s)))||
     !/^[A-Za-z0-9_-]{32,128}$/.test(gatewayCatalog.viewerKey||''))throw Error('v6_runtime_config_invalid');
 }
 const registry=gatewayCatalog?createV6CatalogRegistry({...gatewayCatalog,localEngine,readOwner,clock}):null;
 if(registry){resolveContent=registry.resolveContent;authorizeViewer=(req,content)=>v6ViewerAuthorized(req,content,{key:gatewayCatalog.viewerKey,edge:localEngine,clock});}
 const origin=createOriginEdgeMediaHandler({...originOptions,localOrigin:localEngine,
  edgeSecrets:{[peer]:incomingPeerSecret},grants,readOwner,resolveContent,broker,clock});
 const srt=srtPilot===null?null:createV6SrtRuntime({...srtPilot,localEngine,peer,peerBase,
  incomingPeerSecret,outgoingPeerSecret,grants,readOwner,clock});
 const recovery=srt?createTransportRecovery({enabled:true,srtFetch:srt.edgeFetch,httpsFetch:edgeFetch,readOwner,clock}):null;
 const edge=createEdgeDistributor({...edgeOptions,localEdge:localEngine,
  origins:{[peer]:{base:peerBase,secret:outgoingPeerSecret}},authorizeViewer,fetchImpl:recovery?recovery.fetchMedia:edgeFetch,
  getRoute:async(content,{signal}={})=>{
   const owner=await readOwner({signal});
   if(!owner||signal?.aborted||owner.engineId!==peer)return null;
   const grant=grants.issue({owner,edge:localEngine,content});
   return grant?{origin:peer,epoch:owner.epoch,grant}:null;
  }});
 let closed=false;
 function handle(req,res){
  const raw=req.url||'';
  if(!raw.startsWith('/internal/v6/'))return false;
  if(registry&&!closed&&raw==='/internal/v6/catalog-register'){void registry.register(req,res);return true;}
  if(srt&&!closed&&/^\/internal\/v6\/srt-session\//.test(raw)){
   void srt.handle(req,res).then(handled=>{if(!handled&&!res.writableEnded){res.writeHead(404);res.end()}}).catch(()=>res.destroy());return true;
  }
  const media=MEDIA.exec(raw),viewer=VIEW.exec(raw);
  if(closed||(!media&&!viewer)){
   res.writeHead(closed?503:404,{'cache-control':'no-store'});res.end();return true;
  }
  // Origin handler checks both peer identity and current owner. Edge handler
  // requires per-viewer authorization even for already shared channels.
  const work=media?origin.handle(req,res):edge.handle(req,res,viewer[1]);
  void work.catch(()=>{if(res.destroyed||res.writableEnded)return;
   if(res.headersSent)res.destroy();else{res.writeHead(503,{'cache-control':'no-store'});res.end()}});
  return true;
 }
 function close(){if(closed)return;closed=true;edge.close();srt?.close();origin.close();registry?.close()}
 return Object.freeze({handle,close,stats:()=>({localEngine,closed,origin:origin.stats(),edge:edge.stats(),srt:srt?.stats()??null,recovery:recovery?.stats()??null})});
}

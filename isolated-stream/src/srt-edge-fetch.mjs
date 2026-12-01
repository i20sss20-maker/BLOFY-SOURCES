import {Readable} from 'node:stream';
import {createSrtPipeWorker} from './srt-pipe-worker.mjs';
// Internal edge fetch adapter. Negotiation is injected by a trusted control
// plane; production TLS negotiation and cross-host sockets are NOT mounted.
// No fallback after partial delivery and no direct provider access.
export function createSrtEdgeFetch({binary,originBase,negotiate,network={}}={}){
 const origin=new URL(originBase);
 if(origin.protocol!=='https:'||origin.href!==origin.origin+'/'||
  typeof negotiate!=='function')throw Error('srt_edge_config_invalid');
 return async function edgeFetch(url,options={}){
  const u=new URL(url),match=/^\/internal\/v6\/edge-media\/([A-Za-z0-9_-]{1,128})$/.exec(u.pathname);
  if(u.origin!==origin.origin||u.search||u.hash||u.username||u.password||!match||
   options.method!=='GET'||options.redirect!=='error'||options.signal?.aborted)
   throw Error('srt_edge_request_invalid');
  const signal=options.signal;
  const session=await negotiate({content:match[1],headers:options.headers,signal});
  if(!session||typeof session.stop!=='function')throw Error('srt_edge_negotiation_denied');
  let worker,stopped=false;
  const stop=()=>{
   if(stopped)return;stopped=true;
   signal?.removeEventListener('abort',stop);
   worker?.stop();
   try{Promise.resolve(session.stop()).catch(()=>{})}catch{}
  };
  try{
   if(signal?.aborted)throw Error('srt_edge_aborted');
   if(network.minPort!==undefined&&(session.port<network.minPort||session.port>network.maxPort))throw Error('srt_edge_port_denied');
   signal?.addEventListener('abort',stop,{once:true});
   worker=createSrtPipeWorker({binary,mode:'receive',port:session.port,
    latencyMs:session.latencyMs,passphrase:session.passphrase,signal,
    localAddress:network.localAddress,peerAddress:network.peerAddress});
   if(!await worker.ready||signal?.aborted)throw Error('srt_edge_not_ready');
   // Receiver output is a backpressured Web stream; cancellation closes
   // both receiver and negotiated sender. Never expose session secrets.
   const reader=Readable.toWeb(worker.output).getReader();
   const body=new ReadableStream({
    async pull(controller){
     try{const part=await reader.read();if(part.done){stop();controller.close()}
      else controller.enqueue(part.value)}
     catch{stop();controller.error(Error('srt_edge_read_failed'))}
    },
    async cancel(){stop();try{await reader.cancel()}catch{}}
   });
   void worker.completed.then(stop);
   return new Response(body,{status:200,headers:{'content-type':'video/mp2t','cache-control':'no-store'}});
  }catch{stop();throw Error('srt_edge_unavailable')}
 };
}

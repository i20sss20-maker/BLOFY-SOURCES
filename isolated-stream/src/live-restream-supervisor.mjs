// Real operator-scoped live restream supervisor. Sources resolve through the
// authoritative, authenticated BLOFY PLAYER bridge; no operator-supplied URLs,
// no subscriber migration, no exposed Xtream passwords. MAX 3 live paths.
// MediaMTX + FFmpeg start only when an authorized operator opens the HLS path.
import {randomBytes} from 'node:crypto';
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {assertPublicMediaUrl} from './relay-guard.mjs';
import {verifyRestreamSmoke} from './restream-smoke.mjs';
import {createTsAudioInspector} from './ts-audio-inspector.mjs';
import {createPassiveTsRecorder} from './passive-ts-recorder.mjs';
import {validateSalehOriginSource,salehOriginReadiness} from './saleh-origin-policy.mjs';
import {readWithMediaDeadline,nextOperatorSourcePreference} from './operator-media-resilience.mjs';

const MTX='http://blofy-stream-media.railway.internal:9997';
const HLS='http://blofy-stream-media.railway.internal:8888';
const MTX_STANDBY='http://blofy-stream-media-standby.railway.internal:9997';
const HLS_STANDBY='http://blofy-stream-media-standby.railway.internal:8888';
const API_ORIGINS={primary:MTX,standby:MTX_STANDBY};
const HLS_ORIGINS={primary:HLS,standby:HLS_STANDBY};
const INTERNAL='http://blofy-stream-api.railway.internal:3000';
const MAX_PATHS=3,MAX_IDLE_MS=20*60*1000;
// Reader capacity is per shared MediaMTX path, not per upstream connection.
// Keep the number of distinct upstream paths bounded separately.
const MAX_SHARED_READERS=256;
const ID=/^live-[0-9a-f]{12}$/;
const TICKET=/^[0-9a-f]{48}$/;
const USERNAME='blofy-control';
const safe=(body,status=200)=>({status,body});
const err=code=>Object.assign(new Error(code),{code});
const classify=e=>[
  'restream_provider_not_found','restream_provider_denied','restream_provider_unavailable',
  'restream_invalid_upstream','restream_invalid_media','restream_first_byte_timeout',
  'restream_busy','restream_hls_unavailable','restream_provider_stalled','restream_provider_redirect_denied',
  'restream_control_unavailable','restream_control_denied','restream_path_not_found'
].includes(e?.code)?e.code:'restream_internal_error';
const response=(res,status,payload)=>{
  const bytes=Buffer.from(JSON.stringify(payload));
  res.writeHead(status,{'content-type':'application/json','cache-control':'no-store',
    'x-content-type-options':'nosniff','content-length':bytes.length});
  res.end(bytes);
};
function optsAuth(secret){
  if(typeof secret!=='string'||secret.length<32)return null;
  return 'Basic '+Buffer.from(USERNAME+':'+secret).toString('base64');
}
async function readBoundedJson(reply,max=8192){
  const size=Number(reply.headers?.get?.('content-length')||0);
  if(size>max)throw err('restream_control_unavailable');
  const raw=await reply.text();
  if(Buffer.byteLength(raw)>max)throw err('restream_control_unavailable');
  try{return raw?JSON.parse(raw):null}catch{throw err('restream_control_unavailable')}
}
function safePath(p){
  return typeof p==='string'&&ID.test(p);
}
function safeFile(p){
  // Internal HLS resources only, with no traversal, query-based origin, or
  // cross-origin URL injection into the browser or MediaMTX backend.
  return typeof p==='string'&&p.length<=175&&/^[a-zA-Z0-9_.-]+$/.test(p)&&
    !p.includes('..')&&/\.(?:m3u8|ts|mp4|m4s|aac|vtt)$/.test(p);
}
function buildCommand(name,ticket,{httpEofReconnect=false,audioMode='copy',fastStart=false,internalOrigin=INTERNAL}={}){
  if(!safePath(name)||!TICKET.test(ticket))throw err('restream_invalid_path');
  if(!['copy','aac'].includes(audioMode))throw err('restream_audio_mode_invalid');
  // ALL interpolated values are strictly hex. No provider URL is added to
  // the FFmpeg shell command or to MediaMTX's public HLS path.
  // The single private HTTP feed may return clean EOF after a finite
  // provider TS session. FFmpeg does not treat that as reconnect-worthy
  // without reconnect_at_eof. The experimental mode never reconnects
  // on a provider-side permission denial (HTTP 401/403/404/456).
  const localFeedReconnect=httpEofReconnect?
    '-reconnect_at_eof 1 -reconnect_on_network_error 1 '+
    '-reconnect_on_http_error 500,502,503,504 '+
    '-reconnect_max_retries 3 -reconnect_delay_total_max 12 ':'';
  return 'ffmpeg -nostdin -hide_banner -loglevel error '+
    '-reconnect 1 -reconnect_streamed 1 -reconnect_delay_max 3 '+
    localFeedReconnect+
    // Moderate startup probe budget only on operator-selected NEW paths.
    // Default full probing remains for unusual codecs and delayed PMT/audio.
    (fastStart?'-probesize 262144 -analyzeduration 2000000 ':'')+
    '-rw_timeout 14000000 -i '+internalOrigin+'/internal/live-feed/'+ticket+
    ' -map 0:v:0? -map 0:a:0? '+
    // Video is always copied. Only a newly created, operator-approved path
    // may transcode its existing audio to stereo AAC for compatibility.
    (audioMode==='aac'?
      '-c:v copy -c:a aac -b:a 128k -ac 2 -ar 48000 ':
      '-c copy ')+
    '-f rtsp -rtsp_transport tcp rtsp://127.0.0.1:8554/'+name;
}
export function createLiveRestreamSupervisor({
  portal,fetchImpl=fetch,lookup,mediaPassword='',clock=Date.now,
  maxPaths=MAX_PATHS,maxSharedReaders=MAX_SHARED_READERS,
  httpEofReconnect=false,onUnexpectedError=()=>{},
  standbyEnabled=false,recordHourEnabled=false,
  salehOnlyOrigin=false,salehUpstreamChannelLimit=1,
  localMediaStage=false,localStagePort=18086
}={}){
  // Only explicit isolated stage configuration can select these fixed loopback peers.
  if(localMediaStage===true&&(!Number.isInteger(localStagePort)||localStagePort<1024||localStagePort>65535||standbyEnabled||recordHourEnabled))
    throw new Error('restream_local_stage_config_invalid');
  const apiOrigins=localMediaStage===true?{primary:'http://127.0.0.1:9997'}:API_ORIGINS;
  const hlsOrigins=localMediaStage===true?{primary:'http://127.0.0.1:8888'}:HLS_ORIGINS;
  const internalOrigin=localMediaStage===true?'http://127.0.0.1:'+localStagePort:INTERNAL;
  if(localMediaStage===true)maxPaths=Math.min(maxPaths,1);
  if(!Number.isSafeInteger(salehUpstreamChannelLimit)||
      salehUpstreamChannelLimit<1||salehUpstreamChannelLimit>64)
    throw new Error('saleh_origin_channel_limit_invalid');
  if(!Number.isInteger(maxSharedReaders)||maxSharedReaders<1||maxSharedReaders>2048)
    throw new Error('restream_shared_readers_invalid');
  const auth=optsAuth(mediaPassword);
  const paths=new Map(),tokens=new Map();
  const passiveRecorder=createPassiveTsRecorder({clock});
  let operation=false,cleanupAt=0;
  async function mediamtx(method,route,data,engine='primary'){
    if(!auth||!apiOrigins[engine]||(engine==='standby'&&!standbyEnabled))
      throw err('restream_control_unavailable');
    if(!/^\/v3\/config\/paths\/(?:add|delete|list)(?:\/live-[a-f0-9]{12})?$/.test(route))
      throw err('restream_control_unavailable');
    let reply;
    try{
      reply=await fetchImpl(apiOrigins[engine]+route,{method,redirect:'manual',
        signal:AbortSignal.timeout(6500),
        headers:{authorization:auth,accept:'application/json',
          ...(data?{'content-type':'application/json'}:{})},
        ...(data?{body:JSON.stringify(data)}:{})});
    }catch{throw err('restream_control_unavailable')}
    // Path listings grow with operator-created channels. Keep individual
    // mutations tightly bounded, but allow a larger authenticated listing
    // so orphaned FFmpeg workers can always be recovered after deployment.
    const content=await readBoundedJson(reply,
      route==='/v3/config/paths/list'?128*1024:8192);
    if(reply.status===404&&method==='DELETE')return {status:404,body:content};
    if(!reply.ok)throw err([400,401,403,404,409,422].includes(reply.status)
      ?'restream_control_denied':'restream_control_unavailable');
    return {status:reply.status,body:content};
  }
  async function prune(){
    if(operation)return;
    for(const [name,row] of [...paths]){
      if(row.connections===0&&clock()-(row.lastUsedAt||row.createdAt)>MAX_IDLE_MS){
        await stop(name).catch(()=>{});
      }
    }
  }
  const idleTimer=setInterval(()=>{void prune().catch(()=>{})},60_000);
  idleTimer.unref?.();
  async function start({sourceId,channelId,backupSourceId,backupChannelId,
    rightsConfirmed,audioMode='copy',audioTranscodeConfirmed=false,
    recordOneHour=false,recordingRightsConfirmed=false,fastStart=false}={}){
    if(!auth||!portal?.configured)return safe({ok:false,code:'restream_not_configured'},503);
    if(rightsConfirmed!==true)return safe({ok:false,code:'stream_rights_confirmation_required'},403);
    if(localMediaStage===true&&(backupSourceId||backupChannelId||recordOneHour===true))
      return safe({ok:false,code:'restream_local_stage_single_source_only'},409);
    if(typeof fastStart!=='boolean')
      return safe({ok:false,code:'restream_fast_start_invalid'},400);
    if(!['copy','aac'].includes(audioMode))
      return safe({ok:false,code:'restream_audio_mode_invalid'},400);
    if(audioMode==='aac'&&audioTranscodeConfirmed!==true)
      return safe({ok:false,code:'restream_audio_transcode_confirmation_required'},403);
    if(recordOneHour===true){
      if(recordingRightsConfirmed!==true)
        return safe({ok:false,code:'hour_recording_rights_confirmation_required'},403);
      if(!recordHourEnabled||!standbyEnabled)
        return safe({ok:false,code:'hour_recording_feature_disabled'},409);
    }
    if(operation)return safe({ok:false,code:'restream_busy'},429);
    operation=true;
    try{
      // Reuse one FFmpeg/MediaMTX path when the same licensed channel is opened
      // again. Otherwise each start would consume a separate upstream stream.
      const existing=[...paths.values()].find(row=>
        row.sourceId===sourceId&&String(row.channelId)===String(channelId));
      if(existing){
        // Prevent a different audio profile or backup configuration from
        // silently using a *second* licensed upstream connection.
        if((existing.audioMode||'copy')!==audioMode||
          Boolean(existing.recordOneHour)!==(recordOneHour===true)||
          Boolean(existing.fastStart)!==fastStart||
          (backupSourceId&&!existing.backupConfigured))
          return safe({ok:false,code:'restream_duplicate_source_options',
            customerTrafficChanged:false},409);
        return safe({ok:true,path:existing.name,title:existing.title,
          sourceId:existing.sourceId,channelId:existing.channelId,
          audioMode:existing.audioMode||'copy',fastStart:existing.fastStart===true,
          onDemand:true,backupConfigured:existing.backupConfigured,engine:existing.engine,
          recordOneHour:existing.recordOneHour===true,recordingVerified:false,
          playbackVerified:false,customerTrafficChanged:false,
          reused:true,playlist:'/operator/api/live/'+existing.name+'/index.m3u8'});
      }
      // One optional transcoder per isolated operator control service;
      // do not reconfigure any customer route or existing healthy channel.
      if(salehOnlyOrigin===true){
        // Inspect the existing authenticated source inventory before preparing
        // a new publisher. No upstream Xtream request happens here.
        if(typeof portal.overview!=='function')
          return safe({ok:false,code:'saleh_origin_source_inventory_unavailable'},503);
        const inventory=await portal.overview();
        const verified=validateSalehOriginSource(inventory,sourceId);
        if(!verified.ok)return safe(verified,
          verified.code==='saleh_origin_source_inventory_unavailable'?503:409);
        if(backupSourceId||backupChannelId)
          return safe({ok:false,code:'saleh_origin_backup_requires_separate_capacity'},409);
        if([...paths.values()].filter(row=>row.sourceId===sourceId).length
          >=salehUpstreamChannelLimit)
          return safe({ok:false,code:'saleh_origin_source_channel_limit',
            existingPathsUnaffected:true,customerTrafficChanged:false},409);
      }
      if(audioMode==='aac'&&[...paths.values()].some(row=>row.audioMode==='aac'))
        return safe({ok:false,code:'restream_audio_transcode_capacity_reached'},429);
      if(paths.size>=maxPaths)return safe({ok:false,code:'restream_capacity_reached'},409);
      if(recordOneHour===true&&[...paths.values()].some(x=>x.recordOneHour===true))
        return safe({ok:false,code:'hour_recording_single_channel_limit'},409);
      const upstream=await portal.liveChannel({sourceId,channelId,rightsConfirmed:true});
      if(upstream.status!==200||upstream.body?.ok!==true)
        return safe({ok:false,code:upstream.body?.code||'restream_source_unavailable'},
          upstream.status>=400&&upstream.status<600?upstream.status:503);
      if(salehOnlyOrigin===true&&upstream.body.sourceId!==sourceId)
        return safe({ok:false,code:'saleh_origin_source_mismatch'},409);
      if(upstream.body.kind!=='live'||upstream.body.extension!=='ts'||typeof upstream.body.sourceUrl!=='string')
        return safe({ok:false,code:'restream_source_invalid'},502);
      try{await assertPublicMediaUrl(upstream.body.sourceUrl,{lookup})}
      catch{return safe({ok:false,code:'restream_source_origin_invalid'},400)}
      const candidates=[upstream.body.sourceUrl];
      if(backupSourceId||backupChannelId){
        if(!backupSourceId||!backupChannelId||
           (backupSourceId===sourceId&&String(backupChannelId)===String(channelId)))
          return safe({ok:false,code:'restream_backup_invalid'},400);
        const secondary=await portal.liveChannel({
          sourceId:backupSourceId,channelId:backupChannelId,rightsConfirmed:true
        });
        if(secondary.status!==200||secondary.body?.ok!==true||
           secondary.body.kind!=='live'||secondary.body.extension!=='ts'||
           typeof secondary.body.sourceUrl!=='string')
          return safe({ok:false,code:'restream_backup_unavailable'},409);
        try{await assertPublicMediaUrl(secondary.body.sourceUrl,{lookup})}
        catch{return safe({ok:false,code:'restream_backup_invalid'},400)}
        if(secondary.body.sourceUrl===upstream.body.sourceUrl)
          return safe({ok:false,code:'restream_backup_duplicate'},400);
        candidates.push(secondary.body.sourceUrl);
      }
      const name='live-'+randomBytes(6).toString('hex'),ticket=randomBytes(24).toString('hex');
      const row={name,ticket,sourceUrl:upstream.body.sourceUrl,
        sourceId:upstream.body.sourceId,channelId:upstream.body.channelId,
        title:String(upstream.body.name||'').slice(0,160),
        createdAt:clock(),lastUsedAt:null,connections:0,lastError:null,lastProbe:null,
        candidateUrls:candidates,preferredIndex:0,failovers:0,backupConfigured:candidates.length>1,
        audioMode,trackInspector:createTsAudioInspector(),trackInspectedAt:null,
        feedGeneration:0,shortPrimaryEndAt:null,shortPrimaryEndCount:0,
        mediaHealth:{cleanSourceEnds:0,readStalls:0,sourceErrors:0,backupSelections:0},
        engine:'primary',recordOneHour:recordOneHour===true,fastStart};
      const config={source:'publisher',
        runOnDemand:buildCommand(name,ticket,{httpEofReconnect,audioMode,fastStart,internalOrigin}),
        runOnDemandRestart:true,runOnDemandStartTimeout:'35s',
        runOnDemandCloseAfter:'15s',maxReaders:maxSharedReaders,
        ...(recordOneHour===true?{
          // 1-hour retention is for an independently confirmed, licensed
          // operator preview only. Always use the persistent standby volume.
          record:true,recordPath:'/recordings/%path/%Y-%m-%d_%H-%M-%S-%f_%z',
          recordFormat:'fmp4',recordPartDuration:'1s',
          recordSegmentDuration:'15s',recordDeleteAfter:'1h'
        }:{})};
      try{
        if(recordOneHour===true){
          // No fallback to unmounted primary media storage. Fail closed if
          // the volume-backed standby cannot accept the path.
          await mediamtx('GET','/v3/config/paths/list',undefined,'standby');
          await mediamtx('POST','/v3/config/paths/add/'+name,config,'standby');
          row.engine='standby';
        }else await mediamtx('POST','/v3/config/paths/add/'+name,config);
      }catch(error){
        // Only a failed private control transport/5xx is eligible. A healthy
        // primary always retains ownership; subscriber routes never change.
        // No FFmpeg worker runs merely because a path is configured.
        if(recordOneHour===true||!standbyEnabled||
           error?.code!=='restream_control_unavailable')
          throw error;
        await mediamtx('GET','/v3/config/paths/list',undefined,'standby');
        await mediamtx('POST','/v3/config/paths/add/'+name,config,'standby');
        row.engine='standby';
      }
      paths.set(name,row);tokens.set(ticket,name);
      return safe({ok:true,path:name,title:row.title,sourceId:row.sourceId,
        channelId:row.channelId,onDemand:true,backupConfigured:row.backupConfigured,
        audioMode,fastStart:row.fastStart,engine:row.engine,recordOneHour:row.recordOneHour,
        recordingVerified:false,playbackVerified:false,customerTrafficChanged:false,
        playlist:'/operator/api/live/'+name+'/index.m3u8'},201);
    }catch(e){return safe({ok:false,code:classify(e)},503)}
    finally{operation=false}
  }
  async function stop(name){
    if(!safePath(name))return safe({ok:false,code:'restream_path_not_found'},404);
    const row=paths.get(name);
    if(!row)return safe({ok:false,code:'restream_path_not_found'},404);
    if(operation)return safe({ok:false,code:'restream_busy'},429);
    // Immediately invalidate feed token, even if MTX deletion errors.
    passiveRecorder.abort(name,row.feedGeneration||0);
    tokens.delete(row.ticket);paths.delete(name);
    try{await mediamtx('DELETE','/v3/config/paths/delete/'+name,undefined,row.engine)}
    catch(e){return safe({ok:false,code:classify(e),feedDisabled:true},503)}
    return safe({ok:true,stopped:true,path:name,customerTrafficChanged:false});
  }
  async function probe(name){
    if(!safePath(name)||!paths.has(name))
      return safe({ok:false,code:'restream_path_not_found'},404);
    const row=paths.get(name);
    if(row.probePending)
      return safe({ok:true,path:name,started:false,probePending:true},202);
    row.probePending=true;
    // The on-demand FFmpeg worker may need more time than a Railway HTTP
    // proxy timeout. Return 202 immediately, then expose the final
    // transport result in the authenticated GET /operator/api/live listing.
    void verifyRestreamSmoke(hlsOrigins[row.engine],{fetchImpl,pathName:name,timeoutMs:48000,allowLocalStage:localMediaStage})
      .then(report=>{
        const feedError=row.lastError&&/^restream_[a-z_]+$/.test(row.lastError)
          ?row.lastError:null;
        row.lastProbe={at:clock(),ok:report.ok===true,
          code:String(report.ok===true?'ok':feedError||report.code||'unknown').slice(0,70),
          transportCode:String(report.code||'unknown').slice(0,70),
          firstMediaBytesVerified:report.ok===true,
          audioVideoDecoded:false};
      }).catch(()=>{
        row.lastProbe={at:clock(),ok:false,code:'restream_hls_unavailable',
          firstMediaBytesVerified:false,audioVideoDecoded:false};
      }).finally(()=>{row.probePending=false});
    return safe({ok:true,path:name,started:true,probePending:true,
      customerTrafficChanged:false},202);
  }
  async function captureActiveTs({name,rightsConfirmed=false}={}){
    if(rightsConfirmed!==true)
      return {status:403,code:'passive_sample_rights_required'};
    if(!safePath(name))
      return {status:400,code:'passive_capture_invalid_selection'};
    const row=paths.get(name);
    if(!row)return {status:404,code:'passive_capture_path_not_found'};
    if(row.connections!==1||!Number.isInteger(row.feedGeneration)||
      row.feedGeneration<1||row.probePending===true)
      return {status:409,code:'passive_capture_no_active_publisher'};
    // ONLY observing the original streamFeed byte path, with no MediaMTX
    // playlist reads and no new provider session. The recorder is single-flight.
    return passiveRecorder.request(name,row.feedGeneration);
  }
  function list(){
    return {ok:true,maxPaths,maxSharedReaders,
      hourRecordingEnabled:recordHourEnabled===true&&standbyEnabled===true,
      hourRecordingMode:'single_licensed_operator_path_only',
      salehOrigin:salehOriginReadiness({enabled:salehOnlyOrigin,
        paths:[...paths.values()],
        upstreamChannelLimit:salehUpstreamChannelLimit}),
      items:[...paths.values()].map(row=>({
      path:row.name,sourceId:row.sourceId,channelId:row.channelId,
      title:row.title,createdAt:row.createdAt,lastUsedAt:row.lastUsedAt,
      connections:row.connections,lastError:row.lastError,lastProbe:row.lastProbe,
      probePending:row.probePending===true,engine:row.engine,
      fastStart:row.fastStart===true,
      recordOneHour:row.recordOneHour===true,recordingVerified:false,
      mediaHealth:{...row.mediaHealth},
      mediaTracks:row.trackInspector?.summary()||null,
      trackInspectedAt:row.trackInspectedAt||null,
      audioMode:row.audioMode||'copy',
      onDemand:true,backupConfigured:row.backupConfigured,failovers:row.failovers,
      preferredSource:row.preferredIndex===0?'primary':'backup',
      playlist:'/operator/api/live/'+row.name+'/index.m3u8'
    })),customerTrafficChanged:false};
  }
  async function streamFeed(req,res,token){
    if(req.method!=='GET'||!TICKET.test(token)||!tokens.has(token))
      return response(res,404,{ok:false,code:'restream_feed_not_found'});
    const name=tokens.get(token),row=paths.get(name);
    if(!row)return response(res,410,{ok:false,code:'restream_feed_expired'});
    if(row.connections>=1)return response(res,429,{ok:false,code:'restream_feed_busy'});
    row.connections++;row.lastUsedAt=clock();
    row.feedGeneration=(row.feedGeneration||0)+1;
    const thisFeedGeneration=row.feedGeneration;
    const controllers=new Set();
    let closedByReader=false,startedAt=clock(),providerReadError=null;
    const onClose=()=>{
      if(!res.writableEnded){
        closedByReader=true;
        for(const controller of controllers)controller.abort();
      }
    };
    res.once('close',onClose);
    async function acquire(src){
      const controller=new AbortController();
      controllers.add(controller);
      let upstream,reader;
      try{
        let target=await assertPublicMediaUrl(src,{lookup}),crossOrigin=0;
        for(let hop=0;hop<=3;hop++){
          const timer=setTimeout(()=>controller.abort(),12000);
          try{
            upstream=await fetchImpl(target,{
              method:'GET',redirect:'manual',signal:controller.signal,
              headers:{accept:'video/mp2t,application/octet-stream;q=0.9,*/*;q=0.5',
                'user-agent':'BLOFY-STREAM/1.0','accept-encoding':'identity'}
            });
          }finally{clearTimeout(timer)}
          if(![301,302,303,307,308].includes(upstream.status))break;
          if(hop===3)throw err('restream_provider_redirect_denied');
          const location=upstream.headers.get('location');
          await upstream.body?.cancel().catch(()=>{});
          if(!location)throw err('restream_provider_redirect_denied');
          const next=await assertPublicMediaUrl(new URL(location,target).href,{lookup});
          if(target.protocol==='https:'&&next.protocol==='http:')
            throw err('restream_provider_redirect_denied');
          if(next.origin!==target.origin&&++crossOrigin>1)
            throw err('restream_provider_redirect_denied');
          target=next;
        }
        if(!upstream.ok){
          const status=upstream.status;
          throw Object.assign(err(status===404?'restream_provider_not_found':
            [401,403,429,456].includes(status)?'restream_provider_denied':
              'restream_provider_unavailable'),{upstreamStatus:status});
        }
        if(!upstream.body)throw err('restream_invalid_media');
        const mime=String(upstream.headers.get('content-type')||'').toLowerCase();
        if(/^(text\/|application\/(?:json|xml))/.test(mime))
          throw err('restream_invalid_media');
        reader=upstream.body.getReader();
        const first=await readWithMediaDeadline(reader,controller,{timeoutMs:13000});
        if(first.done||!first.value?.byteLength)throw err('restream_invalid_media');
        const leading=Buffer.from(first.value).subarray(0,100).toString('utf8').trimStart();
        if(/^<(!doctype|html)|^\{|^#EXTM3U|^(unauthorized|not found)/i.test(leading))
          throw err('restream_invalid_media');
        return {controller,reader,first};
      }catch(e){
        controller.abort();controllers.delete(controller);
        try{await reader?.cancel?.()}catch{}
        try{reader?.releaseLock?.()}catch{}
        if(upstream?.body&&!upstream.bodyUsed)await upstream.body.cancel().catch(()=>{});
        throw e;
      }
    }
    let active=null,sourceIndex=0;
    try{
      const primary=Number.isInteger(row.preferredIndex)?row.preferredIndex:0;
      const order=[primary,...row.candidateUrls.map((_,i)=>i).filter(i=>i!==primary)];
      let lastError;
      for(const index of order){
        try{
          active=await acquire(row.candidateUrls[index]);
          sourceIndex=index;break;
        }catch(e){lastError=e;if(closedByReader||e?.code==='restream_provider_denied'||e?.code==='restream_provider_redirect_denied')throw e;}
      }
      if(!active)throw lastError||err('restream_provider_unavailable');
      if(sourceIndex!==row.preferredIndex){
        row.preferredIndex=sourceIndex;row.failovers++;row.lastError='restream_switched_source';
      }
      // Reset PAT/PMT evidence on *each* authorized publisher session, even
      // when switching to a backup. Never describe an old source's codec as
      // belonging to the replacement. Does not read or alter media bytes.
      row.trackInspector=createTsAudioInspector();
      row.trackInspectedAt=null;
      res.writeHead(200,{'content-type':'video/mp2t','cache-control':'no-store',
        'x-content-type-options':'nosniff'});
      // Track timestamps correspond to bytes ACTUALLY inspected, not to
      // an endlessly running feed after the bounded TS sample has finished.
      // No additional packets or connections are requested.
      let trackBudgetComplete=false;
      function observeTrackBytes(chunk){
        if(trackBudgetComplete||!row.trackInspector)return;
        try{
          const previous=row.trackInspector.summary().inspectedBytes;
          const summary=row.trackInspector.push(chunk);
          if(summary.inspectedBytes>previous)row.trackInspectedAt=clock();
          if(summary.samplingComplete)trackBudgetComplete=true;
        }catch{
          row.trackInspector=null;row.trackInspectedAt=null;
          trackBudgetComplete=true;
        }
      }
      const stream=Readable.from((async function*(){
        // Observe the existing MediaMTX publisher input stream. Packet bytes
        // are passed through unchanged, with no new connection to the source.
        let chunk=Buffer.from(active.first.value);
        observeTrackBytes(chunk);
        passiveRecorder.offer(name,thisFeedGeneration,chunk);
        yield chunk;
        while(true){
          let next;
          try{
            next=await readWithMediaDeadline(active.reader,active.controller,
              {timeoutMs:22000});
          }catch(error){
            // A provider failure can destroy the response via pipeline before
            // the outer catch runs. Keep its cause, not a false client close.
            if(!closedByReader||error?.code==='restream_provider_stalled')providerReadError=error;
            throw error;
          }
          if(next.done)return;
          if(next.value?.byteLength){
            chunk=Buffer.from(next.value);
            observeTrackBytes(chunk);
            passiveRecorder.offer(name,thisFeedGeneration,chunk);
            yield chunk;
          }
        }
      })());
      try{
        await pipeline(stream,res,{signal:active.controller.signal});
        if(!closedByReader){
          row.mediaHealth.cleanSourceEnds++;
          const next=nextOperatorSourcePreference({
            backupConfigured:row.backupConfigured,sourceIndex,
            preferredIndex:row.preferredIndex,
            priorShortEndAt:row.shortPrimaryEndAt,
            priorShortEndCount:row.shortPrimaryEndCount,
            now:clock(),durationMs:clock()-startedAt
          });
          row.shortPrimaryEndAt=next.shortEndAt;
          row.shortPrimaryEndCount=next.shortEndCount;
          if(next.switched){
            row.preferredIndex=next.preferredIndex;
            row.mediaHealth.backupSelections++;
            row.lastError='restream_short_primary_disconnect';
          }else row.lastError=sourceIndex===0&&clock()-startedAt<180000
            ?'restream_source_eof':null;
        }
      }finally{
        try{await active.reader.cancel()}catch{}
        try{active.reader.releaseLock()}catch{}
      }
    }catch(e){
      if(!closedByReader||providerReadError){
        row.lastError=classify(providerReadError||e);
        row.mediaHealth.sourceErrors++;
        if(row.lastError==='restream_provider_stalled')row.mediaHealth.readStalls++;
        if(row.backupConfigured&& !['restream_provider_denied','restream_provider_redirect_denied'].includes(row.lastError))
          row.preferredIndex=sourceIndex===0?1:0;
      }
      // A test injection may observe exception classes without ever writing
      // raw upstream URLs, tokens or provider credentials to production logs.
      if(row.lastError==='restream_internal_error'){
        try{onUnexpectedError({name:String(e?.name||'Error'),code:String(e?.code||''),
          message:String(e?.message||'').slice(0,170)})}catch{}
      }
      if(!res.headersSent){
        // Do not translate upstream access or quota refusals into a retryable 502.
        const status=row.lastError==='restream_provider_denied'?(e?.upstreamStatus===429?429:403):
          row.lastError==='restream_provider_redirect_denied'?403:502;
        response(res,status,{ok:false,code:closedByReader?'restream_cancelled':
          row.lastError||'restream_provider_unavailable'});
      }
      else if(!res.destroyed)res.destroy();
    }finally{
      for(const controller of controllers)controller.abort();
      res.off('close',onClose);
      passiveRecorder.abort(name,thisFeedGeneration);
      row.connections=Math.max(0,row.connections-1);
      row.lastUsedAt=clock();
    }
  }
  async function proxyHls(req,res,name,file){
    if(req.method!=='GET'||!safePath(name)||!paths.has(name)||!safeFile(file))
      return response(res,404,{ok:false,code:'restream_path_not_found'});
    // The caller must already have passed the operator Basic auth.
    const row=paths.get(name);
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),60000);
    const onClose=()=>{if(!res.writableEnded)controller.abort()};
    res.once('close',onClose);
    try{
      const privateBase=hlsOrigins[row.engine]+'/'+name+'/';
      const reply=await fetchImpl(privateBase+file,{redirect:'manual',
        cache:'no-store',signal:controller.signal,
        headers:{accept:'*/*',...(typeof req.headers.range==='string'&&
          /^bytes=\d*-\d*$/.test(req.headers.range)?{range:req.headers.range}:{})}});
      if(!reply.ok||!reply.body)return response(res,502,{ok:false,code:'restream_hls_unavailable'});
      const manifest=file.endsWith('.m3u8');
      if(manifest){
        const raw=await reply.text();
        if(raw.length>192000||!raw.trimStart().startsWith('#EXTM3U'))
          return response(res,502,{ok:false,code:'restream_hls_invalid'});
        let bad=false;
        const rewritten=raw.replace(/^([^#\r\n][^\r\n]*)$/gm,(line)=>{
          let url;try{url=new URL(line,privateBase)}catch{bad=true;return ''};
          const suffix=url.pathname.slice(('/'+name+'/').length);
          if(url.origin!==new URL(hlsOrigins[row.engine]).origin||
             !url.pathname.startsWith('/'+name+'/')||!safeFile(suffix)){
            bad=true;return '';
          }
          return '/operator/api/live/'+name+'/'+suffix;
        });
        if(bad)return response(res,502,{ok:false,code:'restream_hls_invalid'});
        const body=Buffer.from(rewritten);
        res.writeHead(200,{'content-type':'application/vnd.apple.mpegurl',
          'cache-control':'no-store','content-length':body.length,
          'x-content-type-options':'nosniff'});
        return res.end(body);
      }
      res.writeHead(reply.status,{'content-type':reply.headers.get('content-type')||
        (file.endsWith('.ts')?'video/mp2t':'application/octet-stream'),
        'cache-control':'no-store','x-content-type-options':'nosniff'});
      await pipeline(Readable.fromWeb(reply.body),res,{signal:controller.signal});
    }catch{
      if(!res.headersSent)return response(res,502,{ok:false,code:'restream_hls_unavailable'});
      if(!res.destroyed)res.destroy();
    }finally{clearTimeout(timeout);res.off('close',onClose);controller.abort();}
  }
  async function mediaEngineHealth(){
    // Operator-only private control API. Never opens source video or moves clients.
    if(!auth)return {ok:false,code:'restream_control_unavailable',
      customerTrafficChanged:false,providerRequests:0};
    try{
      const listed=await mediamtx('GET','/v3/config/paths/list');
      const entries=Array.isArray(listed.body?.items)?listed.body.items:[];
      return {ok:true,service:'blofy-stream-media',controlApiReachable:true,
        managedOperatorPaths:paths.size,configuredControlPaths:entries.length,
        activeOperatorPublishers:[...paths.values()].filter(x=>x.connections>0).length,
        customerTrafficChanged:false,providerRequests:0,
        checkedAt:new Date(clock()).toISOString()};
    }catch{
      return {ok:false,code:'restream_control_unavailable',
        controlApiReachable:false,customerTrafficChanged:false,providerRequests:0};
    }
  }
  async function recoverOldPaths(){
    if(!auth)return {ok:false,code:'restream_control_unavailable'};
    // Remove only live-<12 hex> paths orphaned by our old process, on each
    // reachable engine. Never delete 'smoke' or a path owned by this process.
    let removed=0,enginesReached=0;
    const engines=standbyEnabled?['primary','standby']:['primary'];
    for(const engine of engines){
      try{
        const listing=await mediamtx('GET','/v3/config/paths/list',undefined,engine);
        enginesReached++;
        for(const item of listing.body?.items||[]){
          const name=item?.name;
          if(safePath(name)&&paths.get(name)?.engine!==engine){
            await mediamtx('DELETE','/v3/config/paths/delete/'+name,undefined,engine);
            removed++;
          }
        }
      }catch{}
    }
    cleanupAt=clock();
    return enginesReached===engines.length?{ok:true,removed,enginesReached}
      :{ok:false,code:'restream_control_unavailable',removed,enginesReached};
  }
  return {start,stop,probe,list,streamFeed,proxyHls,recoverOldPaths,
    mediaEngineHealth,captureActiveTs};
}

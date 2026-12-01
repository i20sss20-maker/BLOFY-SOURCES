// Opt-in live TS sharing for authenticated short-lived relay grants.
// A single validated provider HTTP response can be fanned out to multiple
// viewers. Never store source URLs or credentials in logs or public responses.
import {createHash} from 'node:crypto';
import {setTimeout as sleep,setImmediate as yieldIo} from 'node:timers/promises';
import {assertPublicMediaUrl} from './relay-guard.mjs';
import {createTsAudioInspector} from './ts-audio-inspector.mjs';
import {createTsClockProbe} from './ts-clock-probe.mjs';
import {createTsReplayProbe} from './ts-replay-probe.mjs';
import {createTsReconnectDiscontinuity} from './ts-reconnect-discontinuity.mjs';
import {createRelayIngressHold} from './engine-ingress-hold.mjs';

// Keep retry storms from synchronizing independent licensed feeds. A single
// feed keeps the existing delay; concurrent feeds get a bounded per-feed
// offset without opening overlapping upstream connections.
// Compare only recognized Xtream live-account identities locally. Return
// aggregate counts, not the credential, URL, scope ID or a persistent hash.
// Different origin/credential tuples do not prove independent provider quotas.
export function liveAccountCollisionEvidence(rows){
  const groups=new Map();
  let unknownFeeds=0,unscopedFeeds=0;
  for(const row of rows){
    if(!row.licensedSourceId)unscopedFeeds++;
    let account;
    try{
      const url=new URL(row.sourceUrl);
      const parts=url.pathname.split('/');
      if(parts.length===5&&parts[1]==='live'&&parts[2]&&parts[3]&&parts[4]){
        account=JSON.stringify([url.origin,decodeURIComponent(parts[2]),decodeURIComponent(parts[3])]);
      }else{
        const u=url.searchParams.getAll('username'),p=url.searchParams.getAll('password');
        if(u.length===1&&p.length===1&&u[0]&&p[0])
          account=JSON.stringify([url.origin,u[0],p[0]]);
      }
    }catch{}
    if(account===undefined){unknownFeeds++;continue;}
    let group=groups.get(account);
    if(!group){group={feeds:0,scopes:new Set(),limits:[],unscoped:0};groups.set(account,group);}
    group.feeds++;
    if(row.licensedSourceId){
      group.scopes.add(row.licensedSourceId);
      if(Number.isSafeInteger(row.providerMaxConcurrentFeeds))group.limits.push(row.providerMaxConcurrentFeeds);
    }else group.unscoped++;
  }
  const shared=[...groups.values()].filter(g=>g.feeds>1);
  return {recognizedAccounts:groups.size,unknownFeeds,unscopedFeeds,
    sharedAccountGroups:shared.length,
    sharedAccountsAcrossScopes:shared.filter(g=>g.scopes.size>1).length,
    sharedAccountsWithUnscopedFeeds:shared.filter(g=>g.unscoped>0).length,
    sharedAccountsAboveKnownLimit:shared.filter(g=>g.limits.length&&g.feeds>Math.min(...g.limits)).length,
    providerQuotaIndependenceVerified:false};
}

export function relayRetryDelayMs(attempt,channelNumber,activeFeeds,reason='',mediaDurationMs=0){
  // A clean EOF has already ended the response. The caller still waits for
  // the existing release guard before retrying. Reduce only the first EOF
  // backoff; repeated failures and transport errors retain the normal budget.
  const cleanFirstEnd=attempt===1&&reason==='fanout_upstream_ended'&&mediaDurationMs>=8000;
  const base=cleanFirstEnd?100:Math.min(2000,250*Math.pow(2,Math.max(0,attempt-1)));
  if(activeFeeds<2)return base;
  const offset=cleanFirstEnd?(channelNumber*53)%76:(channelNumber*73)%151;
  return Math.min(2000,base+offset);
}

// Bound cumulative upstream pacing across consecutive bursts, not just slices
// of one burst. A slow sole viewer must not progressively delay a live feed.
// Optional V5 flap pacing: retain rapid first recovery but avoid an endless
// 100ms reconnect loop when a source repeatedly ends after 8–15 seconds.
// No new request, extra slot, viewer disconnect or relaxed release guard.
// Opt-in outage pacing: avoid exhausting all retries in a few seconds.
// Only temporary provider responses/transport faults are eligible.
export function relayOutageDelayMs(base,attempt,channelNumber,activeFeeds,reason,status){
  const temporary=reason==='provider_unavailable'&&(status===408||status>=500&&status<=599)||
    ['other_transport','fanout_read_idle_timeout','relay_origin_unresolved'].includes(reason);
  if(!temporary)return base;
  const stagger=activeFeeds>1?(channelNumber*73)%251:0;
  return Math.max(base,Math.min(8000,1000*2**Math.min(3,Math.max(0,attempt-1))+stagger));
}
// Count repeated short transport stalls as well as clean EOF. A long
// healthy media session clears the streak; permanent denials never count.
export function relayFlapStreak(previous,reason,durationMs,status){
  if(Number.isFinite(durationMs)&&durationMs>=60000)return 0;
  const temporary=['fanout_upstream_ended','other_transport','fanout_read_idle_timeout','relay_origin_unresolved'].includes(reason)||
    reason==='provider_unavailable'&&(status===408||status>=500&&status<=599);
  if(temporary&&(durationMs===null||Number.isFinite(durationMs)&&durationMs<30000))return Math.min(6,previous+1);
  return previous;
}
export function relayFlapDelayMs(base,shortEnds){
  if(shortEnds<3)return base;
  return Math.max(base,Math.min(2000,250*2**Math.min(3,shortEnds-2)));
}

// Only the new viewer's bounded bootstrap is trimmed. Preserve the exact
// end of the cached stream, including a partial packet, so the next live
// chunk continues at the right byte. Never touch the continuing viewers.
export function alignedTsBootstrap(chunks){
  const data=Buffer.concat(chunks);
  const packet=188;
  for(let p=0;p+2*packet<data.length;p++){
    if(data[p]===0x47&&data[p+packet]===0x47&&data[p+2*packet]===0x47&&
       ((data[p+3]>>4)&3)!==0&&((data[p+packet+3]>>4)&3)!==0&&
       p+2*packet+3<data.length&&((data[p+2*packet+3]>>4)&3)!==0)
      return data.subarray(p);
  }
  return Buffer.alloc(0);
}

// Prefer a recent PAT followed by a video PES start marked random-access.
 // This is a transport hint, not proof of an IDR or successful decoding.
 // The returned suffix is contiguous with the live tail; never edit or
 // remove bytes from established viewers. Fall back to ordinary alignment.
export function keyframeBootstrapSuffix(aligned){
  let pat=-1,best=-1;
  const packet=188;
  for(let p=0;p+packet<=aligned.length;p+=packet){
    if(aligned[p]!==0x47)return {bytes:aligned,selected:false};
    const flags=aligned[p+1],pid=((flags&31)<<8)|aligned[p+2];
    const header=aligned[p+3],control=(header>>4)&3;
    if((flags&0x80)||(header&0xc0)||!(control&1)||!(flags&0x40))continue;
    let pos=p+4,randomAccess=false;
    if(control&2){
      const length=aligned[pos];
      if(length>182)continue;
      randomAccess=length>0&&!!(aligned[pos+1]&0x40);
      pos+=1+length;
    }
    const end=p+packet;
    if(pid===0&&pos<end){
      const table=pos+1+aligned[pos];
      if(table+8<=end&&aligned[table]===0&&
         (aligned[table+1]&0x80)&&((aligned[table+5]&1)!==0))pat=p;
    }else if(pat>=0&&randomAccess&&pos+4<=end&&
      aligned[pos]===0&&aligned[pos+1]===0&&aligned[pos+2]===1&&
      aligned[pos+3]>=0xe0&&aligned[pos+3]<=0xef){
      best=pat;
    }
  }
  return best>=0?{bytes:aligned.subarray(best),selected:true}:{bytes:aligned,selected:false};
}
export function relayViewerPaceDeadline(row,now){
  if(!Number.isFinite(row.viewerPaceWindowAt)||now<row.viewerPaceWindowAt||
     now-row.viewerPaceWindowAt>=10000){
    row.viewerPaceWindowAt=now;
    row.viewerPaceWindowMs=0;
  }
  return now+Math.max(0,2000-(row.viewerPaceWindowMs||0));
}

// One subscription per pending provider-release promise, not one retained
// Promise.race callback per channel-zap request. A stuck release can remain
// unresolved indefinitely; timed-out/closed viewer waiters must be removable.
// This only cancels the local wait, never the source release fence.
export function createPendingReleaseWaiter(){
  const records=new WeakMap();
  return function wait(pending,res,viewerGone,limitMs=1500){
    if(viewerGone())return Promise.resolve(false);
    let record=records.get(pending);
    if(!record){
      record={settled:null,waiters:new Set()};
      records.set(pending,record);
      const settle=ok=>{
        record.settled=ok;
        for(const notify of record.waiters)notify(ok);
        record.waiters.clear();
      };
      void pending.then(()=>settle(true),()=>settle(false));
    }
    if(record.settled!==null)return Promise.resolve(record.settled);
    return new Promise(resolve=>{
      let finished=false,timer;
      const finish=ok=>{
        if(finished)return;
        finished=true;clearTimeout(timer);
        record.waiters.delete(finish);
        res.off?.('close',onClose);
        resolve(ok===true&&!viewerGone());
      };
      const onClose=()=>finish(false);
      record.waiters.add(finish);
      res.once?.('close',onClose);
      timer=setTimeout(()=>finish(false),limitMs);
      if(viewerGone())finish(false);
    });
  };
}

export function createLiveFanout({
  fetchImpl=fetch,lookup,maxFeeds=8,maxViewersPerFeed=128,maxTotalViewers=maxFeeds*maxViewersPerFeed,
  minViewersToStart=1,
  firstByteTimeoutMs=12000,readIdleTimeoutMs=15000,idleMs=3000,clock=Date.now,
  providerCooldownMs=2000,maxProviderCooldownMs=30000,
  reconnectOnUpstreamEnd=false,maxReconnectAttempts=3,
  initialTransientRetries=0,redirectSourceOrigin='',onEvent=()=>{},
  lateJoinReplayBytes=256*1024,lateJoinReplayAgeMs=3000,reconnectDiscontinuity=false,replayEvidence=false,adaptiveFlapPacing=false,smartBootstrap=false,outputClockEvidence=false,keyframeBootstrap=false,
  maxViewerQueueBytes=2*1024*1024,acquireIngressHold=createRelayIngressHold(),
  experimentalRemuxFactory=null,experimentalRemuxSourceScope=null,extendedRecovery=false,progressAwarePacing=false,groupProgressPacing=false,experimentalResetAfterRecoveryGapMs=null
}={}){
  if(!Number.isInteger(maxFeeds)||maxFeeds<1||maxFeeds>64||
     !Number.isInteger(maxViewersPerFeed)||maxViewersPerFeed<1||maxViewersPerFeed>512||
     !Number.isInteger(maxTotalViewers)||maxTotalViewers<1||maxTotalViewers>32768||
     !Number.isInteger(minViewersToStart)||minViewersToStart<1||
       minViewersToStart>maxViewersPerFeed||
     !Number.isInteger(readIdleTimeoutMs)||readIdleTimeoutMs<50||readIdleTimeoutMs>120000||
     !Number.isInteger(providerCooldownMs)||providerCooldownMs<20||providerCooldownMs>60000||
     !Number.isInteger(maxProviderCooldownMs)||maxProviderCooldownMs<providerCooldownMs||
       maxProviderCooldownMs>180000||
     !Number.isInteger(maxReconnectAttempts)||maxReconnectAttempts<0||maxReconnectAttempts>5||
     !Number.isInteger(initialTransientRetries)||initialTransientRetries<0||
       initialTransientRetries>2||
     !Number.isInteger(maxViewerQueueBytes)||maxViewerQueueBytes<512*1024||
       maxViewerQueueBytes>4*1024*1024||
     !Number.isInteger(lateJoinReplayBytes)||lateJoinReplayBytes<0||
       lateJoinReplayBytes>1024*1024||
     !Number.isInteger(lateJoinReplayAgeMs)||lateJoinReplayAgeMs<100||lateJoinReplayAgeMs>15000)
    throw new Error('fanout_capacity_invalid');
  if(typeof extendedRecovery!=='boolean')throw new Error('fanout_extended_recovery_invalid');
  if(typeof progressAwarePacing!=='boolean'||typeof groupProgressPacing!=='boolean')throw new Error('fanout_progress_pacing_invalid');
  // Lab injection only: never enabled by relay-broker/environment. The
  // measured transport gap is NOT decoded live latency. Compare this forced
  // response reset with retained HTTP in real players before exposing a flag.
  if(experimentalResetAfterRecoveryGapMs!==null&&(!Number.isInteger(experimentalResetAfterRecoveryGapMs)||
      experimentalResetAfterRecoveryGapMs<100||experimentalResetAfterRecoveryGapMs>120000||
      !reconnectOnUpstreamEnd||experimentalRemuxFactory!==null))
    throw new Error('fanout_experimental_recovery_reset_invalid');
  const viewerRecoveryGaps=new WeakMap();
  // Unscoped injection is lab-only. An explicitly scoped canary may keep
  // the normal global feed limit, but has just one reserved worker slot.
  const scopedRemux=experimentalRemuxSourceScope!==null;
  if((scopedRemux&&(typeof experimentalRemuxSourceScope!=='string'||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(experimentalRemuxSourceScope)||
      typeof experimentalRemuxFactory!=='function'))||
     (experimentalRemuxFactory!==null&&(typeof experimentalRemuxFactory!=='function'||
      (!scopedRemux&&maxFeeds>4)||!reconnectDiscontinuity)))
    throw new Error('fanout_experimental_remux_invalid');
  const remuxScope=scopedRemux?experimentalRemuxSourceScope.toLowerCase():null;
  let scopedWorkerReserved=false;
  let approvedRedirectOrigin='';
  try{
    const base=new URL(String(redirectSourceOrigin||''));
    if(['http:','https:'].includes(base.protocol)&&base.href===base.origin+'/'&&
      !base.username&&!base.password&&!base.hash)
      approvedRedirectOrigin=base.origin;
  }catch{}
  const feeds=new Map();
  const cooldowns=new Map();
  let draining=false;
  function rejectDuringDrain(res){
    if(!draining)return false;
    if(!res.destroyed&&!res.writableEnded){res.writeHead(503,{'retry-after':'3','cache-control':'no-store'});res.end('fanout_draining');}
    return true;
  }
  // An idle feed is removed from admission immediately, but a provider
  // connection can take a moment to close. Never open the replacement
  // one-slot channel until the previous provider stream is released.
  const pendingSourceReleases=new Map();
  const retiringLicensedSlots=()=>[...pendingSourceReleases.values()].reduce((n,rows)=>n+rows.size,0);
  const occupiedFeedSlots=()=>feeds.size+retiringLicensedSlots();
  // One change notification per source set, shared by all waiting viewers.
  // No Promise.race listeners retained on permanently stalled releases.
  const sourceReleaseChanges=new WeakMap();
  function nextSourceRelease(scope){
    const pending=pendingSourceReleases.get(scope);
    if(!pending?.size)return Promise.resolve();
    let change=sourceReleaseChanges.get(pending);
    if(!change){
      let resolve;
      const promise=new Promise(done=>{resolve=done});
      change={promise,resolve};
      sourceReleaseChanges.set(pending,change);
    }
    return change.promise;
  }
  // Short-lived, credential-free diagnostics for the authenticated operator:
  // an ordinal per source feed (not source URL, account, token or IP).
  let feedSequence=0;
  const recentEvents=[];
  // A busy feed can evict failures from the general 32-event ring. Keep a
  // separate bounded incident ring, without media data or identities.
  const recentIncidents=[];
  // Bounded, process-local measurements of transport bytes, NOT decoded video.
  const mediaLatency={startup:[],recovery:[]};
  function recordLatency(kind,since){
    const now=clock(),elapsed=now-since;
    if(!Number.isFinite(elapsed)||elapsed<0)return;
    const samples=mediaLatency[kind];
    samples.push({at:now,ms:elapsed});
    if(samples.length>64)samples.shift();
  }
  function latencySummary(kind){
    const now=clock();
    const values=mediaLatency[kind].filter(s=>s.at<=now&&now-s.at<=3600000)
      .map(s=>s.ms).sort((a,b)=>a-b);
    const percentile=p=>values.length?values[Math.ceil(values.length*p)-1]:null;
    return {samples:values.length,p50Ms:percentile(0.5),p95Ms:percentile(0.95),
      maxMs:values.length?values[values.length-1]:null};
  }
  function event(row,kind,reason='',details=null){
    const knownKinds=new Set(['connected','reconnecting','recovered','failed','idle','slow_viewer_disconnect','viewer_write_failed','viewer_transport_error','experimental_recovery_viewer_reset']);
    if(!knownKinds.has(kind))return;
    const item={channel:row.channelNumber,kind,at:clock()};
    if(kind==='slow_viewer_disconnect'&&details){
      item.queuedBytes=details.queuedBytes;
      item.incomingBytes=details.incomingBytes;
      item.viewers=row.viewers.size;
      item.maxLocalDeliveryDelayMs=row.maxLocalDeliveryDelayMs||0;
    }
    if(kind==='experimental_recovery_viewer_reset'&&details){
      item.transportGapMs=details.transportGapMs;item.cumulativeTransportGapMs=details.cumulativeTransportGapMs;
    }
    if(allowedReasons.has(reason))item.reason=reason;
    // Retain a bounded diagnostic snapshot even after a channel goes idle.
    // Only numeric transport evidence; never the source URL or viewer identity.
    if((kind==='reconnecting'||kind==='recovered'||kind==='failed')&&row.lastUpstreamEnd)
      item.upstreamEnd={...row.lastUpstreamEnd};
    if(kind==='reconnecting'||kind==='recovered'||kind==='failed'){
      item.sourceStarts=row.sourceStarts;
      item.reconnects=row.reconnects;
      item.lastUpstreamMediaDurationMs=row.lastUpstreamMediaDurationMs??null;
      item.lastRetryDelayMs=kind==='recovered'?(row.lastRetryDelayMs??null):null;
      item.viewerPaceWaitMs=Math.round(row.viewerPaceWaitMs||0);
      item.maxLocalDeliveryDelayMs=row.maxLocalDeliveryDelayMs||0;
      const p=row.clockProbe?.summary();
      if(row.replayProbe)item.replayEvidence=row.replayProbe.summary();
      if(row.outputClockProbe)item.outputTransportClock=row.outputClockProbe.summary();
      if(p)item.transportClock={samples:p.samples,boundarySamples:p.boundarySamples,
        backwardAcross:p.backwardAcross,forwardAcross:p.forwardAcross,
        backwardWithin:p.backwardWithin,forwardWithin:p.forwardWithin,
        signalledDiscontinuities:p.signalledDiscontinuities,
        lastBoundaryDeltaMs:p.lastBoundaryDeltaMs,maxBackwardAcrossMs:p.maxBackwardAcrossMs,maxForwardAcrossMs:p.maxForwardAcrossMs,relativeProgress:p.relativeProgress};
    }
    recentEvents.unshift(item);
    if(recentEvents.length>32)recentEvents.length=32;
    if(['reconnecting','failed','slow_viewer_disconnect','viewer_write_failed','viewer_transport_error'].includes(kind)){
      recentIncidents.unshift(item);
      if(recentIncidents.length>64)recentIncidents.length=64;
    }
    // Optional structured production log sink. Only the known fixed enums
    // and an ephemeral ordinal are transmitted; never the actual source URL.
    try{onEvent({...item})}catch{}
  }
  const counters={providerFailures:0,slowViewerDisconnects:0,
    capacityRejections:0,sourceLimitRejections:0,cooldownRejections:0,
    sourceHandoffs:0,sourceHandoffWaits:0,abandonedViewerRequests:0,
    sourceReleaseStalls:0,upstreamReconnects:0,
    reconnectExhaustions:0,upstreamSessionsOpened:0,
    sourceBytesReceived:0,viewerBytesQueued:0,viewersAccepted:0,
    peakViewersOnOneFeed:0,viewerLimitRejections:0,totalViewerLimitRejections:0,peakTotalViewers:0,
    maxInputChunkBytes:0,maxQueuedAtSlowDisconnectBytes:0,
    initialRetries:0,reconnectRecovered:0,sourceOutages:0,
    recoveryTransportGapSamples:0,maxRecoveryTransportGapMs:0,experimentalRecoveryViewerResets:0,
    viewerWriteFailures:0,viewerTransportErrors:0,
    lateJoinReplays:0,lateJoinReplayBytes:0,bootstrapQueueBudgetSkips:0,
    viewerGroupPaceWaits:0,viewerGroupPaceWaitMs:0,viewerProgressGraceWaits:0,viewerPaceWaits:0,viewerPaceWaitMs:0,maxViewerPaceWaitMs:0,viewerPaceBudgetExhausted:0,staleBootstrapChunksSkipped:0,reconnectDiscontinuityMarkedPids:0,reconnectDiscontinuityInsertedPackets:0,discardedPartialTsBytes:0,adaptiveFlapBackoffs:0,bootstrapAlignmentSkipped:0,bootstrapAlignmentTrimmedBytes:0,keyframeBootstrapSelections:0,keyframeBootstrapFallbacks:0,keyframeBootstrapTrimmedBytes:0,experimentalRemuxWorkersStarted:0,experimentalRemuxFailures:0,experimentalRemuxOutputBytes:0,experimentalRemuxInputResumes:0,experimentalRemuxOutputStalls:0};
  // Fixed allowlist of diagnostic categories. Never report upstream URL,
  // username/password, IP, ticket or exception message in public metrics.
  const failureReasons=Object.create(null);
  const allowedReasons=new Set(['provider_denied','provider_not_media',
    'provider_not_ts','provider_unavailable','fanout_upstream_ended',
    'fanout_read_idle_timeout','relay_private_origin','relay_origin_unresolved',
    'provider_redirect_denied','relay_bad_origin']);
  const keyOf=url=>createHash('sha256').update(url).digest('hex');
  function admittedRetryAfterMs(header){
    // RFC 9110 Retry-After is delta seconds or an HTTP-date. Provider
    // throttling gets a bounded local cooldown; no response text is exposed.
    if(typeof header!=='string'||header.length>96)return 0;
    const value=header.trim();
    let wait=0;
    if(/^\d{1,8}$/.test(value))wait=Number(value)*1000;
    else if(/^[A-Za-z]{3},\s/.test(value)){
      const stamp=Date.parse(value);
      if(Number.isFinite(stamp))wait=stamp-clock();
    }
    return Number.isFinite(wait)&&wait>0?
      Math.min(120000,Math.ceil(wait)):0;
  }
  // Per-source failures are stored as non-reversible hashes only.
  // Limit both memory and upstream retries during source outages.
  function activeCooldown(key){
    const state=cooldowns.get(key);
    if(!state||state.retryAt<=clock())return null;
    return state;
  }
  function noteProviderFailure(key,providerRetryAfterMs=0){
    const last=cooldowns.get(key);
    const failures=Math.min(8,(last?.failures||0)+1);
    const exponential=Math.min(maxProviderCooldownMs,
      providerCooldownMs*Math.pow(2,failures-1));
    // Do not poll a rate-limited licensed source before its bounded
    // Retry-After, even if new viewers repeatedly reconnect.
    const delay=Math.max(exponential,
      Math.min(120000,Math.max(0,providerRetryAfterMs)));
    cooldowns.delete(key);
    cooldowns.set(key,{failures,retryAt:clock()+delay});
    while(cooldowns.size>64)cooldowns.delete(cooldowns.keys().next().value);
    counters.providerFailures++;
  }
  function guardSourceRelease(row){
    if(!row.licensedSourceId||!row.pumpStarted||row.releaseGuarded)return;
    row.releaseGuarded=true;
    const scope=row.licensedSourceId;
    // V6: one reservation per retiring feed, rather than one all-or-nothing
    // source gate. A stalled cancellation consumes only its own licensed slot.
    let pending=pendingSourceReleases.get(scope);
    if(!pending){pending=new Set();pendingSourceReleases.set(scope,pending);}
    pending.add(row);
    void row.upstreamReleasedPromise.then(()=>{
      pending.delete(row);
      const change=sourceReleaseChanges.get(pending);
      if(change){sourceReleaseChanges.delete(pending);change.resolve();}
      if(!pending.size&&pendingSourceReleases.get(scope)===pending)
        pendingSourceReleases.delete(scope);
    });
  }
  function sourceAdmission(scope,quota,key){
    const active=[...feeds.values()].filter(row=>row.licensedSourceId===scope);
    const pending=[...(pendingSourceReleases.get(scope)||[])];
    // Preserve the stricter trusted grant, including during retirement.
    const effectiveQuota=Math.min(quota,...active.map(row=>row.providerMaxConcurrentFeeds),
      ...pending.map(row=>row.providerMaxConcurrentFeeds));
    return {active,pending,effectiveQuota,
      occupied:active.length+pending.length,
      sameKeyPending:pending.find(row=>row.key===key)};
  }
  function closeFeed(key,reason='closed',expectedRow=null){
    const row=feeds.get(key);
    if(!row||(expectedRow&&row!==expectedRow))return;
    // Register release BEFORE removing admission: applies to timer expiry,
    // global pool eviction, same-source handoff and terminal failure alike.
    guardSourceRelease(row);
    feeds.delete(key);clearTimeout(row.idleTimer);
    row.controller.abort();
    if(reason==='idle')event(row,'idle');
    for(const viewer of row.viewers){
      if(!viewer.destroyed&&!viewer.writableEnded)viewerOperation(row,viewer,()=>viewer.end());
    }
    row.viewers.clear();row.state=reason;
    row.recentChunks=[];row.recentBytes=0;
  }
  // A viewer joining an already running TS feed needs recent transport
  // packets (often PAT/PMT and a nearby keyframe). Keep only a small in-memory
  // tail of the CURRENT upstream session, never disk or a separate source GET.
  function pruneRecent(row,now){
    while(row.recentChunks.length&&(row.recentChunks[0].at>now||
      now-row.recentChunks[0].at>lateJoinReplayAgeMs||
      row.recentBytes>lateJoinReplayBytes||row.recentChunks.length>256)){
      row.recentBytes-=row.recentChunks.shift().bytes.length;
    }
  }
  function discardRecent(row){
    row.recentChunks=[];row.recentBytes=0;
  }
  function rememberRecent(row,chunk,receivedAt){
    if(lateJoinReplayBytes===0||!chunk.length)return;
    const now=clock();
    // A chunk delayed by local backpressure is not fresh just because it
    // was recently written. Never give a newly joining viewer that backlog.
    pruneRecent(row,now);
    if(receivedAt>now||now-receivedAt>lateJoinReplayAgeMs){
      counters.staleBootstrapChunksSkipped++;return;
    }
    const value=chunk.length>lateJoinReplayBytes
      ?Buffer.from(chunk.subarray(chunk.length-lateJoinReplayBytes))
      :chunk; // deliver owns this immutable Buffer; do not duplicate every packet.
    row.recentChunks.push({at:receivedAt,bytes:value});
    row.recentBytes+=value.length;
    pruneRecent(row,now);
  }
  // A synchronous write failure belongs to this response, not the shared
  // upstream. Retire only that viewer; never log arbitrary error text.
  function viewerOperation(row,viewer,operation){
    try{operation();return true;}
    catch{
      counters.viewerWriteFailures++;
      event(row,'viewer_write_failed');
      row.viewers.delete(viewer);
      if(!viewer.destroyed){try{viewer.destroy()}catch{}}
      return false;
    }
  }
  function writeViewer(row,viewer,chunk){return viewerOperation(row,viewer,()=>viewer.write(chunk));}
  function replayRecent(row,viewer){
    if(row.state!=='ready'||viewer.destroyed||viewer.writableEnded)return;
    pruneRecent(row,clock());
    let chunks=row.recentChunks.map(item=>item.bytes);
    if(smartBootstrap===true&&chunks.length){
      const aligned=alignedTsBootstrap(chunks);
      if(!aligned.length){counters.bootstrapAlignmentSkipped++;return;}
      counters.bootstrapAlignmentTrimmedBytes+=row.recentBytes-aligned.length;
      if(keyframeBootstrap===true){
        const candidate=keyframeBootstrapSuffix(aligned);
        if(candidate.selected){counters.keyframeBootstrapSelections++;counters.keyframeBootstrapTrimmedBytes+=aligned.length-candidate.bytes.length;}
        else counters.keyframeBootstrapFallbacks++;
        chunks=[candidate.bytes];
      }else chunks=[aligned];
    }
    // Bootstrap is optional, not a reason to evict a just-admitted viewer.
    // In smart mode preflight the entire contiguous suffix before writing
    // any of it. Reserve one live slice for the following provider output.
    // Never truncate a suffix mid-stream to fit a queue or change old viewers.
    if(smartBootstrap===true&&chunks.length){
      const bytes=chunks.reduce((n,chunk)=>n+chunk.length,0);
      if(viewer.writableLength+bytes+128*1024>maxViewerQueueBytes){
        counters.bootstrapQueueBudgetSkips++;return;
      }
    }
    for(const chunk of chunks){
      if(viewer.writableLength+chunk.length>maxViewerQueueBytes){
        counters.slowViewerDisconnects++;
        counters.maxQueuedAtSlowDisconnectBytes=Math.max(counters.maxQueuedAtSlowDisconnectBytes,viewer.writableLength);
        event(row,'slow_viewer_disconnect','',{queuedBytes:viewer.writableLength,incomingBytes:chunk.length});
        row.viewers.delete(viewer);
        if(!viewer.destroyed){try{viewer.destroy()}catch{}}
        return;
      }
      if(!writeViewer(row,viewer,chunk))return;
      counters.viewerBytesQueued+=chunk.length;
      counters.lateJoinReplayBytes+=chunk.length;
    }
    if(chunks.length)counters.lateJoinReplays++;
  }
  function deliver(row,chunk,receivedAt){
    row.lastMediaAt=clock();
    row.maxLocalDeliveryDelayMs=Math.max(row.maxLocalDeliveryDelayMs||0,Math.max(0,row.lastMediaAt-receivedAt));
    // Parse only in-flight MPEG-TS metadata, with a strict memory/CPU cap.
    // Never decode, change a byte, or open an extra connection to the provider.
    if(row.trackInspector&&!row.trackBudgetComplete){
      try{
        const before=row.trackInspector.summary().inspectedBytes;
        const observed=row.trackInspector.push(chunk);
        if(observed.inspectedBytes>before)row.trackInspectedAt=clock();
        if(observed.samplingComplete){
          row.trackBudgetComplete=true;
          // Existing licensed upstream only. No media reads beyond the
          // established feed, and no customer/source identifiers or bytes.
          if(row.licensedSourceId){
            try{onEvent({kind:'passive_ts_program_evidence',at:clock(),
              channel:row.channelNumber,inspectedBytes:observed.inspectedBytes,
              patProgramCount:observed.patProgramCount,
              patProgramEvidence:observed.patProgramEvidence,
              programCountProvesDecodedChannels:false,
              extraProviderRequests:0})}catch{}
          }
        }
      }catch{
        row.trackInspector=null;row.trackInspectedAt=null;
        row.trackBudgetComplete=true;
      }
    }
    // Aggregate-only bandwidth accounting: counts upstream bytes once,
    // outbound bytes as queued writes (not verified network delivery).
    // Asynchronous remux output can contain delayed bytes from the retired
    // source session. Do not cache it as a fresh bootstrap for new viewers.
    // Existing viewers continue receiving the ordered remux output.
    if(!row.remux)rememberRecent(row,chunk,receivedAt);
    let queued=0;
    for(const viewer of [...row.viewers]){
      if(viewer.destroyed||viewer.writableEnded){row.viewers.delete(viewer);continue;}
      // Never let a stalled receiver accumulate unbounded data in memory.
      if(viewer.writableLength+chunk.length>maxViewerQueueBytes){
        counters.slowViewerDisconnects++;
        counters.maxQueuedAtSlowDisconnectBytes=Math.max(counters.maxQueuedAtSlowDisconnectBytes,viewer.writableLength);
        event(row,'slow_viewer_disconnect','',{queuedBytes:viewer.writableLength,incomingBytes:chunk.length});
        row.viewers.delete(viewer);
        if(!viewer.destroyed){try{viewer.destroy()}catch{}}
        continue;
      }
      // write() returning false only signals backpressure, not a dropped
      // client. Retain the connection while its bounded queue drains.
      if(!writeViewer(row,viewer,chunk))continue;
      counters.viewerBytesQueued+=chunk.length;
      queued+=chunk.length;
    }
    if(!row.viewers.size&&!row.idleTimer){
      row.idleTimer=setTimeout(()=>closeFeed(row.key,'idle',row),idleMs);
      row.idleTimer.unref?.();
    }
    return queued;
  }
  // When the ONLY viewer is backpressured, temporarily pace the provider
  // reader instead of killing a healthy decoder during a short startup burst.
  // Never slow healthy peers: as soon as another live viewer joins, resume
  // normal isolation. Bound waiting and retain the same strict queue cap.
  async function paceSoleViewer(row,bytes,pace){
    const started=performance.now();
    let exhausted=false,previousViewer=null,previousQueued=null,progressAt=null;
    try{
      while(!row.controller.signal.aborted&&feeds.get(row.key)===row&&row.viewers.size===1){
        const viewer=row.viewers.values().next().value;
        const queued=viewer.writableLength,now=performance.now();
        if(viewer.destroyed||viewer.writableEnded||queued+bytes<=maxViewerQueueBytes)return;
        if(viewer!==previousViewer){previousViewer=viewer;previousQueued=queued;progressAt=null;}
        // No writes occur in this wait loop. A falling writableLength is
        // local drain evidence, not proof of delivery to the final player.
        if(previousQueued-queued>=32768){progressAt=now;previousQueued=queued;}
        else if(queued>previousQueued)previousQueued=queued;
        let remaining=pace.deadline-now;
        if(remaining<=0&&progressAwarePacing&&!pace.graceUsed&&
           progressAt!==null&&now-progressAt<=500){
          // One bounded grace only for a receiver demonstrably draining.
          // Preserve the original queue cap and multi-viewer isolation;
          // total pacing never exceeds 2.75s per existing 10s window.
          const extra=Math.min(750,2750-(row.viewerPaceWindowMs||0)-(now-started));
          if(extra>0){
            // Share the single grace across every slice in this burst. A
            // second slice must neither lose the remaining grace nor renew it.
            pace.graceUsed=true;pace.deadline=now+extra;remaining=extra;
            counters.viewerProgressGraceWaits++;
          }
        }
        if(remaining<=0){exhausted=true;return;}
        await sleep(Math.min(10,remaining));
      }
    }finally{
      const elapsed=Math.max(0,performance.now()-started);
      counters.viewerPaceWaits++;
      counters.viewerPaceWaitMs+=elapsed;
      counters.maxViewerPaceWaitMs=Math.max(counters.maxViewerPaceWaitMs,elapsed);
      row.viewerPaceWaitMs=(row.viewerPaceWaitMs||0)+elapsed;
      row.viewerPaceWindowMs=(row.viewerPaceWindowMs||0)+elapsed;
      if(exhausted)counters.viewerPaceBudgetExhausted++;
    }
  }
  // Opt-in group grace: if EVERY live response is at its hard queue cap,
  // give the group a very short chance to make room. Stop
  // immediately when any healthy viewer can receive the next slice. Never
  // increase a queue, wait for a single lagging peer, or renew per slice.
  function allViewersBlocked(row,size){
    if(row.viewers.size<2)return false;
    let active=0;
    for(const viewer of row.viewers){
      if(viewer.destroyed||viewer.writableEnded)continue;
      active++;
      if(viewer.writableLength+size<=maxViewerQueueBytes)return false;
    }
    return active>=2;
  }
  async function paceBlockedGroup(row,size,pace){
    const start=performance.now();
    const until=Math.min(pace.deadline,start+250);
    // One short group wait per burst, sharing the existing per-feed window.
    pace.groupUsed=true;
    if(until<=start)return;
    try{
      while(!row.controller.signal.aborted&&feeds.get(row.key)===row&&allViewersBlocked(row,size)){
        const remaining=until-performance.now();
        if(remaining<=0)break;
        await sleep(Math.min(10,remaining));
      }
    }finally{
      const elapsed=Math.max(0,performance.now()-start);
      row.viewerPaceWindowMs=(row.viewerPaceWindowMs||0)+elapsed;
      row.viewerPaceWaitMs=(row.viewerPaceWaitMs||0)+elapsed;
      counters.viewerGroupPaceWaits++;counters.viewerGroupPaceWaitMs+=elapsed;
    }
  }
  // Copy slices so the bootstrap cache cannot retain an oversized backing buffer.
  async function deliverBurst(row,chunk,receivedAt){
    row.lastUpstreamReadAt=receivedAt;
    counters.maxInputChunkBytes=Math.max(counters.maxInputChunkBytes,chunk.length);
    counters.sourceBytesReceived+=chunk.length;
    // Observe the original source clock, before optional discontinuity signalling.
    if(row.clockProbe){try{row.clockProbe.push(chunk,performance.now())}catch{row.clockProbe=null}}
    if(row.replayProbe){try{row.replayProbe.push(chunk)}catch{row.replayProbe=null}}
    if(row.discontinuity){
      const before=row.discontinuity.summary();
      chunk=row.discontinuity.push(chunk);
      const after=row.discontinuity.summary();
      counters.reconnectDiscontinuityMarkedPids+=after.markedPids-before.markedPids;
      counters.reconnectDiscontinuityInsertedPackets+=after.insertedPackets-before.insertedPackets;
    }
    if(row.remux){
      for(let offset=0;offset<chunk.length;offset+=65536){
        if(row.controller.signal.aborted)return 0;
        const input=chunk.subarray(offset,offset+65536);
        // Detect a worker which accepts input indefinitely but emits nothing.
        // Require both sustained time and substantial input, so ordinary
        // demux probing or an idle provider cannot trip this guard alone.
        const now=clock();
        if(row.remuxPendingSince===null||now<row.remuxPendingSince){
          row.remuxPendingSince=now;row.remuxPendingBytes=0;
        }
        row.remuxPendingBytes=Math.min(1024*1024,row.remuxPendingBytes+input.length);
        if(row.remuxPendingBytes>=512*1024&&now-row.remuxPendingSince>=10000){
          counters.experimentalRemuxOutputStalls++;
          counters.experimentalRemuxFailures++;
          row.controller.abort();
          throw Error('remux_output_stalled');
        }
        try{await row.remux.write(input);}
        catch{
          if(!row.controller.signal.aborted){counters.experimentalRemuxFailures++;row.controller.abort();}
          throw Error('remux_input_failed');
        }
      }
      return 0; // Accepted input is not delivered viewer media.
    }
    return deliverOutputBurst(row,chunk,receivedAt);
  }
  async function deliverOutputBurst(row,chunk,receivedAt){
    // Probe the post-adapter transport separately from the raw source.
    // This is not a decoded-video or client-delivery verification.
    if(row.outputClockProbe){try{row.outputClockProbe.push(chunk,performance.now())}catch{row.outputClockProbe=null}}
    const sliceBytes=128*1024;
    // Share one pacing budget across an entire upstream chunk. Previously
    // every slice could wait another two seconds, delaying the live reader.
    let pace=null,queued=0;
    for(let offset=0;offset<chunk.length;offset+=sliceBytes){
      if(row.controller.signal.aborted||feeds.get(row.key)!==row)return queued;
      const size=Math.min(sliceBytes,chunk.length-offset);
      if(row.viewers.size===1&&row.viewers.values().next().value.writableLength+size>maxViewerQueueBytes){
        pace??={deadline:relayViewerPaceDeadline(row,performance.now()),graceUsed:false,groupUsed:false};
        await paceSoleViewer(row,size,pace);
      }else if(groupProgressPacing&&allViewersBlocked(row,size)&&!pace?.groupUsed){
        pace??={deadline:relayViewerPaceDeadline(row,performance.now()),graceUsed:false,groupUsed:false};
        await paceBlockedGroup(row,size,pace);
      }
      if(row.controller.signal.aborted||feeds.get(row.key)!==row)return queued;
      queued+=deliver(row,chunk.length<=sliceBytes?chunk:Buffer.from(chunk.subarray(offset,offset+size)),receivedAt);
      if(offset+size<chunk.length)await yieldIo();
    }
    return queued;
  }
  function nextChunk(reader,limitMs,attemptController,retireReader=null){
    // A provider that opens a connection but never sends more TS data must
    // not hold viewers forever. End this feed; the player can re-request it.
    let timer;
    const timeout=new Promise((_,reject)=>{
      timer=setTimeout(()=>{
        const error=new Error('fanout_read_idle_timeout');
        reject(error);
        // The idle reader is still locked by a pending read(). Retire it
        // before aborting the fetch; abort-first produces a misleading
        // AbortError from cancel() on native Undici streams.
        if(retireReader)retireReader(error);
        else attemptController.abort(error);
      },limitMs);
      timer.unref?.();
    });
    // Zero-byte chunks are not media progress and must not extend the idle
    // budget. Yield on empty chunks so a broken upstream cannot starve timers.
    async function readMedia(){
      for(;;){
        attemptController.signal.throwIfAborted();
        const part=await reader.read();
        if(part.done||part.value?.length)return part;
        await new Promise(resolve=>setImmediate(resolve));
      }
    }
    // A provider body need not respond to fetch's abort signal. Wake the
    // pump immediately on viewer retirement, then confirm reader release
    // via the existing licensed-source guard before allowing replacement.
    const signal=attemptController.signal;
    let onAbort;
    const aborted=new Promise((_,reject)=>{
      onAbort=()=>reject(signal.reason||new Error('fanout_aborted'));
      if(signal.aborted)onAbort();
      else signal.addEventListener('abort',onAbort,{once:true});
    });
    return Promise.race([readMedia(),timeout,aborted]).finally(()=>{
      clearTimeout(timer);signal.removeEventListener('abort',onAbort);
    });
  }
  async function releaseUpstream(reader,response,{confirmed:startedRelease=null,abort=null}={}){
    // For an active Node fetch body, aborting the signal *before* reader.cancel()
    // makes cancel reject AbortError even after the TCP connection closes. The
    // old false-negative then permanently quarantined a one-feed provider.
    // Cancel the body first, confirm the result, and only then abort the
    // request signal. A stalled cancellation still fails closed: never claim
    // a licensed slot was freed based solely on a timer or AbortError.
    if(!reader&&!response?.body){
      if(abort)abort();
      return {confirmed:Promise.resolve(true),settled:true};
    }
    const confirmed=startedRelease||Promise.resolve().then(()=>reader?
      reader.cancel():response.body.cancel()).then(()=>true,()=>false);
    let timer;
    try{
      const settled=await Promise.race([
        confirmed.then(ok=>({done:true,ok})),
        new Promise(resolve=>{timer=setTimeout(()=>resolve({done:false}),250);})
      ]);
      return {confirmed,settled:settled.done&&settled.ok===true};
    }finally{
      if(timer)clearTimeout(timer);
      if(abort)abort();
      if(reader)try{reader.releaseLock()}catch{}
    }
  }
  async function pump(row){
    let everDelivered=false,everInputAccepted=false,failedAttempts=0,initialFailures=0;
    let remuxTask=null,stopRemux=null,ownsScopedWorker=false;
    let reopening=false,shortEnds=0;
    const pendingReleases=[];
    let hold;
    try{
      try{hold=await acquireIngressHold()}catch{}
      if(!hold?.ok){
        for(const viewer of row.viewers){if(!viewer.headersSent&&!viewer.destroyed&&!viewer.writableEnded){viewerOperation(row,viewer,()=>{viewer.writeHead(503,{'retry-after':'3','cache-control':'no-store'});viewer.end('fanout_ingress_unavailable')})}}
        return;
      }
      if(experimentalRemuxFactory!==null&&(!scopedRemux||row.licensedSourceId===remuxScope)){
        // Keep the reservation through process termination, even if the
        // feed has already been removed from the active feed map.
        if(row.controller.signal.aborted||!row.viewers.size)return;
        if(scopedRemux&&scopedWorkerReserved){
          for(const viewer of row.viewers){
            if(!viewer.headersSent&&!viewer.destroyed&&!viewer.writableEnded){
              viewerOperation(row,viewer,()=>{viewer.writeHead(503,{'retry-after':'3','cache-control':'no-store'});
              viewer.end('fanout_remux_canary_busy');});
            }
          }
          return;
        }
        if(scopedRemux){scopedWorkerReserved=true;ownsScopedWorker=true;}
        try{
          row.remux=experimentalRemuxFactory();
          row.remuxPendingBytes=0;row.remuxPendingSince=null;
          counters.experimentalRemuxWorkersStarted++;
          row.outputClockProbe?.beginSession();
          stopRemux=()=>{void row.remux.stop();};
          row.controller.signal.addEventListener('abort',stopRemux,{once:true});
          if(row.controller.signal.aborted)stopRemux();
          remuxTask=(async()=>{
            try{
              for await(const chunk of row.remux.output){
                if(row.controller.signal.aborted)break;
                if(!chunk.length)continue;
                row.remuxPendingBytes=0;row.remuxPendingSince=null;
                counters.experimentalRemuxOutputBytes+=chunk.length;
                const queued=await deliverOutputBurst(row,Buffer.from(chunk),clock());
                if(queued>0&&!everDelivered){everDelivered=true;recordLatency('startup',row.admittedAt);}
              }
              // A worker exit is terminal for this experimental feed.
              // Never switch a live response back to raw timestamps.
              if(!row.controller.signal.aborted)throw Error('remux_output_closed');
            }catch{
              if(!row.controller.signal.aborted){counters.experimentalRemuxFailures++;row.controller.abort();}
            }
          })();
        }catch{
          counters.experimentalRemuxFailures++;
          row.controller.abort();
        }
      }
      while(!row.controller.signal.aborted&&row.viewers.size){
        let reader=null,response=null,retry=false,firstMediaAt=null,lastMediaAt=null;
        let receivedBytes=0,declaredBytes=null,framing='unknown',status=null,hops=0;
        const attemptController=new AbortController();
        let releaseStarted=null;
        const beginRelease=()=>{
          if(releaseStarted)return releaseStarted;
          if(!reader&&!response?.body)return null;
          releaseStarted=Promise.resolve().then(()=>reader?
            reader.cancel():response.body.cancel()).then(()=>true,()=>false);
          return releaseStarted;
        };
        const stopAttempt=()=>{
          // Retiring an idle/changed channel must cancel its active stream
          // before aborting the fetch; that is the only path that confirms
          // normal Undici cancellation under a single-feed licence.
          const release=beginRelease();
          if(!release){attemptController.abort();return;}
          const timer=setTimeout(()=>attemptController.abort(),250);
          timer.unref?.();
          void release.finally(()=>{
            clearTimeout(timer);
            attemptController.abort();
          });
        };
        row.controller.signal.addEventListener('abort',stopAttempt,{once:true});
        try{
          // Provider-issued TS redirects are validated at every hop; no
          // arbitrary origin hops and no source credential headers.
          let target=await assertPublicMediaUrl(row.sourceUrl,{lookup});
          attemptController.signal.throwIfAborted();
          const originalOrigin=target.origin;
          let crossOriginHops=0,redirectCount=0;
          while(true){
            attemptController.signal.throwIfAborted();
            const headerTimer=setTimeout(()=>attemptController.abort(),firstByteTimeoutMs);
            headerTimer.unref?.();
            try{
              response=await fetchImpl(target,{redirect:'manual',signal:attemptController.signal,
                headers:{accept:'video/mp2t,application/octet-stream;q=0.9,*/*;q=0.5',
                  'accept-encoding':'identity','user-agent':'BLOFY-STREAM-Fanout/1.0'}});
            }finally{clearTimeout(headerTimer)}
            attemptController.signal.throwIfAborted();
            if(![301,302,303,307,308].includes(response.status))break;
            const location=response.headers.get('location');
            if(!location||redirectCount>=3)throw Error('provider_redirect_denied');
            const next=await assertPublicMediaUrl(new URL(location,target).href,{lookup});
            // A licensed CDN redirect must never reduce HTTPS transport
            // security or point back into Railway/private address space.
            if(target.protocol==='https:'&&next.protocol!=='https:')
              throw Error('provider_redirect_denied');
            if(next.origin!==target.origin){
              const allowedOrigin=row.allowProviderCdn===true?
                originalOrigin:approvedRedirectOrigin;
              if(originalOrigin!==allowedOrigin||crossOriginHops>=1)
                throw Error('provider_redirect_denied');
              crossOriginHops++;
            }
            // Do not let a stalled redirect response hold all viewers
            // indefinitely or open a second licensed upstream connection.
            const redirectedRelease=await releaseUpstream(null,response);
            response=null;
            if(!redirectedRelease.settled){
              if(row.licensedSourceId){
                pendingReleases.push(redirectedRelease.confirmed);
                counters.sourceReleaseStalls++;
              }
              throw Error('provider_redirect_denied');
            }
            attemptController.signal.throwIfAborted();
            target=next;redirectCount++;
          }
          // Capture numeric HTTP status even when the upstream rejects a
          // reconnect. Never expose its headers, URL or credentials.
          status=response.status;hops=redirectCount;
          if(!response.ok||!response.body){
            if([401,403,404,429,456].includes(response.status)){
              if(response.status===429)
                row.providerRetryAfterMs=admittedRetryAfterMs(
                  response.headers.get('retry-after'));
              throw Error('provider_denied');
            }
            throw Error('provider_unavailable');
          }
          const contentType=String(response.headers.get('content-type')||'').toLowerCase();
          if(/^(text\/|application\/(?:json|xml))/.test(contentType))
            throw Error('provider_not_media');
          // Keep only numeric length and fixed framing classes; never record
          // the original headers, URL, redirect destination or credentials.
          const length=response.headers.get('content-length');
          const encoding=response.headers.get('content-encoding');
          const transfer=response.headers.get('transfer-encoding');
          if((!encoding||encoding.toLowerCase()==='identity')&&
             !transfer&&length!==null&&/^\d{1,16}$/.test(length)&&Number.isSafeInteger(Number(length))){
            declaredBytes=Number(length);framing='content_length';
          }else if(transfer?.toLowerCase()==='chunked')framing='chunked';
          reader=response.body.getReader();
          const first=await nextChunk(reader,firstByteTimeoutMs,attemptController,stopAttempt);
          if(first.done||!first.value?.length||first.value[0]!==0x47)
            throw Error('provider_not_ts');
          counters.upstreamSessionsOpened++;
          row.sourceStarts++;
          row.clockProbe?.beginSession();
          if(!row.remux)row.outputClockProbe?.beginSession();
          row.replayProbe?.beginSession();
          if(reconnectDiscontinuity===true)row.discontinuity=createTsReconnectDiscontinuity({mark:everDelivered||everInputAccepted});
          // Every accepted upstream session may have a different MPEG-TS
          // program/codec after a permitted reconnect. Evidence is scoped
          // to current publisher only, not the previously connected origin.
          row.trackInspector=createTsAudioInspector();
          row.trackInspectedAt=null;
          row.trackBudgetComplete=false;
          // Never replay bytes from a previous provider session into a new
          // TS program/codec after reconnect.
          row.recentChunks=[];row.recentBytes=0;
          const previousDeliveryAt=row.lastMediaAt;
          if(reopening&&previousDeliveryAt!==null){
            const gap=clock()-previousDeliveryAt;
            if(Number.isFinite(gap)&&gap>=0){
              counters.recoveryTransportGapSamples++;
              counters.maxRecoveryTransportGapMs=Math.max(counters.maxRecoveryTransportGapMs,gap);
              row.lastRecoveryTransportGapMs=gap;
              // Only reset viewers already receiving the retired session.
              // Never drop arbitrary TS bytes or open another provider GET.
              if(experimentalResetAfterRecoveryGapMs!==null){
                for(const viewer of [...row.viewers]){
                  const v=viewerRecoveryGaps.get(viewer);
                  if(!v||v.joinedAt>previousDeliveryAt||!viewer.headersSent||viewer.destroyed||viewer.writableEnded)continue;
                  v.gapMs=Math.min(Number.MAX_SAFE_INTEGER,v.gapMs+gap);
                  if(v.gapMs>=experimentalResetAfterRecoveryGapMs){
                    counters.experimentalRecoveryViewerResets++;
                    event(row,'experimental_recovery_viewer_reset','',{transportGapMs:gap,cumulativeTransportGapMs:v.gapMs});
                    row.viewers.delete(viewer);try{viewer.destroy()}catch{}
                  }
                }
              }
            }
          }
          if(row.sourceStarts===1)event(row,'connected');
          // Viewers retain their HTTP response during a permitted sequential
          // upstream reconnect, preventing an automatic full-screen exit.
          row.state='ready';
          if(!row.startedAt)row.startedAt=clock();
          // A single initial packet does not prove the provider is healthy.
          // Preserve exponential cool-down across short 1-2s flap loops.
          for(const viewer of row.viewers){
            if(viewer.destroyed||viewer.writableEnded){row.viewers.delete(viewer);continue;}
            if(!viewer.headersSent)viewerOperation(row,viewer,()=>viewer.writeHead(200,{
              'content-type':'video/mp2t','cache-control':'no-store',
              'referrer-policy':'no-referrer','x-frame-options':'DENY',
              'x-content-type-options':'nosniff'}));
          }
          // A split first TS packet may be buffered by the adapter. Do not
          // report recovery until actual media was queued for a viewer.
          let deliveredThisSession=false;
          const queueMedia=async value=>{
            receivedBytes+=value.byteLength;
            const queued=await deliverBurst(row,Buffer.from(value),clock());
            if(row.remux){
              if(!row.controller.signal.aborted){everInputAccepted=true;
                if(reopening){counters.experimentalRemuxInputResumes++;reopening=false;}}
              return;
            }
            if(queued>0&&!deliveredThisSession){
              deliveredThisSession=true;
              if(!everDelivered)recordLatency('startup',row.admittedAt);
              else if(reopening&&previousDeliveryAt!==null)recordLatency('recovery',previousDeliveryAt);
              everDelivered=true;
              if(reopening&&!row.controller.signal.aborted&&row.viewers.size){
                counters.reconnectRecovered++;reopening=false;
                event(row,'recovered');
              }
            }
          };
          firstMediaAt=lastMediaAt=clock();
          await queueMedia(first.value);
          while(!row.controller.signal.aborted){
            const part=await nextChunk(reader,readIdleTimeoutMs,attemptController,stopAttempt);
            if(part.done){
              if(row.viewers.size)throw Error('fanout_upstream_ended');
              break;
            }
            if(part.value?.length){
              lastMediaAt=clock();
              await queueMedia(part.value);
              if(lastMediaAt-firstMediaAt>=8000)cooldowns.delete(row.key);
            }
          }
          if(!row.viewers.size||row.controller.signal.aborted)break;
        }catch(error){
          if(row.controller.signal.aborted||!row.viewers.size)break;
          const message=String(error?.message||'');
          const reason=allowedReasons.has(message)?message:'other_transport';
          failureReasons[reason]=(failureReasons[reason]||0)+1;
          row.lastFailureReason=reason;
          row.lastUpstreamEnd={reason,status,framing,declaredBytes,receivedBytes,redirectHops:hops,
            lengthMatched:declaredBytes===null?null:receivedBytes===declaredBytes};
          row.lastUpstreamMediaDurationMs=firstMediaAt===null||lastMediaAt===null
            ?null:Math.max(0,lastMediaAt-firstMediaAt);
          // A failed DNS resolution can be temporary, unlike an explicitly
          // private address or invalid redirect. Retry only within the
          // existing sequential budget; validate again before any GET.
          const transient=['provider_unavailable','other_transport','fanout_read_idle_timeout','relay_origin_unresolved'];
          // Do not retry permanent HTTP responses in the extended mode.
          if(extendedRecovery&&reason==='provider_unavailable'&&status!==408&&!(status>=500&&status<=599))transient.shift();
          // A transient initial upstream 5xx or transport reset may succeed
          // on ONE bounded sequential retry. Never retry source access denial,
          // malformed media, private addresses or redirect violations.
          const hadMedia=everDelivered||everInputAccepted;
          const transientInitial=!hadMedia&&
            transient.includes(reason)&&initialFailures<initialTransientRetries;
          const canReconnect=reconnectOnUpstreamEnd===true&&
            hadMedia&&maxReconnectAttempts>0&&
            (transient.includes(reason)||reason==='fanout_upstream_ended');
          // Only a sustained interval of delivered media resets the retry budget.
          // Connection setup time and idle stalls are not healthy playback.
          if(firstMediaAt!==null&&lastMediaAt-firstMediaAt>=8000)failedAttempts=0;
          if(transientInitial){
            initialFailures++;retry=true;counters.initialRetries++;
          }else if(canReconnect&&failedAttempts<maxReconnectAttempts){
            failedAttempts++;retry=true;reopening=true;
            row.state='reconnecting';
            // No viewer may replay the retired publisher's cached media.
            // Release that memory immediately, including during DNS or backoff.
            discardRecent(row);
            row.reconnects++;
            event(row,'reconnecting',reason);
            counters.upstreamReconnects++;
          }else{
            if(canReconnect)counters.reconnectExhaustions++;
            if(row.viewers.size){
              noteProviderFailure(row.key,row.providerRetryAfterMs);counters.sourceOutages++;
              event(row,'failed',reason);
            }
            for(const viewer of row.viewers){
              if(viewer.destroyed||viewer.writableEnded)continue;
              viewerOperation(row,viewer,()=>{
                if(!viewer.headersSent){
                  viewer.writeHead(502,{'content-type':'application/json','cache-control':'no-store'});
                  viewer.end('{"ok":false,"code":"fanout_source_unavailable"}');
                }else viewer.end();
              });
            }
          }
        }finally{
          if(row.discontinuity){
            row.discontinuity.finish();
            counters.discardedPartialTsBytes+=row.discontinuity.summary().discardedPartialBytes;
            row.discontinuity=null;
          }
          // Do NOT abort before cancel: with native Node fetch that can reject
          // cancel() with AbortError and falsely reserve a provider slot forever.
          const cleanup=await releaseUpstream(reader,response,{
            confirmed:beginRelease(),abort:()=>attemptController.abort()
          });
          row.controller.signal.removeEventListener('abort',stopAttempt);
          if(!cleanup.settled&&row.licensedSourceId){
            // Only the explicitly licensed, upstream-quota-scoped feeds
            // must fail closed until actual provider release is confirmed.
            // Independent unscoped streams keep their existing bounded
            // retry behavior, without claiming a shared provider slot.
            pendingReleases.push(cleanup.confirmed);
            counters.sourceReleaseStalls++;
            retry=false;
          }
        }
        if(!retry)break;
        const retryNumber=(everDelivered||everInputAccepted)?failedAttempts:initialFailures;
        let delay=relayRetryDelayMs(retryNumber,row.channelNumber,feeds.size,row.lastFailureReason,row.lastUpstreamMediaDurationMs);
        if(adaptiveFlapPacing===true&&(everDelivered||everInputAccepted)){
          shortEnds=relayFlapStreak(shortEnds,row.lastFailureReason,row.lastUpstreamMediaDurationMs,row.lastUpstreamEnd?.status);
          const paced=relayFlapDelayMs(delay,shortEnds);
          if(paced>delay)counters.adaptiveFlapBackoffs++;
          delay=paced;
        }
        if(extendedRecovery&&(everDelivered||everInputAccepted))
          delay=relayOutageDelayMs(delay,retryNumber,row.channelNumber,feeds.size,row.lastFailureReason,row.lastUpstreamEnd?.status);
        row.lastRetryDelayMs=delay;
        try{await sleep(delay,undefined,{signal:row.controller.signal});}
        catch(error){if(!row.controller.signal.aborted)throw error;break;}
      }
    }finally{
      if(row.remux){
        if(stopRemux)row.controller.signal.removeEventListener('abort',stopRemux);
        row.controller.abort();
        await row.remux.stop();
        if(remuxTask)await remuxTask;
      }
      if(ownsScopedWorker)scopedWorkerReserved=false;
      if(pendingReleases.length){
        // A resolved cancellation is the only condition that releases
        // a quarantined source. Do not open fresh source GETs after a
        // rejected/hanging cleanup; a service restart may be needed.
        const confirmed=Promise.all(pendingReleases).then(results=>{
          if(results.every(Boolean))return true;
          return new Promise(()=>{});
        });
        void confirmed.then(()=>{row.signalUpstreamReleased?.();if(hold?.ok)void Promise.resolve().then(()=>hold.close()).catch(()=>{});});
        guardSourceRelease(row);
      }else{
        row.signalUpstreamReleased?.();
        if(hold?.ok)void Promise.resolve().then(()=>hold.close()).catch(()=>{});
      }
      closeFeed(row.key,'closed',row);
    }
  }
  const waitForPendingRelease=createPendingReleaseWaiter();
  async function handle(req,res,sourceUrl,{allowProviderCdn=false,
    licensedSourceId=null,providerMaxConcurrentFeeds=null}={}){
    if(rejectDuringDrain(res))return;
    if(req.method==='HEAD'){
      res.writeHead(200,{'content-type':'video/mp2t','cache-control':'no-store',
        'referrer-policy':'no-referrer','x-frame-options':'DENY',
        'x-content-type-options':'nosniff'});res.end();return;
    }
    if(req.method!=='GET'){
      res.writeHead(405,{allow:'GET, HEAD'});res.end();return;
    }
    const url=await assertPublicMediaUrl(sourceUrl,{lookup});
    // DNS validation and provider handoff are asynchronous. During quick
    // channel-zapping, the player may leave before admission completes.
    // Never start a new source feed or occupy a viewer slot for a dead HTTP
    // response. Node may mark a finished GET request stream as destroyed
    // while its response remains healthy; check response state instead.
    const viewerGone=()=>res.destroyed||res.writableEnded||req.aborted===true;
    if(viewerGone()){counters.abandonedViewerRequests++;return;}
    if(rejectDuringDrain(res))return;
    // Different signed provider-redirect scopes must NOT merge into the
    // same feed, even when their upstream URL is identical. Two granted
    // viewers still share exactly one feed under the same licensed scope.
    const sourceScope=typeof licensedSourceId==='string'&&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(licensedSourceId)&&
      Number.isSafeInteger(providerMaxConcurrentFeeds)&&
      providerMaxConcurrentFeeds>=1&&providerMaxConcurrentFeeds<=64
      ?licensedSourceId.toLowerCase():null;
    const sourceQuota=sourceScope?providerMaxConcurrentFeeds:null;
    // Channel identity includes source authorization scope, so unrelated
    // distributors can never accidentally merge on the same provider URL.
    const key=keyOf(url.href+'\\0'+(allowProviderCdn?'licensed':'ordinary')+
      (sourceScope?'\\0'+sourceScope:''));
    let row=feeds.get(key);
    // Existing healthy readers are never affected by a cool-down
    // recorded for a previous failed feed.
    if(!row){
      const block=activeCooldown(key);
      if(block){
        counters.cooldownRejections++;
        const retrySeconds=Math.max(1,Math.ceil((block.retryAt-clock())/1000));
        res.writeHead(503,{'retry-after':String(retrySeconds),
          'cache-control':'no-store','content-type':'application/json'});
        res.end('{"ok":false,"code":"fanout_source_cooling_down"}');
        return;
      }
    }
    if(!row&&sourceScope){
      let state=sourceAdmission(sourceScope,sourceQuota,key);
      // Keep warm idle feeds when there is actual spare capacity. At the
      // limit, reclaim at most one unused feed, never a customer's stream.
      if(!state.sameKeyPending&&state.occupied>=state.effectiveQuota&&
         state.active.length>=state.effectiveQuota){
        const idle=state.active.filter(old=>old.viewers.size===0&&old.idleTimer)
          .sort((a,b)=>a.admittedAt-b.admittedAt)[0];
        if(idle){
          closeFeed(idle.key,'idle',idle);counters.sourceHandoffs++;
          state=sourceAdmission(sourceScope,sourceQuota,key);
        }
      }
      // A retry for the same channel must not create a second provider
      // session while the previous one is still being cancelled.
      const needsRelease=()=>state.sameKeyPending||
        (state.occupied>=state.effectiveQuota&&state.active.length<state.effectiveQuota);
      // An unrelated release can free capacity even if the oldest slot is
      // permanently stuck. Use a monotonic total deadline, not 1.5s per slot.
      const waitDeadline=performance.now()+1500;
      while(!row&&needsRelease()){
        const remaining=Math.ceil(waitDeadline-performance.now());
        if(remaining<=0)break;
        const signal=state.sameKeyPending
          ?state.sameKeyPending.upstreamReleasedPromise:nextSourceRelease(sourceScope);
        counters.sourceHandoffWaits++;
        const changed=await waitForPendingRelease(signal,res,viewerGone,remaining);
        if(viewerGone()){counters.abandonedViewerRequests++;return;}
        if(rejectDuringDrain(res))return;
        row=feeds.get(key);
        state=sourceAdmission(sourceScope,sourceQuota,key);
        if(!changed)break;
      }
      if(!row&&(state.sameKeyPending||
        (state.occupied>=state.effectiveQuota&&state.active.length<state.effectiveQuota))){
        res.writeHead(503,{'retry-after':'1','cache-control':'no-store',
          'content-type':'application/json'});
        res.end('{"ok":false,"code":"fanout_source_handoff_pending"}');
        return;
      }
      if(!row&&state.occupied>=state.effectiveQuota){
        counters.sourceLimitRejections++;
        res.writeHead(503,{'retry-after':'2','cache-control':'no-store',
          'content-type':'application/json','referrer-policy':'no-referrer'});
        res.end('{"ok":false,"code":"fanout_source_channel_limit"}');
        return;
      }
    }
    if(viewerGone()){counters.abandonedViewerRequests++;return;}
    if(rejectDuringDrain(res))return;
    if(row&&row.viewers.size>=maxViewersPerFeed){
      counters.capacityRejections++;counters.viewerLimitRejections++;
      res.writeHead(503,{'retry-after':'3'});res.end('fanout_viewer_limit');return;
    }
    // Process-wide budget is checked before allocating a feed, with no await
    // between this count and viewer admission. Existing viewers are untouched.
    const totalViewers=[...feeds.values()].reduce((n,item)=>n+item.viewers.size,0);
    if(totalViewers>=maxTotalViewers){
      counters.capacityRejections++;counters.totalViewerLimitRejections++;
      res.writeHead(503,{'retry-after':'3'});res.end('fanout_total_viewer_limit');return;
    }
    if(!row){
      // During rapid channel zapping, old feeds remain alive for idleMs
      // after their last viewer leaves. Reclaim ONLY those idle feeds if
      // the pool is full. Never evict a stream serving real viewers.
      if(occupiedFeedSlots()>=maxFeeds&&feeds.size>=maxFeeds){
        for(const [oldKey,oldRow] of feeds){
          if(oldRow.viewers.size===0&&oldRow.idleTimer){
            closeFeed(oldKey,'idle',oldRow);
            // Retiring a licensed feed does not immediately free capacity.
            // Never evict multiple idle feeds for one unconfirmed slot.
            break;
          }
        }
      }
      if(occupiedFeedSlots()>=maxFeeds){
        counters.capacityRejections++;
        res.writeHead(503,{'retry-after':'3'});res.end('fanout_capacity_reached');return;
      }
      // Signal only after the previous real provider connection has been
      // released; this is not a timing guess or a fixed reconnect sleep.
      let signalUpstreamReleased;
      const upstreamReleasedPromise=new Promise(resolve=>{
        signalUpstreamReleased=resolve;
      });
      row={key,sourceUrl:url.href,viewers:new Set(),controller:new AbortController(),
        upstreamReleasedPromise,signalUpstreamReleased,
        allowProviderCdn:allowProviderCdn===true,
        licensedSourceId:sourceScope,
        providerMaxConcurrentFeeds:sourceQuota,
        // Numbers are temporary and reset on every deployment; the operator
        // can spot failures without exposing sensitive provider credentials.
        channelNumber:++feedSequence,reconnects:0,sourceStarts:0,lastMediaAt:null,
        state:'starting',idleTimer:null,startedAt:null,admittedAt:clock(),providerRetryAfterMs:0,
        trackInspector:createTsAudioInspector(),trackInspectedAt:null,
        trackBudgetComplete:false,recentChunks:[],recentBytes:0,clockProbe:createTsClockProbe(),outputClockProbe:outputClockEvidence===true?createTsClockProbe():null,replayProbe:replayEvidence===true?createTsReplayProbe():null};
      feeds.set(key,row);
    }
    // A newly accepted, stricter trusted grant must constrain subsequent
    // admissions even when the viewer joins an already shared channel.
    // Never disconnect existing viewers solely due to a quota change.
    if(sourceScope)row.providerMaxConcurrentFeeds=Math.min(row.providerMaxConcurrentFeeds,sourceQuota);
    if(row.idleTimer){clearTimeout(row.idleTimer);row.idleTimer=null;}
    row.viewers.add(res);
    if(experimentalResetAfterRecoveryGapMs!==null)viewerRecoveryGaps.set(res,{joinedAt:clock(),gapMs:0});
    counters.viewersAccepted++;
    counters.peakTotalViewers=Math.max(counters.peakTotalViewers,totalViewers+1);
    counters.peakViewersOnOneFeed=Math.max(counters.peakViewersOnOneFeed,row.viewers.size);
    const onClose=()=>{
      row.viewers.delete(res);
      if(feeds.get(row.key)===row&&!row.viewers.size&&!row.idleTimer){
        row.idleTimer=setTimeout(()=>closeFeed(row.key,'idle',row),idleMs);
        row.idleTimer.unref?.();
      }
    };
    // ServerResponse may emit an asynchronous socket/write error after a
    // successful write(). Keep it local to this response, including while
    // the source is waiting for data. Repeated errors remain harmless.
    res.on('error',()=>{
      if(row.viewers.has(res)){
        counters.viewerTransportErrors++;
        event(row,'viewer_transport_error');
        onClose();
      }
      if(!res.destroyed){try{res.destroy()}catch{}}
    });
    res.once('close',onClose);
    if(row.state==='ready'){
      if(viewerOperation(row,res,()=>res.writeHead(200,{'content-type':'video/mp2t','cache-control':'no-store',
        'referrer-policy':'no-referrer','x-frame-options':'DENY',
        'x-content-type-options':'nosniff'})))replayRecent(row,res);
    }
    if(row.state==='starting'&&!row.pumpStarted&&
      row.viewers.size>=minViewersToStart){
      row.pumpStarted=true;void pump(row);
    }
  }
  return {handle,stats:()=>{
    // Background operator sampling also expires old tails when no new bytes
    // arrive. This keeps reported cache occupancy honest during stalls.
    const now=clock();
    for(const row of feeds.values())pruneRecent(row,now);
    return {activeFeeds:feeds.size,
    viewers:[...feeds.values()].reduce((n,row)=>n+row.viewers.size,0),
    // This media instance enforces its licensed channel quota locally.
    // Scaling replicas without a single shared origin / distributed lease
    // must never be advertised as more upstream capacity.
    quotaScope:'one_media_process',crossReplicaQuotaGuaranteed:false,
    sourceCollisionEvidence:liveAccountCollisionEvidence(feeds.values()),
    progressAwarePacingEnabled:progressAwarePacing,
    groupProgressPacingEnabled:groupProgressPacing,
    experimentalRecoveryResetEnabled:experimentalResetAfterRecoveryGapMs!==null,
    cooldownFeeds:[...cooldowns.values()].filter(v=>v.retryAt>clock()).length,
    ...counters,failureReasons:{...failureReasons},
    mediaLatency:{scope:'shared_ts_transport_only',decodedVideoVerified:false,
      windowMs:3600000,maxSamplesPerKind:64,
      admissionToFirstBytes:latencySummary('startup'),lastBytesToRecoveredBytes:latencySummary('recovery')},
    // Up to maxFeeds (64) active sources, 32 general events and 64 fault events:
    // no URLs, credentials, subscriber identifiers or IP addresses.
    channels:[...feeds.values()].map(row=>({
      channel:row.channelNumber,state:row.state,viewers:row.viewers.size,
      sourceStarts:row.sourceStarts,reconnects:row.reconnects,
      lastFailureReason:row.lastFailureReason??null,
      lastUpstreamEnd:row.lastUpstreamEnd?{...row.lastUpstreamEnd}:null,
      lastUpstreamMediaDurationMs:row.lastUpstreamMediaDurationMs??null,
      lastRetryDelayMs:row.lastRetryDelayMs??null,
      lastRecoveryTransportGapMs:row.lastRecoveryTransportGapMs??null,
      viewerPaceWaitMs:Math.round(row.viewerPaceWaitMs||0),
      maxLocalDeliveryDelayMs:row.maxLocalDeliveryDelayMs||0,
      lastUpstreamReadAgeMs:row.lastUpstreamReadAt==null?null:Math.max(0,clock()-row.lastUpstreamReadAt),
      transportClock:row.clockProbe?.summary()??null,
      ...(row.outputClockProbe?{outputTransportClock:row.outputClockProbe.summary()}:{}),
      replayEvidence:row.replayProbe?.summary()??null,
      lastMediaAgeMs:row.lastMediaAt===null?null:Math.max(0,clock()-row.lastMediaAt),
      activeForMs:row.startedAt===null?null:Math.max(0,clock()-row.startedAt),
      trackInspectedAt:row.trackInspectedAt,
      audio:row.trackInspector?row.trackInspector.summary():{
        status:'unavailable',audioCodecs:[],videoCodecs:[],
        hasAudioStream:false,decodedAudio:false}
    })),
    events:recentEvents.map(item=>({...item})),
    recentIncidents:recentIncidents.map(item=>({...item})),
    maxFeeds,maxViewersPerFeed,maxTotalViewers,maxViewerQueueBytes,
    pendingSourceHandoffs:pendingSourceReleases.size,
    sourceCoreVersion:'6.0',
    pendingSourceReleaseSlots:retiringLicensedSlots(),
    occupiedFeedSlots:occupiedFeedSlots(),
    reservedLicensedFeedSlots:[...feeds.values()].filter(row=>row.licensedSourceId).length+
      [...pendingSourceReleases.values()].reduce((n,rows)=>n+rows.size,0),
    lateJoinReplayLimitBytes:lateJoinReplayBytes,
    lateJoinReplayAgeMs,
    bufferedBootstrapBytes:[...feeds.values()].reduce((n,row)=>n+(row.recentBytes||0),0)}},
    drain:()=>{draining=true;for(const key of [...feeds.keys()])closeFeed(key)},
    close:()=>{for(const key of [...feeds.keys()])closeFeed(key)}};
}

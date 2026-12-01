// Real FFmpeg-generated fixtures only. No provider connections or customer data.
import {execFileSync} from 'node:child_process';
import {createStreamingTsRemux} from '../src/streaming-ts-remux.mjs';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createServer,get as httpGet} from 'node:http';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import {createLiveFanout} from '../src/live-fanout.mjs';
import assert from 'node:assert/strict';
import {createTsClockProbe} from '../src/ts-clock-probe.mjs';
import {createTsReplayProbe} from '../src/ts-replay-probe.mjs';
import {createTsReconnectDiscontinuity} from '../src/ts-reconnect-discontinuity.mjs';
const dir=mkdtempSync(join(tmpdir(),'blofy-v5-'));
const cmd=(name,args)=>execFileSync(name,args,{timeout:30000,maxBuffer:8*1024*1024,stdio:['ignore','pipe','pipe']});
function fixture(name,filter,seconds=4){
  const path=join(dir,name+'.ts');
  cmd('ffmpeg',['-hide_banner','-loglevel','error','-y','-f','lavfi','-i',
    'testsrc2=size=320x180:rate=25','-f','lavfi','-i','sine=frequency=440:sample_rate=48000',
    '-t',String(seconds),'-vf',filter,'-c:v','libx264','-threads','1','-preset','ultrafast','-g','25','-bf','0',
    '-b:v','300k','-maxrate','300k','-bufsize','300k','-c:a','aac','-b:a','64k',
    '-muxrate','550k','-f','mpegts',path]);
  // Validate actual decoded frames and audio, not only sync bytes.
  const hashes=cmd('ffmpeg',['-v','error','-i',path,'-map','0:v:0','-f','framemd5','-']).toString()
    .split('\n').filter(l=>/^\s*\d+,/.test(l)).map(l=>l.split(',').at(-1).trim());
  assert.equal(hashes.length,seconds*25);
  cmd('ffmpeg',['-v','error','-xerror','-i',path,'-map','0:a:0','-f','null','-']);
  return {bytes:readFileSync(path),hashes,path};
}
function feed(probe,b){probe.beginSession();for(let i=0;i<b.length;i+=7919)probe.push(b.subarray(i,i+7919));}
function check(a,b,expectReplay){
  const clock=createTsClockProbe(),replay=createTsReplayProbe();
  for(const f of [a,b]){feed(clock,f.bytes);feed(replay,f.bytes);}
  const c=clock.summary(),r=replay.summary();
  assert.ok(c.boundarySamples>=1);
  assert.ok(c.backwardAcross>=1,'independent MPEG-TS clock reset must be observed');
  assert.equal(c.backwardWithin,0);
  assert.ok(r.comparedWindows>0,'video payload overlap probe needs actual windows');
  if(expectReplay){
    assert.deepEqual(a.hashes,b.hashes);
    assert.ok(r.matchedWindows>0,'exact replay must be observed');
  }else{
    assert.notDeepEqual(a.hashes,b.hashes);
    assert.equal(r.matchedWindows,0,'clock reset alone must not be called video replay');
  }
  // Existing output discontinuity adapter must retain all source elementary
  // payload bytes; it does not guarantee decoded timeline continuity.
  const marker=createTsReconnectDiscontinuity({mark:true});
  const out=[];for(let i=0;i<b.bytes.length;i+=7919)out.push(marker.push(b.bytes.subarray(i,i+7919)));
  marker.finish();
  const transformed=Buffer.concat(out);
  const payloads=data=>{
    const result=[];
    for(let i=0;i+188<=data.length;i+=188){
      const p=data.subarray(i,i+188),control=(p[3]>>4)&3;
      if(control&1)result.push(p.subarray(4+((control&2)?1+p[4]:0)));
    }
    return Buffer.concat(result);
  };
  assert.deepEqual(payloads(transformed),payloads(b.bytes));
  assert.equal(marker.summary().discardedPartialBytes,0);
  console.log(JSON.stringify({case:expectReplay?'exact_replay_with_reset':'different_video_with_reset',
    decodedFramesPerSession:a.hashes.length,clockBoundarySamples:c.boundarySamples,
    clockBackwardAcross:c.backwardAcross,payloadOverlapWindows:r.matchedWindows,
    outputPayloadPreserved:true,decodedContinuityAcrossBoundaryVerified:false}));
}
// End-to-end test of the actual fanout, not only its individual helpers.
// Upstream is an injected, entirely synthetic Response. One licensed source,
// two local viewers, forced EOF, and a second session with new video.
async function relayCheck(a,b){
  let opens=0,active=0,peakActive=0;
  let firstController,secondController;
  let releaseFirst,releaseSecond;
  const firstGate=new Promise(r=>releaseFirst=r),secondGate=new Promise(r=>releaseSecond=r);
  const relay=createLiveFanout({
    lookup:async()=>[{address:'8.8.8.8',family:4}],
    fetchImpl:async()=>{
      const n=++opens;active++;peakActive=Math.max(peakActive,active);
      assert.ok(n<=2,'unexpected third upstream request');
      let finished=false;
      const finish=()=>{if(!finished){finished=true;active--;}};
      return new Response(new ReadableStream({
        start(controller){
          if(n===1)firstController=controller;else secondController=controller;
          const gate=n===1?firstGate:secondGate,bytes=n===1?a.bytes:b.bytes;
          void gate.then(()=>{
            if(finished)return;
            for(let i=0;i<bytes.length;i+=7919)controller.enqueue(bytes.subarray(i,i+7919));
            if(n===1){finish();controller.close();}
          });
        },
        cancel(){finish();}
      }),{headers:{'Content-Type':'video/mp2t'}});
    },
    acquireIngressHold:async()=>({ok:true,close:async()=>true}),
    maxFeeds:1,maxViewersPerFeed:2,maxTotalViewers:2,
    reconnectOnUpstreamEnd:true,reconnectDiscontinuity:true,replayEvidence:true,
    adaptiveFlapPacing:true,smartBootstrap:true,outputClockEvidence:true
  });
  const srv=createServer((req,res)=>{void relay.handle(req,res,'https://fixture.example/live/1.ts',{licensedSourceId:'cbb2c574-6010-4db7-a20d-7a23dac9b908',providerMaxConcurrentFeeds:1});});
  srv.listen(0,'127.0.0.1');await once(srv,'listening');
  const addr=srv.address(),url='http://127.0.0.1:'+addr.port+'/live';
  const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),15000);
  const waitFor=async fn=>{
    const until=Date.now()+5000;
    while(!fn()){if(Date.now()>until)throw Error('relay fixture wait timed out');await new Promise(r=>setTimeout(r,10));}
  };
  try{
    const pa=fetch(url,{signal:abort.signal}),pb=fetch(url,{signal:abort.signal});
    await waitFor(()=>relay.stats().viewers===2&&!!firstController);
    releaseFirst();
    const responses=await Promise.all([pa,pb]);
    assert.ok(responses.every(r=>r.status===200));
    await waitFor(()=>!!secondController);
    releaseSecond();
    const marker=createTsReconnectDiscontinuity({mark:true});
    const chunks=[];
    for(let i=0;i<b.bytes.length;i+=7919)chunks.push(marker.push(b.bytes.subarray(i,i+7919)));
    marker.finish();
    const expected=Buffer.concat([a.bytes,...chunks]);
    const readers=responses.map(r=>r.body.getReader());
    const readExactly=async reader=>{
      const parts=[];let size=0;
      while(size<expected.length){const {done,value}=await reader.read();assert.equal(done,false);parts.push(Buffer.from(value));size+=value.length;}
      return Buffer.concat(parts);
    };
    const received=await Promise.all(readers.map(readExactly));
    for(const bytes of received)assert.deepEqual(bytes,expected);
    // Decode the actual concatenated relay output on each reader. Reset
    // presentation timestamps only in this offline hash test so the output
    // muxer cannot hide decoded pictures by dropping duplicate timestamps.
    // This does not prove continuous real-time presentation or repair PTS.
    for(const [index,bytes] of received.entries()){
      const captured=join(dir,'relayed-'+index+'.ts');
      writeFileSync(captured,bytes);
      const hashes=cmd('ffmpeg',['-v','error','-xerror','-i',captured,
        '-map','0:v:0','-vf','setpts=N/25/TB','-fps_mode','passthrough','-f','framemd5','-'])
        .toString().split('\n').filter(l=>/^\s*\d+,/.test(l)).map(l=>l.split(',').at(-1).trim());
      assert.deepEqual(hashes,[...a.hashes,...b.hashes],'decoded pictures must retain their exact order across EOF');
      const pcm=cmd('ffmpeg',['-v','error','-xerror','-i',captured,'-map','0:a:0','-ac','1','-ar','48000','-f','s16le','-']);
      assert.ok(pcm.length>=7*48000*2 && pcm.length<=9*48000*2,'both source sessions must decode audio');
      console.log(JSON.stringify({case:'decoded_relay_output',viewer:index+1,decodedVideoFrames:hashes.length,decodedAudioSamples:pcm.length/2,exactFrameOrderVerified:true,realTimePresentationVerified:false}));
    }
    const stats=relay.stats();
    assert.equal(opens,2);assert.equal(peakActive,1);
    assert.equal(stats.channels[0].transportClock.backwardAcross,1);
    assert.equal(stats.channels[0].replayEvidence.matchedWindows,0);
    assert.ok(stats.channels[0].outputTransportClock.signalledDiscontinuities>0);
    console.log(JSON.stringify({case:'actual_fanout_two_viewers_clean_eof',viewers:2,upstreamSessions:opens,peakActiveUpstream:peakActive,exactOutputVerified:true,clockBackwardAcross:stats.channels[0].transportClock.backwardAcross,payloadOverlapWindows:stats.channels[0].replayEvidence.matchedWindows,decodedContinuityAcrossBoundaryVerified:false}));
    await Promise.all(readers.map(r=>r.cancel().catch(()=>{})));
  }finally{clearTimeout(timer);abort.abort();relay.close();srv.closeAllConnections();await new Promise(r=>srv.close(r));}
}
// Offline proof of a candidate repair: remux known session boundaries,
 // without transcoding or altering the elementary video. Not a live buffer,
 // and never enabled in production. Derive the session span from all tracks.
function timelinePackets(path,selector){
  const {packets}=JSON.parse(cmd('ffprobe',['-v','error','-select_streams',selector,
    '-show_packets','-show_entries','packet=dts_time,duration_time','-of','json',path]).toString());
  assert.ok(packets.length);
  return packets.map(p=>{
    const dts=Number(p.dts_time),duration=Number(p.duration_time);
    assert.ok(Number.isFinite(dts)&&Number.isFinite(duration)&&duration>0);
    return {dts,duration};
  });
}
function regressions(packets){
  return packets.slice(1).filter((p,i)=>p.dts<=packets[i].dts).length;
}
function timelineRepairLab(a,b){
  const raw=join(dir,'raw-boundary.ts'),repaired=join(dir,'timeline-remux.ts'),list=join(dir,'sessions.ffconcat');
  const marker=createTsReconnectDiscontinuity({mark:true});
  writeFileSync(raw,Buffer.concat([a.bytes,marker.push(b.bytes)]));marker.finish();
  const rawV=timelinePackets(raw,'v:0'),rawA=timelinePackets(raw,'a:0');
  assert.ok(regressions(rawV)>0,'fixture must expose the raw DTS reset');
  const tracks=[...timelinePackets(a.path,'v:0'),...timelinePackets(a.path,'a:0')];
  const duration=Math.ceil((Math.max(...tracks.map(p=>p.dts+p.duration))-Math.min(...tracks.map(p=>p.dts)))*1000)/1000;
  writeFileSync(list,"ffconcat version 1.0\nfile 'original.ts'\nduration "+duration.toFixed(6)+"\nfile 'different.ts'\n");
  cmd('ffmpeg',['-v','error','-y','-f','concat','-safe','1','-i',list,
    '-map','0:v:0','-map','0:a:0','-c','copy','-f','mpegts',repaired]);
  const fixedV=timelinePackets(repaired,'v:0'),fixedA=timelinePackets(repaired,'a:0');
  assert.equal(regressions(fixedV),0);assert.equal(regressions(fixedA),0);
  const hashes=cmd('ffmpeg',['-v','error','-xerror','-i',repaired,'-map','0:v:0',
    '-fps_mode','passthrough','-f','framemd5','-']).toString().split('\n')
    .filter(l=>/^\s*\d+,/.test(l)).map(l=>l.split(',').at(-1).trim());
  assert.deepEqual(hashes,[...a.hashes,...b.hashes]);
  cmd('ffmpeg',['-v','error','-xerror','-i',repaired,'-map','0:a:0','-f','null','-']);
  console.log(JSON.stringify({case:'offline_session_remux_timeline',rawVideoDtsRegressions:regressions(rawV),
    rawAudioDtsRegressions:regressions(rawA),remuxVideoDtsRegressions:regressions(fixedV),
    remuxAudioDtsRegressions:regressions(fixedA),decodedFrames:hashes.length,transcoded:false,
    liveRepairImplemented:false,realTimePresentationVerified:false}));
}
// Streaming subprocess experiment: consume TS through a single open pipe,
 // emit output before EOF, then recover a reset at the second session.
 // Only synthetic clear H264/AAC fixtures. This is not production fanout.
async function streamingRemuxLab(a,b){
 const target=join(dir,'streaming-remux.ts'),parts=[];
 const marker=createTsReconnectDiscontinuity({mark:true});
 const second=marker.push(b.bytes);marker.finish();
 const worker=createStreamingTsRemux();
 let total=0,overflow=false;
 worker.output.on('data',chunk=>{
   total+=chunk.length;
   if(total>8*1024*1024){overflow=true;void worker.stop();return;}
   parts.push(chunk);
 });
 const write=async bytes=>{
   for(let i=0;i<bytes.length;i+=65536)await worker.write(bytes.subarray(i,i+65536));
 };
 const timer=setTimeout(()=>void worker.stop(),15000);
 try{
   await write(a.bytes);
   const deadline=Date.now()+5000;
   while(total<188*10&&Date.now()<deadline)await new Promise(r=>setTimeout(r,10));
   assert.ok(total>=188*10,'the remuxer must emit TS before closing its input');
   const beforeBoundaryBytes=total;
   await write(second);worker.end();
   const {code,stderrBytes,spawnFailed}=await worker.completed;
   assert.equal(spawnFailed,false);assert.equal(code,0);assert.equal(overflow,false);
   writeFileSync(target,Buffer.concat(parts));
   const v=timelinePackets(target,'v:0'),audio=timelinePackets(target,'a:0');
   assert.equal(regressions(v),0);assert.equal(regressions(audio),0);
   const hashes=cmd('ffmpeg',['-v','error','-xerror','-i',target,'-map','0:v:0',
     '-fps_mode','passthrough','-f','framemd5','-']).toString().split('\n')
     .filter(l=>/^\s*\d+,/.test(l)).map(l=>l.split(',').at(-1).trim());
   assert.deepEqual(hashes,[...a.hashes,...b.hashes]);
   cmd('ffmpeg',['-v','error','-xerror','-i',target,'-map','0:a:0','-f','null','-']);
   console.log(JSON.stringify({case:'streaming_pipe_remux_timeline',
     emittedBeforeInputEof:true,beforeBoundaryBytes,videoDtsRegressions:regressions(v),
     audioDtsRegressions:regressions(audio),decodedFrames:hashes.length,stderrBytes,
     transcoded:false,productionIntegrated:false,realTimePresentationVerified:false}));
 }finally{
   clearTimeout(timer);await worker.stop();
 }
}
// 4K HEVC + two commentary tracks, generated locally; no external media.
function uhdFixture(name,color){
 const path=join(dir,name+'.ts');
 cmd('ffmpeg',['-hide_banner','-loglevel','error','-y','-f','lavfi','-i',
  'color=c='+color+':s=3840x2160:r=5','-f','lavfi','-i','sine=frequency=440:sample_rate=48000',
  '-f','lavfi','-i','sine=frequency=880:sample_rate=48000','-t','2',
  '-map','0:v:0','-map','1:a:0','-map','2:a:0','-c:v','libx265','-preset','ultrafast',
  '-x265-params','pools=1:frame-threads=1:log-level=error:keyint=5:bframes=0',
  '-c:a','aac','-metadata:s:a:0','language=ara','-metadata:s:a:1','language=eng',
  '-f','mpegts',path]);
 return readFileSync(path);
}
async function uhdMultiAudioLab(){
 const a=uhdFixture('uhd-first','blue'),b=uhdFixture('uhd-second','red');
 const marker=createTsReconnectDiscontinuity({mark:true}),second=marker.push(b);marker.finish();
 const worker=createStreamingTsRemux(),parts=[];
 let total=0,overflow=false;
 worker.output.on('data',chunk=>{
  total+=chunk.length;
  if(total>8*1024*1024){overflow=true;void worker.stop();return;}
  parts.push(chunk);
 });
 const timer=setTimeout(()=>void worker.stop(),20000);
 try{
  for(const bytes of [a,second])for(let i=0;i<bytes.length;i+=65536)await worker.write(bytes.subarray(i,i+65536));
  worker.end();const result=await worker.completed;
  assert.equal(result.code,0);assert.equal(overflow,false);
  const output=join(dir,'uhd-remux.ts');writeFileSync(output,Buffer.concat(parts));
  const {streams}=JSON.parse(cmd('ffprobe',['-v','error','-show_streams','-of','json',output]).toString());
  const video=streams.filter(s=>s.codec_type==='video'),audio=streams.filter(s=>s.codec_type==='audio');
  assert.equal(video.length,1);assert.equal(video[0].codec_name,'hevc');
  assert.equal(video[0].width,3840);assert.equal(video[0].height,2160);
  assert.equal(audio.length,2);assert.ok(audio.every(s=>s.codec_name==='aac'));
  assert.deepEqual(audio.map(s=>s.tags?.language),['ara','eng']);
  const hashes=cmd('ffmpeg',['-v','error','-xerror','-threads','2','-i',output,'-map','0:v:0',
    '-fps_mode','passthrough','-f','framemd5','-']).toString().split('\n').filter(l=>/^\s*\d+,/.test(l));
  assert.equal(hashes.length,20);
  const sampleCounts=[];
  for(let i=0;i<2;i++){
   const pcm=cmd('ffmpeg',['-v','error','-xerror','-i',output,'-map','0:a:'+i,'-ac','1','-ar','48000','-f','s16le','-']);
   assert.ok(pcm.length>=3.5*48000*2&&pcm.length<=4.5*48000*2);
   sampleCounts.push(pcm.length/2);
  }
  console.log(JSON.stringify({case:'uhd_hevc_two_commentary_tracks',width:3840,height:2160,videoFrames:hashes.length,
   audioTracks:audio.length,languages:audio.map(s=>s.tags?.language),sampleCounts,transcoded:false,
   productionIntegrated:false,realTimePresentationVerified:false}));
 }finally{clearTimeout(timer);await worker.stop();}
}
// Exercise the actual fanout with the real subprocess, two HTTP readers,
// and a source reconnect while both downstream responses remain open.
async function integratedRemuxLab(a,b){
 let opens=0,workerStarts=0,worker=null,first=null,second=null;
 const relay=createLiveFanout({
  maxFeeds:1,maxViewersPerFeed:2,maxTotalViewers:2,
  reconnectOnUpstreamEnd:true,reconnectDiscontinuity:true,outputClockEvidence:true,
  lookup:async()=>[{address:'8.8.8.8',family:4}],
  acquireIngressHold:async()=>({ok:true,close:async()=>true}),
  experimentalRemuxFactory:()=>{workerStarts++;worker=createStreamingTsRemux();return worker;},
  fetchImpl:async()=>{const n=++opens;
   assert.ok(n<=2);
   return new Response(new ReadableStream({start(controller){
    if(n===1)first=controller;else second=controller;
   }}),{headers:{'content-type':'video/mp2t'}});
  }
 });
 const srv=createServer((req,res)=>void relay.handle(req,res,'https://fixture.example/live/1.ts',
  {licensedSourceId:'cbb2c574-6010-4db7-a20d-7a23dac9b908',providerMaxConcurrentFeeds:1}));
 srv.listen(0,'127.0.0.1');await once(srv,'listening');
 const url='http://127.0.0.1:'+srv.address().port+'/live';
 const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),20000);
 const peers=[{chunks:[],size:0,last:0},{chunks:[],size:0,last:0}];
 const pending=peers.map(async peer=>{
  const response=await fetch(url,{signal:abort.signal});assert.equal(response.status,200);
  for await(const chunk of response.body){
   peer.size+=chunk.length;assert.ok(peer.size<=8*1024*1024);
   peer.chunks.push(Buffer.from(chunk));peer.last=Date.now();
  }
 });
 for(const task of pending)task.catch(()=>{});
 const until=async fn=>{const deadline=Date.now()+8000;
  while(!fn()&&Date.now()<deadline)await new Promise(r=>setTimeout(r,10));
  assert.ok(fn(),'integrated remux progress timeout');
 };
 try{
  await until(()=>first&&relay.stats().viewers===2);
  first.enqueue(a.bytes);
  await until(()=>peers.every(p=>p.size>188*10));
  const before=peers.map(p=>p.size);
  first.close();
  await until(()=>second!==null);
  second.enqueue(b.bytes);
  // A small bounded sample is observed while input is still open. Allow
  // the last incomplete packet/frame to remain in the subprocess.
  await until(()=>relay.stats().experimentalRemuxInputResumes===1&&peers.every((p,i)=>p.size>before[i]+188*50));
  await until(()=>peers.every(p=>Date.now()-p.last>=500));
  const common=Math.floor(Math.min(...peers.map(p=>p.size))/188)*188;
  const outputs=peers.map(p=>Buffer.concat(p.chunks).subarray(0,common));
  assert.deepEqual(outputs[0],outputs[1]);
  const target=join(dir,'integrated-remux.ts');writeFileSync(target,outputs[0]);
  assert.equal(regressions(timelinePackets(target,'v:0')),0);
  assert.equal(regressions(timelinePackets(target,'a:0')),0);
  const hashes=cmd('ffmpeg',['-v','error','-i',target,'-map','0:v:0',
   '-fps_mode','passthrough','-f','framemd5','-']).toString().split('\n')
   .filter(l=>/^\s*\d+,/.test(l)).map(l=>l.split(',').at(-1).trim());
  assert.ok(hashes.length>=a.hashes.length+b.hashes.length-50&&hashes.length<=a.hashes.length+b.hashes.length);
  // A truncated final picture may be concealed by the decoder; verify the
  // complete prefix and leave terminal drain for a separate test.
  assert.deepEqual(hashes.slice(0,-1),[...a.hashes,...b.hashes].slice(0,hashes.length-1));
  assert.equal(opens,2);assert.equal(workerStarts,1);
  const stats=relay.stats();assert.equal(stats.viewers,2);
  assert.equal(stats.experimentalRemuxFailures,0);assert.equal(stats.bufferedBootstrapBytes,0);
  console.log(JSON.stringify({case:'integrated_fanout_remux_two_http_readers',viewers:2,
   upstreamSessions:opens,workers:workerStarts,commonBytes:common,decodedPrefixFrames:hashes.length-1,
   videoDtsRegressions:0,audioDtsRegressions:0,sourceStillOpen:true,realTimePresentationVerified:false}));
 }finally{
  clearTimeout(timer);abort.abort();relay.close();srv.closeAllConnections();
  await Promise.allSettled(pending);if(worker)await worker.stop();
  await new Promise(r=>srv.close(r));
 }
}
// Concurrent worker benchmark with real processes and bounded samples.
// This measures laboratory throughput, not server capacity or live bitrate.
async function concurrentRemuxLab(a,b){
 const workers=Array.from({length:4},()=>createStreamingTsRemux());
 const started=performance.now(),timer=setTimeout(()=>workers.forEach(w=>void w.stop()),20000);
 const sample=async(worker,index)=>{
  let bytes=0,overflow=false;const parts=[];
  worker.output.on('data',chunk=>{
   bytes+=chunk.length;
   if(bytes>8*1024*1024){overflow=true;void worker.stop();return;}
   parts.push(chunk);
  });
  const marker=createTsReconnectDiscontinuity({mark:true}),second=marker.push(b.bytes);marker.finish();
  for(const input of [a.bytes,second])for(let p=0;p<input.length;p+=65536)
   await worker.write(input.subarray(p,p+65536));
  worker.end();const result=await worker.completed;
  assert.equal(result.code,0);assert.equal(overflow,false);
  return {bytes,parts,index};
 };
 try{
  const results=await Promise.all(workers.map(sample));
  const elapsedMs=Math.round(performance.now()-started);
  for(const result of results){
   const path=join(dir,'parallel-remux-'+result.index+'.ts');
   writeFileSync(path,Buffer.concat(result.parts));
   assert.equal(regressions(timelinePackets(path,'v:0')),0);
   assert.equal(regressions(timelinePackets(path,'a:0')),0);
  }
  console.log(JSON.stringify({case:'four_concurrent_real_remux_workers',workers:workers.length,
   elapsedMs,mediaSecondsPerWorker:8,outputBytes:results.map(r=>r.bytes),
   aggregateMediaSeconds:32,parentRssBytes:process.memoryUsage().rss,
   childCpuAndRssMeasured:false,productionCapacityVerified:false}));
 }finally{clearTimeout(timer);await Promise.all(workers.map(w=>w.stop()));}
}
// Sustained loopback HTTP load with real encoded fixtures and real FFmpeg
// processes. All sources are synthetic; no customer, CDN or provider traffic.
// This measures local fanout delivery, not public-network or production capacity.
async function sustainedRemuxLoadLab(){
 const first=fixture('load-first','null',12),second=fixture('load-second','negate',12);
 const continuous=fixture('load-continuous','null',24);
 const keys=['a','b','c'],opens={a:0,b:0,c:0},active={a:0,b:0,c:0},
   peak={a:0,b:0,c:0},finished={a:0,b:0,c:0};
 const scopes={a:'550e8400-e29b-41d4-a716-446655440000',b:'550e8400-e29b-41d4-a716-446655440001',c:'550e8400-e29b-41d4-a716-446655440002'};
 const workers=[];
 const relay=createLiveFanout({
   maxFeeds:3,maxViewersPerFeed:50,maxTotalViewers:150,minViewersToStart:50,
   reconnectOnUpstreamEnd:true,reconnectDiscontinuity:true,outputClockEvidence:true,
   extendedRecovery:true,maxReconnectAttempts:5,
   acquireIngressHold:async()=>({ok:true,close:async()=>true}),
   lookup:async()=>[{address:'8.8.8.8',family:4}],
   experimentalRemuxFactory:()=>{const worker=createStreamingTsRemux();workers.push(worker);return worker;},
   fetchImpl:async url=>{
     const k=url.pathname.slice(-4,-3),n=++opens[k];
     assert.ok(n<=(k==='a'?2:1));
     const bytes=k==='a'?(n===1?first.bytes:second.bytes):continuous.bytes;
     const duration=k==='a'?12000:24000;
     let offset=0,closed=false,marked=false;
     const started=performance.now();
     active[k]++;peak[k]=Math.max(peak[k],active[k]);
     const release=()=>{if(!closed){closed=true;active[k]--;}};
     return new Response(new ReadableStream({
       async pull(controller){
         if(closed)return;
         if(offset===bytes.length){
           if(!marked){marked=true;finished[k]++;}
           if(k==='a'&&n===1){release();controller.close();return;}
           // Leave the final response open for the bounded observation window.
           await new Promise(resolve=>setTimeout(resolve,100));return;
         }
         const due=started+duration*offset/bytes.length;
         await new Promise(resolve=>setTimeout(resolve,Math.max(0,due-performance.now())));
         if(closed)return;
         const end=Math.min(bytes.length,offset+188*37);
         controller.enqueue(bytes.subarray(offset,end));offset=end;
       },cancel(){release();}
     }),{headers:{'content-type':'video/mp2t'}});
   }
 });
 const server=createServer((req,res)=>{
   const k=req.url?.slice(1);
   if(!keys.includes(k)){res.writeHead(404);res.end();return;}
   void relay.handle(req,res,'https://fixture.example/live/'+k+'.ts',
     {licensedSourceId:scopes[k],providerMaxConcurrentFeeds:1});
 });
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const port=server.address().port;
 let stopping=false;
 const peers=keys.flatMap(k=>Array.from({length:50},(_,i)=>({
   k,i,bytes:0,status:0,ended:false,error:false,last:0,hash:createHash('sha256'),capture:i===0?[]:null
 })));
 const until=async(fn,label,ms)=>{
   const deadline=performance.now()+ms;
   while(!fn()&&performance.now()<deadline){
     assert.ok(!peers.some(p=>p.error||p.ended),'reader closed during '+label);
     await new Promise(resolve=>setTimeout(resolve,25));
   }
   assert.ok(fn(),label+' timed out');
 };
 const requests=[];
 const started=performance.now();
 try{
   for(const peer of peers){
     const req=httpGet({hostname:'127.0.0.1',port,path:'/'+peer.k,agent:false},res=>{
       peer.status=res.statusCode;
       res.on('data',chunk=>{
         peer.bytes+=chunk.length;peer.last=performance.now();peer.hash.update(chunk);
         if(peer.capture)peer.capture.push(Buffer.from(chunk));
       });
       res.on('end',()=>{peer.ended=true;});
       res.on('error',()=>{if(!stopping)peer.error=true;});
       res.on('aborted',()=>{if(!stopping)peer.error=true;});
     });
     req.on('error',()=>{if(!stopping)peer.error=true;});
     requests.push(req);
   }
   await until(()=>relay.stats().viewers===150,'150 viewer admission',6000);
   await until(()=>peers.every(p=>p.status===200&&p.bytes>1880),'initial media delivery',12000);
   await until(()=>finished.a===2&&finished.b===1&&finished.c===1,'paced source delivery',35000);
   await until(()=>peers.every(p=>performance.now()-p.last>=700)&&
     keys.every(k=>new Set(peers.filter(p=>p.k===k).map(p=>p.bytes)).size===1),
     'equal reader delivery',5000);
   const elapsedMs=Math.round(performance.now()-started),stats=relay.stats();
   assert.ok(elapsedMs>=23000);
   assert.equal(stats.viewers,150);assert.equal(stats.activeFeeds,3);
   assert.equal(workers.length,3);assert.equal(stats.upstreamReconnects,1);
   assert.equal(stats.experimentalRemuxInputResumes,1);
   assert.equal(stats.experimentalRemuxFailures,0);
   assert.equal(stats.experimentalRemuxOutputStalls,0);
   assert.equal(stats.slowViewerDisconnects,0);assert.equal(stats.sourceLimitRejections,0);
   assert.deepEqual(opens,{a:2,b:1,c:1});assert.deepEqual(peak,{a:1,b:1,c:1});
   assert.ok(peers.every(p=>!p.ended&&!p.error&&p.bytes>512*1024));
   const groups=[];
   for(const k of keys){
     const group=peers.filter(p=>p.k===k);
     const hashes=group.map(p=>p.hash.digest('hex'));
     assert.equal(new Set(hashes).size,1,'all readers must receive identical bytes on '+k);
     const target=join(dir,'load-output-'+k+'.ts');
     const bytes=Buffer.concat(group[0].capture);
     writeFileSync(target,bytes.subarray(0,Math.floor(bytes.length/188)*188));
     assert.equal(regressions(timelinePackets(target,'v:0')),0);
     assert.equal(regressions(timelinePackets(target,'a:0')),0);
     groups.push({feed:k,viewers:group.length,bytesPerViewer:group[0].bytes});
   }
   console.log(JSON.stringify({case:'sustained_150_http_readers_three_real_remux_workers',
     elapsedMs,groups,viewers:stats.viewers,workers:workers.length,upstreamSessions:opens,
     peakUpstreamPerScope:peak,totalViewerBytes:peers.reduce((n,p)=>n+p.bytes,0),
     reconnects:stats.upstreamReconnects,slowDisconnects:stats.slowViewerDisconnects,
     identicalOutputWithinFeed:true,videoDtsRegressions:0,audioDtsRegressions:0,
     productionCapacityVerified:false,realTimePresentationVerified:false}));
 }finally{
   stopping=true;for(const req of requests)req.destroy();
   relay.close();server.closeAllConnections();await Promise.all(workers.map(w=>w.stop()));
   await new Promise(resolve=>server.close(resolve));
 }
}
try{
  const a=fixture('original','null'),b=fixture('different','negate');
  await concurrentRemuxLab(a,b);
  await sustainedRemuxLoadLab();
  // The production probe now allows 5 seconds of codec discovery.
  // Feed 8 seconds before demanding output, retaining an open upstream
  // and the exact decoded prefix / timestamp assertions across reconnect.
  const longInitial=fixture('long-initial','null',8);
  await integratedRemuxLab(longInitial,b);
  await uhdMultiAudioLab();
  // Exercise the same wider discovery window without closing the input.
  // Keep full frame equality and both DTS regression assertions intact.
  await streamingRemuxLab(longInitial,b);
  timelineRepairLab(a,b);
  check(a,a,true);check(a,b,false);
  await relayCheck(a,b);
}finally{rmSync(dir,{recursive:true,force:true});}

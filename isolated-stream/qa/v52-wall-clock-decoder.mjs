// Local wall-clock decoder experiment. Synthetic generated video only.
// Decoded frame arrival is NOT physical screen presentation or player QoE.
import assert from 'node:assert/strict';
import {execFileSync,spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {setTimeout as sleep} from 'node:timers/promises';
import {createLiveFanout} from '../src/live-fanout.mjs';

const W=160,H=96,FPS=10,FRAME=W*H,FRAMES=40;
const sourceScope='cbb2c574-6010-4db7-a20d-7a23dac9b908';
function fixture(first){
  // Eight visual bits encode the source frame index, independent of PCR/PTS.
  const pixels=Buffer.alloc(FRAME*FRAMES,16);
  for(let n=0;n<FRAMES;n++)for(let bit=0;bit<8;bit++)if(((first+n)>>bit)&1)
    for(let y=8;y<40;y++)pixels.fill(235,n*FRAME+y*W+bit*16,n*FRAME+y*W+bit*16+16);
  return execFileSync('ffmpeg',['-hide_banner','-loglevel','error','-f','rawvideo',
    '-pixel_format','gray','-video_size',W+'x'+H,'-framerate',String(FPS),'-i','pipe:0',
    '-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-t','4',
    '-c:v','libx264','-threads','1','-preset','ultrafast','-tune','zerolatency',
    '-pix_fmt','yuv420p','-g','10','-bf','0','-c:a','aac','-b:a','64k',
    '-muxrate','300k','-f','mpegts','pipe:1'],
    {input:pixels,timeout:15000,maxBuffer:2*1024*1024});
}
const clips=[fixture(0),fixture(60)];
function marker(frame){
  let index=0;
  for(let bit=0;bit<8;bit++)if(frame[20*W+bit*16+8]>128)index|=1<<bit;
  return index;
}
function decoder(url,epoch){
  const frames=[];
  const child=spawn('ffmpeg',['-hide_banner','-loglevel','error','-probesize','32768',
    '-analyzeduration','250000','-threads','1','-f','mpegts','-i',url,'-map','0:v:0',
    '-fps_mode','passthrough','-threads','1','-f','rawvideo','-pix_fmt','gray','pipe:1'],
    {stdio:['ignore','pipe','pipe']});
  let tail=Buffer.alloc(0),stderrBytes=0;
  child.stderr.on('data',x=>{stderrBytes+=x.length;});
  child.stdout.on('data',chunk=>{
    tail=Buffer.concat([tail,chunk]);
    while(tail.length>=FRAME){
      const index=marker(tail.subarray(0,FRAME));
      if(frames.length<500)frames.push({index,atMs:Math.round(performance.now()-epoch())});
      tail=tail.subarray(FRAME);
    }
  });
  const done=new Promise(resolve=>{
    child.once('error',()=>resolve({spawnFailed:true,stderrBytes}));
    child.once('close',(code,signal)=>resolve({code,signal,stderrBytes}));
  });
  return {frames,done,stop:()=>child.kill('SIGKILL')};
}
async function until(fn,ms=8000){
  const end=performance.now()+ms;
  while(!fn()&&performance.now()<end)await sleep(10);
  assert.ok(fn(),'bounded lab progress');
}
function summarize(frames){
  const valid=frames.filter(x=>x.index<40||(x.index>=60&&x.index<100));
  const second=valid.filter(x=>x.index>=60);
  const delay=second.map(x=>x.atMs-x.index*100).sort((a,b)=>a-b);
  return {decodedFrames:frames.length,validMarkers:valid.length,
    firstMarker:valid[0]?.index??null,lastMarker:valid.at(-1)?.index??null,
    secondSessionFrames:second.length,firstSecondSessionMarker:second[0]?.index??null,
    markerBacktracks:valid.filter((x,i)=>i>0&&x.index<valid[i-1].index).length,
    nominalSourceToDecodeP50Ms:delay.length?delay[Math.floor(delay.length/2)]:null,
    nominalSourceToDecodeMaxMs:delay.at(-1)??null};
}
async function trial(resetMs){
  let epoch=0,opens=0,active=0,peak=0,stopping=false;
  let start;const gate=new Promise(r=>start=r);
  const producers=[],decoders=[];
  let producerError=null;
  const broker=createLiveFanout({
    lookup:async()=>[{address:'8.8.8.8',family:4}],
    acquireIngressHold:async()=>({ok:true,close:async()=>true}),
    maxFeeds:1,maxViewersPerFeed:3,maxTotalViewers:3,maxViewerQueueBytes:4*1024*1024,
    reconnectOnUpstreamEnd:true,reconnectDiscontinuity:true,
    experimentalResetAfterRecoveryGapMs:resetMs,
    fetchImpl:async()=>{
      const n=++opens;
      assert.ok(n<=2,'no extra upstream request');
      active++;peak=Math.max(peak,active);
      let ended=false;
      const finish=()=>{if(!ended){ended=true;active--;}};
      return new Response(new ReadableStream({
        start(controller){
          const task=(async()=>{
            await gate;
            const bytes=clips[n-1],offsetMs=n===1?0:6000;
            // Pace constant-muxrate TS in packet-aligned chunks; marker clock
            // is nominal media generation time, not a provider wall clock.
            for(let i=0;i<bytes.length;i+=188*10){
              const due=epoch+offsetMs+i/bytes.length*4000;
              await sleep(Math.max(0,due-performance.now()));
              if(stopping||ended)return;
              controller.enqueue(bytes.subarray(i,i+188*10));
            }
            if(n===1&&!stopping&&!ended){finish();controller.close();}
          })().catch(e=>{producerError=e;if(!ended){finish();try{controller.error(e);}catch{}}});
          producers.push(task);
        },cancel(){finish();}
      }),{headers:{'content-type':'video/mp2t'}});
    }
  });
  const server=createServer((req,res)=>void broker.handle(req,res,'https://fixture.example/live/1.ts',{
    licensedSourceId:sourceScope,providerMaxConcurrentFeeds:1}));
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const url='http://127.0.0.1:'+server.address().port+'/live';
  try{
    const old=decoder(url,()=>epoch);decoders.push(old);
    await until(()=>broker.stats().viewers===1&&opens===1);
    epoch=performance.now();start();
    await until(()=>opens===2,8000);
    // Join the same feed while the old viewer is still connected and before
    // the second source begins. This is not an additional source request.
    const fresh=decoder(url,()=>epoch);decoders.push(fresh);
    await until(()=>broker.stats().viewers===2,1500);
    await sleep(Math.max(0,epoch+11200-performance.now()));
    const preCloseOld=old.frames.slice(),preCloseFresh=fresh.frames.slice();
    const stats=broker.stats();
    assert.equal(producerError,null);
    assert.equal(opens,2);assert.equal(peak,1);
    assert.equal(stats.experimentalRecoveryViewerResets,resetMs===null?0:1);
    assert.ok(preCloseOld.some(x=>x.index<40),'old decoder must observe first session before shutdown');
    assert.ok(preCloseFresh.some(x=>x.index>=60&&x.index<100),'fresh decoder must observe second session before shutdown');
    assert.ok(preCloseFresh.every(x=>x.index>=60&&x.index<100),'fresh decoder must not replay retired source');
    const oldByIndex=new Map(preCloseOld.map(x=>[x.index,x.atMs]));
    const common=preCloseFresh.filter(x=>oldByIndex.has(x.index));
    const differences=common.map(x=>oldByIndex.get(x.index)-x.atMs).sort((a,b)=>a-b);
    console.log(JSON.stringify({case:'v52_wall_clock_decoder_comparison',resetMs,
      old:summarize(preCloseOld),fresh:summarize(preCloseFresh),
      commonSecondSessionFrames:common.length,
      oldMinusFreshDecodeP50Ms:differences.length?differences[Math.floor(differences.length/2)]:null,
      oldMinusFreshDecodeMaxMs:differences.at(-1)??null,
      transportGapMs:stats.maxRecoveryTransportGapMs,upstreamSessions:opens,peakActiveUpstream:peak,
      physicalPresentationVerified:false,externalPlayerCompatibilityVerified:false}));
  }finally{
    stopping=true;start();broker.close();server.closeAllConnections();
    for(const d of decoders)d.stop();
    await Promise.allSettled([...producers,...decoders.map(d=>d.done)]);
    await new Promise(r=>server.close(r));
  }
}
await trial(null);
await trial(500);

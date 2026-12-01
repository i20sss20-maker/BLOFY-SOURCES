// Experimental, per-feed TS remux worker. No provider access, URLs, disk
// cache, transcoding or customer metadata. Caller must own admission,
// sequential source release, output backpressure and lifecycle. Not wired
// into production fanout: the production image does not ship FFmpeg.
import {spawn} from 'node:child_process';

export function createStreamingTsRemux({spawnImpl=spawn}={}){
 // Real-source canary exposed intermittent codec discovery failures at
 // 64 KiB/0.5 s. Allow a bounded longer initial probe; the independent
 // fanout output watchdog still applies. Startup latency requires validation.
 const child=spawnImpl('ffmpeg',['-hide_banner','-loglevel','warning','-probesize','4194304',
   '-analyzeduration','5000000','-dts_delta_threshold','0.5','-fflags','+genpts',
   // Preserve all audio tracks (including alternate commentators) in the
   // single-program video canary. Multiprogram/subtitle/data compatibility
   // must be verified separately before any production integration.
   '-protocol_whitelist','pipe','-f','mpegts','-i','pipe:0','-map','0:v:0','-map','0:a','-c','copy',
   '-muxdelay','0','-f','mpegts','pipe:1'],{
     stdio:['pipe','pipe','pipe'],cwd:'/',
     // The media subprocess does not need relay credentials, tokens,
     // proxy variables, or Node's environment. Use trusted system paths.
     env:{PATH:'/usr/local/bin:/usr/bin:/bin',LANG:'C',LC_ALL:'C'}
   });
 let stderrBytes=0,writing=false,ended=false,stopped=false,closed=false;
 let spawnFailed=false,pendingWrite=null;
 // Never retain or expose stderr text. FFmpeg diagnostics can contain data
 // derived from the incoming media. Drain it to avoid subprocess blocking.
 child.stderr.on('data',chunk=>{stderrBytes=Math.min(Number.MAX_SAFE_INTEGER,stderrBytes+chunk.length);});
 child.stdin.on('error',()=>{});
 child.stdout.on('error',()=>{});
 const completed=new Promise(resolve=>{
   child.once('error',()=>{spawnFailed=true;pendingWrite?.('remux_write_failed');});
   child.once('close',(code,signal)=>{
    closed=true;pendingWrite?.('remux_write_failed');resolve({code,signal,spawnFailed,stderrBytes});
   });
 });
 function write(chunk){
   if(ended||stopped||closed||writing)return Promise.reject(Error('remux_not_writable'));
   if(!Buffer.isBuffer(chunk)||chunk.length>1024*1024)return Promise.reject(Error('remux_invalid_chunk'));
   if(!chunk.length)return Promise.resolve();
   writing=true;
   return new Promise((resolve,reject)=>{
    let settled=false;
    const finish=error=>{
      if(settled)return;settled=true;clearTimeout(timer);writing=false;pendingWrite=null;
      if(error)reject(Error(error));else resolve();
    };
    // A wedged process or output consumer must not pin a source forever.
    const timer=setTimeout(()=>{
      finish('remux_write_timeout');void stop();
    },5000);
    pendingWrite=finish;
    try{child.stdin.write(chunk,error=>finish(error?'remux_write_failed':null));}
    catch{finish('remux_write_failed');}
   });
 }
 function end(){
   if(writing)throw Error('remux_write_pending');
   if(!ended&&!stopped&&!closed){ended=true;child.stdin.end();}
 }
 function stop(){
   if(!stopped&&!closed){stopped=true;pendingWrite?.('remux_write_failed');child.kill('SIGKILL');}
   return completed;
 }
 // Consumer MUST drain output continuously; native pipe backpressure is
 // deliberate. Do not await writes without a bounded output consumer.
 return {output:child.stdout,write,end,stop,completed};
}

// Real FFmpeg-generated fixtures only. No provider connections or customer data.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {createTsClockProbe} from '../src/ts-clock-probe.mjs';
import {createTsReplayProbe} from '../src/ts-replay-probe.mjs';
import {createTsReconnectDiscontinuity} from '../src/ts-reconnect-discontinuity.mjs';
const dir=mkdtempSync(join(tmpdir(),'blofy-v5-'));
const cmd=(name,args)=>execFileSync(name,args,{timeout:30000,maxBuffer:8*1024*1024,stdio:['ignore','pipe','pipe']});
function fixture(name,filter){
  const path=join(dir,name+'.ts');
  cmd('ffmpeg',['-hide_banner','-loglevel','error','-y','-f','lavfi','-i',
    'testsrc2=size=320x180:rate=25','-f','lavfi','-i','sine=frequency=440:sample_rate=48000',
    '-t','4','-vf',filter,'-c:v','libx264','-threads','1','-preset','ultrafast','-g','25','-bf','0',
    '-b:v','300k','-maxrate','300k','-bufsize','300k','-c:a','aac','-b:a','64k',
    '-muxrate','550k','-f','mpegts',path]);
  // Validate actual decoded frames and audio, not only sync bytes.
  const hashes=cmd('ffmpeg',['-v','error','-i',path,'-map','0:v:0','-f','framemd5','-']).toString()
    .split('\n').filter(l=>/^\s*\d+,/.test(l)).map(l=>l.split(',').at(-1).trim());
  assert.equal(hashes.length,100);
  cmd('ffmpeg',['-v','error','-xerror','-i',path,'-map','0:a:0','-f','null','-']);
  return {bytes:readFileSync(path),hashes};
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
try{
  const a=fixture('original','null'),b=fixture('different','negate');
  check(a,a,true);check(a,b,false);
}finally{rmSync(dir,{recursive:true,force:true});}

// V6.2 decoded-media acceptance on generated fixtures, no customer/provider traffic.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createTsPacketFramer} from '../src/ts-packet-framer.mjs';
import {createTsContinuityMonitor} from '../src/ts-continuity-monitor.mjs';
import {createTsClockProbe} from '../src/ts-clock-probe.mjs';
import {createTsJoinBootstrap} from '../src/ts-join-bootstrap.mjs';
const dir=mkdtempSync(join(tmpdir(),'blofy-v62-'));
const cmd=(bin,args)=>execFileSync(bin,args,{timeout:45000,maxBuffer:24*1024*1024,stdio:['ignore','pipe','pipe']});
const sha=x=>createHash('sha256').update(x).digest('hex');
function decoded(path){
 const video=cmd('ffmpeg',['-v','error','-xerror','-threads','2','-i',path,'-map','0:v:0','-f','framemd5','-']).toString()
  .split('\n').filter(l=>/^\s*\d+,/.test(l)).map(l=>l.split(',').at(-1).trim());
 const audio=[0,1].map(i=>sha(cmd('ffmpeg',['-v','error','-xerror','-i',path,'-map','0:a:'+i,'-ac','1','-ar','48000','-f','s16le','-'])));
 const streams=JSON.parse(cmd('ffprobe',['-v','error','-show_streams','-of','json',path])).streams.map(s=>({codec:s.codec_name,type:s.codec_type,width:s.width,height:s.height,language:s.tags?.language}));
 return {video,audio,streams};
}
function fixture(name,codec,size){
 const path=join(dir,name+'.ts');
 const opts=codec==='libx265'?['-x265-params','pools=1:frame-threads=1:log-level=error']:['-bf','0'];
 cmd('ffmpeg',['-hide_banner','-loglevel','error','-y','-f','lavfi','-i','testsrc2=size='+size+':rate=25',
  '-f','lavfi','-i','sine=frequency=440:sample_rate=48000','-f','lavfi','-i','sine=frequency=880:sample_rate=48000',
  '-map','0:v:0','-map','1:a:0','-map','2:a:0','-t','3','-c:v',codec,'-threads','2','-preset','ultrafast','-g','25',...opts,
  '-c:a','aac','-b:a','64k','-metadata:s:a:0','language=ara','-metadata:s:a:1','language=eng','-f','mpegts',path]);
 return path;
}
function check(name,codec,size){
 const input=fixture(name,codec,size),original=readFileSync(input),target=join(dir,name+'-framed.ts');
 const f=createTsPacketFramer(),cc=createTsContinuityMonitor(),pcr=createTsClockProbe();
 const cache=createTsJoinBootstrap({maxBytes:1048576,maxAgeMs:1500,clock:()=>0});
 const chunks=[];pcr.beginSession();
 let at=0,i=0;const sizes=[1,187,189,4093,7919,16384];
 while(at<original.length){const step=sizes[i++%sizes.length];
  const out=f.push(original.subarray(at,at+step));at+=step;
  if(!out.length)continue;
  chunks.push(out);cc.push(out);pcr.push(out);cache.push(out);
 }
 const framed=Buffer.concat(chunks);assert.deepEqual(framed,original);
 assert.equal(f.finish().partialBytes,0);assert.equal(cc.summary().counterGaps,0);
 assert.equal(cc.summary().transportErrors,0);assert.ok(pcr.summary().samples>0);
 const suffix=cache.snapshot().bytes;
 assert.ok(suffix.length>=564&&suffix.length<=1048576);
 assert.deepEqual(suffix,original.subarray(original.length-suffix.length));
 writeFileSync(target,framed);
 const a=decoded(input),b=decoded(target);
 assert.equal(a.video.length,75);assert.deepEqual(b,a);
 assert.equal(a.streams.filter(s=>s.type==='audio').length,2);
 assert.notEqual(a.audio[0],a.audio[1]);
 console.log(JSON.stringify({case:name,bytes:original.length,decodedFrames:a.video.length,
  audioTracks:2,byteIdentical:true,decodedIdentical:true,joinSuffixBytes:suffix.length,
  realProviderVerified:false}));
}
try{
 check('h264-aac-dual','libx264','640x360');
 check('hevc-aac-dual','libx265','1280x720');
}finally{rmSync(dir,{recursive:true,force:true})}

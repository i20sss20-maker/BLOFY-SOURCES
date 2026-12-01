import {spawn} from 'node:child_process';
import {isAbsolute} from 'node:path';
import {isSrtHostAddress} from './srt-network-policy.mjs';
// No network destination supplied by a customer. The native candidate is
// pinned by the trusted operator. Secrets travel through fd 3, never argv or child environment.
export function createSrtPipeWorker({binary,mode,port=0,latencyMs=400,passphrase,signal,
 startupMs=5000,localAddress='127.0.0.1',peerAddress='127.0.0.1',spawnImpl=spawn}={}){
 if(typeof binary!=='string'||!isAbsolute(binary)||!['send','receive'].includes(mode)||
  !isSrtHostAddress(localAddress)||!isSrtHostAddress(peerAddress)||
  !Number.isInteger(port)||port<0||port>65535||mode==='receive'&&port===0||
  !Number.isInteger(latencyMs)||latencyMs<120||latencyMs>2000||
  typeof passphrase!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(passphrase)||
  !Number.isInteger(startupMs)||startupMs<100||startupMs>10000||signal?.aborted)
  throw Error('srt_pipe_config_invalid');
 const child=spawnImpl(binary,[mode,String(port),String(latencyMs),localAddress,peerAddress],{
  stdio:['pipe','pipe','pipe','pipe','pipe'],cwd:'/',env:{PATH:'/usr/bin:/bin',LANG:'C'}});
 let closed=false,stopping=false,readySeen=false,boundSeen=false,control='',resolveReady,resolveBound;
 const ready=new Promise(r=>{resolveReady=r}),bound=new Promise(r=>{resolveBound=r});
 if(mode==='receive')resolveBound(null);
 let timer;
 function stop(){
  if(stopping||closed)return;
  stopping=true;clearTimeout(timer);
  resolveReady(false);resolveBound(null);
  try{child.kill('SIGKILL')}catch{}
 }
 const completed=new Promise(resolve=>{
  child.once('close',(code,signalName)=>{
   closed=true;clearTimeout(timer);resolveReady(false);resolveBound(null);
   signal?.removeEventListener('abort',stop);
   resolve({code,signal:signalName});
  });
 });
 child.once('error',stop);
 for(const stream of child.stdio)stream?.on('error',stop);
 child.stderr.resume(); // drain without recording diagnostic strings
 if(mode==='send')child.stdout.resume();
 child.stdio[4].on('data',chunk=>{
  control+=chunk.toString('ascii');
  if(control.length>128){stop();return}
  let index;
  while((index=control.indexOf('\n'))>=0){
   const line=control.slice(0,index);control=control.slice(index+1);
   if(mode==='send'&&!boundSeen&&!readySeen&&/^bound:[0-9]{1,5}$/.test(line)){
    const n=Number(line.slice(6));if(n<1||n>65535){stop();return}
    boundSeen=true;resolveBound(n);
   }else if(line==='ready'&&!readySeen&&(mode==='receive'||boundSeen)){
    readySeen=true;clearTimeout(timer);resolveReady(true);
   }else{stop();return}
  }
 });
 child.stdio[4].once('end',()=>{if(!readySeen)stop()});
 timer=setTimeout(stop,startupMs);timer.unref?.();
 signal?.addEventListener('abort',stop,{once:true});
 if(signal?.aborted)stop();
 child.stdio[3].end(passphrase,'ascii');
 return Object.freeze({input:mode==='send'?child.stdin:null,output:mode==='receive'?child.stdout:null,
  ready,bound,completed,stop});
}

// Trusted worker adapter supervisor. Factory receives only scoped session
// metadata; it must never open a provider connection or log the passphrase.
// completed must resolve ONLY after native socket/process closure is confirmed.
// Rejection or an ambiguous factory failure leaves the slot quarantined.
export function createSrtWorkerSupervisor({registry,createWorker,pollMs=500}={}){
 if(!registry||['start','revalidate','requestStop','confirmWorkerClosed','close','stats'].some(k=>typeof registry[k]!=='function')||
  typeof createWorker!=='function'||!Number.isInteger(pollMs)||pollMs<100||pollMs>1000)
  throw Error('srt_supervisor_config_invalid');
 const workers=new Map();let closed=false,timer=null,polling=false;
 const counts={started:0,stopped:0,confirmedClosed:0,uncertainClosures:0};
 function stop(row){
  if(row.stopRequested)return;
  row.stopRequested=true;counts.stopped++;
  try{const result=row.worker?.stop();Promise.resolve(result).catch(()=>{})}catch{}
 }
 function startPoll(){
  if(timer||closed)return;
  timer=setInterval(()=>{void poll()},pollMs);timer.unref?.();
 }
 async function poll(){
  if(closed||polling)return;
  polling=true;
  try{await registry.revalidate()}
  catch{for(const id of workers.keys())registry.requestStop(id)}
  finally{polling=false}
 }
 function uncertain(id,row){
  if(row.uncertain)return;
  row.uncertain=true;counts.uncertainClosures++;
  registry.requestStop(id);stop(row);
 }
 async function start(request){
  if(closed)return null;
  const session=await registry.start(request);
  if(!session)return null;
  // No worker exists yet, so this branch has local proof of non-start.
  if(closed||session.signal.aborted){
   registry.requestStop(session.sessionId);registry.confirmWorkerClosed(session.sessionId);return null;
  }
  const id=session.sessionId,row={worker:null,stopRequested:false,uncertain:false};
  workers.set(id,row);
  try{
   row.worker=createWorker(session);
   if(typeof row.worker?.stop!=='function'||typeof row.worker?.completed?.then!=='function')
    throw Error('srt_worker_contract_invalid');
  }catch{uncertain(id,row);return null}
  const onAbort=()=>stop(row);
  session.signal.addEventListener('abort',onAbort,{once:true});
  if(session.signal.aborted)onAbort();
  counts.started++;startPoll();
  void Promise.resolve(row.worker.completed).then(()=>{
   session.signal.removeEventListener('abort',onAbort);
   if(workers.get(id)!==row)return;
   workers.delete(id);registry.confirmWorkerClosed(id);counts.confirmedClosed++;
   if(!workers.size&&timer){clearInterval(timer);timer=null}
  },()=>uncertain(id,row));
  // No key or upstream URL leaves the supervisor.
  return Object.freeze({sessionId:id,epoch:session.epoch});
 }
 function requestStop(id){
  const result=registry.requestStop(id),row=workers.get(id);
  if(row)stop(row);
  return result;
 }
 function close(){
  if(closed)return;
  closed=true;if(timer){clearInterval(timer);timer=null}
  registry.close();for(const row of workers.values())stop(row);
 }
 return Object.freeze({start,requestStop,close,poll,stats:()=>({...counts,closed,
  workers:workers.size,registry:registry.stats()})});
}

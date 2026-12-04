// Optional independent V6 journal on the existing Sources runtime.
// Records decisions only. No power operation, grant, promotion, or rejoin proof.
import { DatabaseSync } from 'node:sqlite';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';
import { realpathSync, statSync, openSync, closeSync } from 'node:fs';
import { resolve, join } from 'node:path';
const names=new Set(['hostbrr','linode']);
const phases=['reserved','off_observed','promotion_recorded'];
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const tokenPattern=/^[a-f0-9]{64}$/;
const base=['requestId','previousOwner','nextOwner','scope'];
const valid=x=>x&&uuid.test(x.requestId??'')&&names.has(x.previousOwner)&&names.has(x.nextOwner)&&x.previousOwner!==x.nextOwner&&['media','database'].includes(x.scope);
const same=(a,b)=>base.every(k=>a[k]===b[k]);
const deny=reason=>({ok:false,reason});
const exact=(x,keys)=>x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).sort().join('|')===keys.slice().sort().join('|');
const hash=s=>createHash('sha256').update(s).digest();
const schema=`
CREATE TABLE fence_arbitration (
 singleton INTEGER PRIMARY KEY CHECK(singleton=1),
 sequence INTEGER NOT NULL CHECK(sequence>=0),
 active INTEGER NOT NULL CHECK(active IN(0,1)),
 requestId TEXT, fenceId TEXT, previousOwner TEXT, nextOwner TEXT, scope TEXT, phase TEXT,
 updatedAt INTEGER NOT NULL);
 INSERT INTO fence_arbitration(singleton,sequence,active,updatedAt) VALUES(1,0,0,0);
 CREATE TABLE fence_history(requestId TEXT PRIMARY KEY,fenceId TEXT UNIQUE NOT NULL,sequence INTEGER NOT NULL UNIQUE,previousOwner TEXT NOT NULL,nextOwner TEXT NOT NULL,scope TEXT NOT NULL);
`;
function filePath(root) {
 if(typeof root!=='string'||!root.startsWith('/')||root==='/'||resolve(root)!==root||realpathSync(root)!==root||!statSync(root).isDirectory())throw Error('dedicated_directory_required');
 return join(root,'fence.sqlite');
}
function configure(db){db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');}
export function initializeEmptyJournal(root){
 const file=filePath(root); const fd=openSync(file,'wx',0o600);closeSync(fd);
 const db=new DatabaseSync(file);
 try{configure(db);db.exec('BEGIN IMMEDIATE;'+schema+'COMMIT;');}finally{db.close();}
}
export function openExistingJournal(root){
 const file=filePath(root);
 if(realpathSync(file)!==file||!statSync(file).isFile()||statSync(file).size===0)throw Error('existing_journal_required');
 const db=new DatabaseSync(file);
 try{
  configure(db);
  const read=()=>db.prepare('SELECT sequence,active,requestId,fenceId,previousOwner,nextOwner,scope,phase,updatedAt FROM fence_arbitration WHERE singleton=1').get();
  const r=read(), count=db.prepare('SELECT count(*) AS n FROM fence_history').get().n;
  if(!r||!Number.isSafeInteger(r.sequence)||r.sequence!==count||![0,1].includes(r.active)|| (r.sequence===0?r.active!==0:r.active!==1||!valid(r)||!uuid.test(r.fenceId??'')||!phases.includes(r.phase)))throw Error('journal_integrity_failed');
  if(r.active===1){const row=db.prepare('SELECT * FROM fence_history WHERE requestId=?').get(r.requestId);if(!row||!same(row,r)||row.sequence!==r.sequence||row.fenceId!==r.fenceId)throw Error('journal_history_mismatch');}
  const txn=fn=>{db.exec('BEGIN IMMEDIATE');try{const out=fn();db.exec('COMMIT');return out;}catch(e){db.exec('ROLLBACK');throw e;}};
  const reserve=x=>{
   if(!valid(x))return deny('invalid_identity');
   return txn(()=>{
    const r=read();
    if(r.active===1)return same(r,x)?{ok:true,reused:true,record:r}:deny('exclusive_operation_pending');
    if(db.prepare('SELECT 1 FROM fence_history WHERE requestId=?').get(x.requestId))return deny('request_already_used');
    const fenceId=randomUUID(),seq=r.sequence+1;
    db.prepare('INSERT INTO fence_history(requestId,fenceId,sequence,previousOwner,nextOwner,scope) VALUES(?,?,?,?,?,?)').run(x.requestId,fenceId,seq,x.previousOwner,x.nextOwner,x.scope);
    db.prepare("UPDATE fence_arbitration SET sequence=?,active=1,requestId=?,fenceId=?,previousOwner=?,nextOwner=?,scope=?,phase='reserved',updatedAt=? WHERE singleton=1").run(seq,x.requestId,fenceId,x.previousOwner,x.nextOwner,x.scope,Date.now());
    return {ok:true,reused:false,record:read()};
   });
  };
  const advance=x=>{
   if(!valid(x)||!uuid.test(x.fenceId??'')||!Number.isSafeInteger(x.sequence)||!phases.includes(x.phase))return deny('invalid_identity');
   return txn(()=>{
    const r=read();
    if(r.active!==1||!same(r,x)||r.fenceId!==x.fenceId||r.sequence!==x.sequence)return deny('stale_or_mismatched_operation');
    if(r.phase===x.phase)return {ok:true,reused:true,record:r};
    if(phases.indexOf(x.phase)!==phases.indexOf(r.phase)+1)return deny('phase_order');
    db.prepare('UPDATE fence_arbitration SET phase=?,updatedAt=? WHERE singleton=1').run(x.phase,Date.now());
    return {ok:true,record:read()};
   });
  };
  return Object.freeze({read,reserve,advance,close:()=>db.close()});
 }catch(e){db.close();throw e;}
}
const reply=(res,status,body)=>{res.writeHead(status,{'content-type':'application/json','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify(body));};
export function createWitnessRoute({env=process.env}={}){
 const enabled=env.BLOFY_WITNESS_ENABLED==='1';
 let db=null,tokens=null;
 // Only open an explicitly initialized durable journal. Missing or damaged
 // journal fails closed; existing catalog service keeps serving other routes.
 if(enabled){
  try{
   const t=[env.BLOFY_WITNESS_CONTROLLER_TOKEN,env.BLOFY_WITNESS_HOSTBRR_TOKEN,env.BLOFY_WITNESS_LINODE_TOKEN];
   if(!t.every(v=>typeof v==='string'&&tokenPattern.test(v))||new Set(t).size!==3)throw Error('distinct_tokens_required');
   db=openExistingJournal(env.BLOFY_WITNESS_DATA_DIR);tokens=t.map(hash);
  }catch{console.warn('BLOFY_WITNESS_UNAVAILABLE_FAIL_CLOSED');}
 }
 const handle=async(req,res)=>{
  const raw=req.url||'';
  const pathname=raw.split('?')[0];
  if(pathname!=='/v6/fence-journal'&&!pathname.startsWith('/v6/fence-journal/'))return false;
  try{
   if(!enabled){reply(res,404,deny('not_found'));return true;}
   if(!db||!tokens){reply(res,503,deny('journal_unavailable'));return true;}
   const match=/^Bearer ([a-f0-9]{64})$/.exec(req.headers.authorization||'');
   const roles=match?tokens.map(t=>timingSafeEqual(t,hash(match[1]))):[];
   if(!roles.some(Boolean)){reply(res,401,deny('unauthorized'));return true;}
   if(raw==='/v6/fence-journal'&&req.method==='GET'){reply(res,200,{ok:true,record:db.read(),proof:false});return true;}
   if(!['/v6/fence-journal/reserve','/v6/fence-journal/advance'].includes(raw)||req.method!=='POST'){reply(res,404,deny('not_found'));return true;}
   if(!roles[0]){reply(res,403,deny('controller_only'));return true;}
   if(!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type']||'')){reply(res,415,deny('json_required'));return true;}
   req.setTimeout(5000,()=>req.destroy());
   const parts=[];let n=0;
   for await(const b of req){n+=b.length;if(n>4096){reply(res,413,deny('body_too_large'));return true;}parts.push(b);}
   let x;try{x=JSON.parse(Buffer.concat(parts).toString('utf8'));}catch{reply(res,400,deny('invalid_json'));return true;}
   const reserve=raw.endsWith('/reserve');
   if(!exact(x,reserve?base:[...base,'fenceId','sequence','phase'])){reply(res,400,deny('invalid_fields'));return true;}
   const out=reserve?db.reserve(x):db.advance(x);
   reply(res,out.ok?200:409,{...out,proof:false});return true;
  }catch{if(!res.headersSent)reply(res,503,deny('journal_unavailable'));else res.end();return true;}
 };
 return Object.freeze({handle,close:()=>db?.close()});
}

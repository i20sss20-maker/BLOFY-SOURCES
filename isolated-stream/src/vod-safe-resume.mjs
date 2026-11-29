// Resume a finite VOD body only when a strong validator and exact byte bounds
// make it safe to continue the same representation. Never use this for live TS.
function number(value) {
  if (!/^\d+$/.test(value||'')) return null;
  const n=Number(value);
  return Number.isSafeInteger(n)?n:null;
}
function range(headers) {
  const m=/^bytes (\d+)-(\d+)\/(\d+)$/.exec(headers.get('content-range')||'');
  if (!m) return null;
  const [start,end,total]=m.slice(1).map(number);
  if ([start,end,total].some(n=>n===null)||start>end||end>=total) return null;
  return {start,end,total};
}
function identity(headers) {
  return /^(?:identity)?$/i.test(headers.get('content-encoding')||'');
}
export function vodResumePlan(response) {
  const h=response.headers, etag=h.get('etag')||'';
  if (!identity(h)||!/^"[^"\r\n]*"$/.test(etag)||etag.length>180) return null;
  const length=number(h.get('content-length'));
  if (length===null||length<1) return null;
  const r=response.status===206?range(h):
    response.status===200&&!h.has('content-range')?{start:0,end:length-1,total:length}:null;
  if (!r||r.end-r.start+1!==length) return null;
  return {...r,etag,length};
}
export function validVodResume(response,plan,offset) {
  const r=vodResumePlan(response);
  return response.status===206&&!!r&&r.start===offset&&r.end===plan.end&&
    r.total===plan.total&&r.etag===plan.etag;
}
export async function* resumableVodBody({reader,first,plan,signal,openResume,onRecovered=()=>{}}) {
  let sent=0, retried=false, current=reader, chunk=first, resumed=false;
  const release=async()=>{try{await current.cancel()}catch{}try{current.releaseLock()}catch{}};
  try {
    for (;;) {
      if (signal.aborted) throw signal.reason||new Error('relay_aborted');
      if (chunk?.byteLength) {
        if (sent+chunk.byteLength>plan.length) throw new Error('relay_vod_length_mismatch');
        sent+=chunk.byteLength;
        yield Buffer.from(chunk);
        if (resumed) {resumed=false;onRecovered();}
        if (sent===plan.length) return;
      }
      let next, failed=false;
      try {next=await current.read();} catch {failed=true;}
      if (!failed&&!next.done) {chunk=next.value;continue;}
      if (signal.aborted||retried||sent===0) throw new Error('relay_vod_incomplete');
      retried=true;
      // A rejected reader cancellation is ambiguous: do not open another
      // provider request unless the old response was cleanly ended or its
      // cancellation succeeded. Retain the existing admission hold.
      try {await current.cancel();} catch {throw new Error('relay_vod_release_unconfirmed');}
      try {current.releaseLock();} catch {throw new Error('relay_vod_release_unconfirmed');}
      // Only one sequential retry after closing the old reader. The caller
      // must preserve the owner/ingress fence and provider authorization.
      // A viewer can disconnect while the old reader is being released.
      // Do not invoke the provider again after cancellation.
      if (signal.aborted) throw signal.reason||new Error('relay_aborted');
      const response=await openResume(plan.start+sent,plan);
      if (signal.aborted) {
        await response.body?.cancel().catch(()=>{});
        throw signal.reason||new Error('relay_aborted');
      }
      if (!validVodResume(response,plan,plan.start+sent)||!response.body) {
        await response.body?.cancel().catch(()=>{});
        throw new Error('relay_vod_resume_rejected');
      }
      current=response.body.getReader();
      resumed=true;chunk=null;
    }
  } finally {await release();}
}

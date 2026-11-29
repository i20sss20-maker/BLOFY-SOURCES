import test from 'node:test';
import assert from 'node:assert/strict';
import {vodResumePlan,validVodResume,resumableVodBody} from '../src/vod-safe-resume.mjs';

const response=(start,end,total,etag='"v1"',body='')=>new Response(body,{status:206,headers:{
  'content-range':`bytes ${start}-${end}/${total}`,
  'content-length':String(end-start+1),etag}});
function fakeReader(read) {
  return {read,cancel:async()=>{},releaseLock(){}};
}
async function collect(options) {
  const chunks=[];
  for await (const chunk of resumableVodBody(options)) chunks.push(chunk);
  return Buffer.concat(chunks).toString();
}
test('sequential continuation uses exact offset and no duplicated bytes',async()=>{
  const plan=vodResumePlan(response(10,15,30)), signal=new AbortController().signal;
  let closed=false,calls=0;
  const reader={read:async()=>{throw Error('reset')},cancel:async()=>{closed=true},releaseLock(){}};
  const result=await collect({reader,first:Buffer.from('abc'),plan,signal,
    openResume:async(offset,p)=>{
      assert.equal(closed,true);assert.equal(offset,13);assert.equal(p.end,15);calls++;
      return response(13,15,30,'"v1"','def');
    }});
  assert.equal(result,'abcdef');assert.equal(calls,1);
});
test('clean early EOF may resume, a second EOF never retries again',async()=>{
  const plan=vodResumePlan(response(0,5,6)),signal=new AbortController().signal;
  let calls=0;
  await assert.rejects(collect({reader:fakeReader(async()=>({done:true})),
    first:Buffer.from('abc'),plan,signal,openResume:async()=>{
      calls++;return response(3,5,6,'"v1"','d');
    }}),/relay_vod_incomplete/);
  assert.equal(calls,1);
});
test('validator and exact byte boundaries must match',()=>{
  const plan=vodResumePlan(response(10,15,30));
  assert.equal(vodResumePlan(response(10,15,30,'W/"v1"')),null);
  assert.equal(validVodResume(response(13,15,30,'"changed"'),plan,13),false);
  assert.equal(validVodResume(response(12,15,30),plan,13),false);
  assert.equal(validVodResume(response(13,16,30),plan,13),false);
  assert.equal(validVodResume(new Response('abcdef'),plan,13),false);
  assert.equal(validVodResume(response(13,15,30),plan,13),true);
});
test('normal completion does not reopen source',async()=>{
  const plan=vodResumePlan(response(0,2,3)),signal=new AbortController().signal;
  const result=await collect({reader:fakeReader(async()=>({done:true})),first:Buffer.from('abc'),
    plan,signal,openResume:async()=>{assert.fail('unexpected reconnect')}});
  assert.equal(result,'abc');
});
test('client abort does not reopen source',async()=>{
  const ctrl=new AbortController();ctrl.abort();
  await assert.rejects(collect({reader:fakeReader(async()=>({done:true})),first:Buffer.from('a'),
    plan:vodResumePlan(response(0,2,3)),signal:ctrl.signal,
    openResume:async()=>{assert.fail('unexpected reconnect')}}));
});
test('provider refusal is not retried or passed as media',async()=>{
  const plan=vodResumePlan(response(0,5,6)),signal=new AbortController().signal;let calls=0;
  await assert.rejects(collect({reader:fakeReader(async()=>({done:true})),first:Buffer.from('abc'),
    plan,signal,openResume:async()=>{calls++;return new Response('denied',{status:403})}}),/relay_vod_resume_rejected/);
  assert.equal(calls,1);
});

test('unconfirmed old reader release prevents a second upstream request',async()=>{
  const plan=vodResumePlan(response(0,5,6)),signal=new AbortController().signal;
  const reader={read:async()=>{throw Error('reset')},cancel:async()=>{throw Error('release unknown')},releaseLock(){}};
  await assert.rejects(collect({reader,first:Buffer.from('abc'),plan,signal,
    openResume:async()=>{assert.fail('must not reconnect')}}),/relay_vod_release_unconfirmed/);
});

test('abort during old reader cancellation prevents continuation request',async()=>{
  const ctrl=new AbortController(),plan=vodResumePlan(response(0,5,6));
  const reader={read:async()=>({done:true}),cancel:async()=>{ctrl.abort(new Error('viewer_stopped'))},releaseLock(){}};
  await assert.rejects(collect({reader,first:Buffer.from('abc'),plan,signal:ctrl.signal,
    openResume:async()=>{assert.fail('must not reopen after viewer stopped')}}),/viewer_stopped/);
});
test('abort while continuation opens cancels its response body',async()=>{
  const ctrl=new AbortController(),plan=vodResumePlan(response(0,5,6));
  let cancelled=false,calls=0;
  const body=new ReadableStream({cancel(){cancelled=true}});
  await assert.rejects(collect({reader:fakeReader(async()=>({done:true})),
    first:Buffer.from('abc'),plan,signal:ctrl.signal,openResume:async()=>{
      calls++;ctrl.abort(new Error('viewer_stopped'));
      return new Response(body,{status:206,headers:{
        'content-range':'bytes 3-5/6','content-length':'3',etag:'"v1"'}});
    }}),/viewer_stopped/);
  assert.equal(calls,1);assert.equal(cancelled,true);
});

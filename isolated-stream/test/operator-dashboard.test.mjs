import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createStreamServer} from '../src/server.mjs';

const secret='operator-dashboard-test-token-1234567890-long';
async function withServer(options,fn){
  const {app}=createStreamServer(options);
  app.listen(0,'127.0.0.1');
  await once(app,'listening');
  try{await fn('http://127.0.0.1:'+app.address().port);}
  finally{await new Promise(resolve=>app.close(resolve));}
}
const auth='Basic '+Buffer.from('operator:'+secret).toString('base64');

test('console stays disabled when no operator secret is configured',async()=>{
  await withServer({},async base=>{
    const response=await fetch(base+'/operator');
    assert.equal(response.status,404);
    assert.equal((await response.json()).code,'operator_console_not_configured');
  });
});

test('console requires operator authentication for page and status',async()=>{
  await withServer({adminToken:secret,fetchImpl:async()=>new Response('',{status:404})},async base=>{
    const denied=await fetch(base+'/operator');
    assert.equal(denied.status,401);
    assert.match(denied.headers.get('www-authenticate'),/Basic/);
    const wrong=await fetch(base+'/operator/api/state',{headers:{authorization:'Basic '+Buffer.from('operator:wrong').toString('base64')}});
    assert.equal(wrong.status,401);
    const view=await fetch(base+'/operator',{headers:{authorization:auth}});
    assert.equal(view.status,200);
    assert.match(await view.text(),/مركز الإدارة المتكامل/);
    assert.match(view.headers.get('content-security-policy'),/script-src/);
    const status=await fetch(base+'/operator/api/state',{headers:{authorization:auth}});
    assert.equal(status.status,200);
    const data=await status.json();
    assert.equal(data.customerTrafficEnabled,false);
    assert.equal(data.realSourceMediaVerified,false);
    assert.equal(data.engine.reachable,true); // MediaMTX root 404 still means listener responded
    assert.equal(data.engine.httpStatus,404);
  });
});

test('mutating real-source request rejects missing action header',async()=>{
  await withServer({adminToken:secret},async base=>{
    const rejected=await fetch(base+'/operator/api/sources',{method:'POST',headers:{authorization:auth}});
    assert.equal(rejected.status,403);
    assert.equal((await rejected.json()).code,'operator_action_header_required');
  });
});

test('real-source mutations require Basic auth and anti-CSRF header',async()=>{
  await withServer({adminToken:secret},async base=>{
    const denied=await fetch(base+'/operator/api/sources',{method:'POST'});
    assert.equal(denied.status,401);
    const forbidden=await fetch(base+'/operator/api/sources',{
      method:'POST',headers:{authorization:auth}
    });
    assert.equal(forbidden.status,403);
    const unavailable=await fetch(base+'/operator/api/sources',{
      method:'POST',headers:{authorization:auth,
        'x-blofy-operator-action':'source-add','content-type':'application/json'},
      body:JSON.stringify({name:'x'})
    });
    assert.equal(unavailable.status,503);
    assert.equal((await unavailable.json()).code,'unified_bridge_not_configured');
  });
});

test('code issuance view exposes copy, export and safe masked ledger',async()=>{
  await withServer({adminToken:secret},async base=>{
    const response=await fetch(base+'/operator',{headers:{authorization:auth}});
    assert.equal(response.status,200);
    const html=await response.text();
    assert.match(html,/id="codes-issued"/);
    assert.match(html,/id="codes-list"/);
    assert.match(html,/نسخ جميع الأكواد/);
    assert.match(html,/حفظ الأكواد TXT/);
    assert.match(html,/لم تصل الأكواد الكاملة/);
    assert.match(html,/code\.codeHint/);
    assert.match(html,/recentlyIssuedCodes/);
    assert.match(html,/نسخ الكود/);
    assert.match(html,/الرقم الكامل غير قابل للاسترجاع/);
    assert.doesNotMatch(html,/localStorage\.setItem\([^)]*code/);
  });
});

test('live dashboard refreshes running HLS probes and clarifies unsupported native HLS',async()=>{
  await withServer({adminToken:secret},async base=>{
    const reply=await fetch(base+'/operator',{headers:{authorization:auth}});
    assert.equal(reply.status,200);
    const html=await reply.text();
    assert.match(html,/liveProbeRefresh=setTimeout\(loadLive,4000\)/);
    assert.match(html,/canPlayType\("application\/vnd\.apple\.mpegurl"\)/);
    assert.match(html,/restream_provider_denied/);
    assert.match(html,/القناة غير موجودة لدى المصدر/);
  });
});

test('newly issued encrypted codes have a persistent authenticated copy control',async()=>{
  await withServer({adminToken:secret},async base=>{
    const reply=await fetch(base+'/operator',{headers:{authorization:auth}});
    assert.equal(reply.status,200);
    const html=await reply.text();
    assert.match(html,/id="codes-copy-visible"/);
    assert.match(html,/id="library-refresh-source"/);
    assert.match(html,/id="library-smart-toggle"/);
    assert.match(html,/code\.copyAvailable/);
    assert.match(html,/copyCode\(code\)/);
    assert.match(html,/api\("code\/"\+key\+"\/reveal"\)/);
    assert.match(html,/source-sync/);
    assert.match(html,/لا يستخدم نموذج AI خارجي/);
  });
});

test('full-library review UI is valid JavaScript with separate deliberate approval actions',async()=>{
  await withServer({adminToken:secret},async base=>{
    const r=await fetch(base+'/operator',{headers:{authorization:auth}});
    assert.equal(r.status,200);
    const page=await r.text();
    assert.match(page,/id="library-review-run"/);
    assert.match(page,/id="library-review-export"/);
    assert.match(page,/id="library-review-summary"/);
    assert.match(page,/id="library-review-suggestions"/);
    assert.match(page,/action\("library-title","library-title"/);
    assert.match(page,/library-review\?/);
    const script=page.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
    assert.ok(script,'operator script exists');
    assert.doesNotThrow(()=>new Function(script[1]),'embedded operator JS parses');
  });
});

test('optional model AI is visibly distinct from local rules and requires affirmative action',async()=>{
  await withServer({adminToken:secret},async base=>{
    const reply=await fetch(base+'/operator',{headers:{authorization:auth}});
    assert.equal(reply.status,200);
    const html=await reply.text();
    assert.match(html,/id="library-ai-run"/);
    assert.match(html,/id="library-ai-status"/);
    assert.match(html,/id="library-ai-results"/);
    assert.match(html,/api\("library-ai\/status"\)/);
    assert.match(html,/action\("library-ai","library-ai"/);
    assert.match(html,/libraryAIProvider==="gemini"/);
    assert.match(html,/id="library-ai-check"/);
    assert.match(html,/لا تُطبّق اقتراحات AI تلقائيًا/);
    const script=html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
    assert.ok(script);
    assert.doesNotThrow(()=>new Function(script[1]));
  });
});

test('operator shows sanitized relay error counts separately from viewer numbers',async()=>{
  await withServer({adminToken:secret},async base=>{
    const response=await fetch(base+'/operator',{headers:{authorization:auth}});
    assert.equal(response.status,200);
    const html=await response.text();
    assert.match(html,/id="relay-errors"/);
    assert.match(html,/id="relay-error-breakdown"/);
    assert.match(html,/relayFailureCounts/);
    assert.match(html,/أخطاء Relay منذ آخر تشغيل/);
    assert.match(html,/لا يشمل النسخ القديمة/);
  });
});

test('shared source circuit and slow-viewer metrics are visible only in operator view',async()=>{
  await withServer({adminToken:secret},async base=>{
    const r=await fetch(base+'/operator',{headers:{authorization:auth}});
    assert.equal(r.status,200);
    const html=await r.text();
    assert.match(html,/id="fanout-cooldowns"/);
    assert.match(html,/id="fanout-provider-failures"/);
    assert.match(html,/id="fanout-slow-disconnects"/);
    assert.match(html,/fanout\.cooldownFeeds/);
    const script=html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
    assert.ok(script);
    assert.doesNotThrow(()=>new Function(script[1]));
  });
});

test('premium operator UX preserves every workflow and is accessible on TV/mobile',async()=>{
  await withServer({adminToken:secret},async base=>{
    const response=await fetch(base+'/operator',{headers:{authorization:auth}});
    assert.equal(response.status,200);
    const html=await response.text();
    assert.match(html,/class="quick-hero"/);
    assert.match(html,/data-go="codes" data-focus="codes-label"/);
    assert.match(html,/data-go="library" data-focus="library-source"/);
    assert.match(html,/data-go="restream" data-focus="live-source"/);
    assert.match(html,/data-go="diagnostics" data-focus="diagnostic-source"/);
    assert.match(html,/id="command-palette"/);
    assert.match(html,/id="command-search"/);
    assert.match(html,/aria-keyshortcuts="Control\+K"/);
    assert.match(html,/aria-pressed="false"/);
    assert.match(html,/id="last-updated"/);
    assert.match(html,/prefers-reduced-motion/);
    assert.match(html,/code\.copyAvailable/);
    assert.match(html,/id="library-review-run"/);
    assert.match(html,/id="library-ai-run"/);
    assert.match(html,/id="fanout-cooldowns"/);
    assert.match(html,/timeZone:"Asia\/Riyadh"/);
    assert.doesNotMatch(html,/https:\/\/fonts\./);
    const script=html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
    assert.ok(script,'nonce-bound operator script exists');
    assert.doesNotThrow(()=>new Function(script[1]),'all dashboard JS remains valid');
  });
});

test('AUTO HEALTH read endpoint requires operator credentials and never exposes subscriber secrets',async()=>{
  await withServer({adminToken:secret},async base=>{
    const noAuth=await fetch(base+'/operator/api/auto-health');
    assert.equal(noAuth.status,401);
    const response=await fetch(base+'/operator/api/auto-health',{
      headers:{authorization:auth}});
    assert.equal(response.status,200);
    const data=await response.json();
    assert.equal(data.customerTrafficChanged,false);
    assert.equal(data.scope,'operator_restream_only');
    assert.equal(data.recoveryProbeEnabled,false);
    assert.equal(JSON.stringify(data).includes('password'),false);
    const html=await (await fetch(base+'/operator',{headers:{authorization:auth}})).text();
    assert.match(html,/id="auto-health-panel"/);
    assert.match(html,/id="auto-health-status"/);
    assert.match(html,/id="auto-health-events"/);
    assert.match(html,/loadAutoHealth\(\)/);
    assert.match(html,/لا نعيد الاتصال بالمصدر تلقائيًا/);
    const script=html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
    assert.ok(script);assert.doesNotThrow(()=>new Function(script[1]));
  });
});

test('BLOFY SECURITY is private, aggregated, and visible in the operator console',async()=>{
  await withServer({adminToken:secret,relaySharedToken:'test-stream-relay-secret-abcdefghijklmnopqrstuvwxyz'},async base=>{
    const anonymous=await fetch(base+'/operator/api/security');
    assert.equal(anonymous.status,401);
    const report=await fetch(base+'/operator/api/security',{headers:{authorization:auth}});
    assert.equal(report.status,200);
    const body=await report.json();
    assert.equal(body.protection.operatorBruteForce,true);
    assert.equal(body.protection.relayIssuanceThrottle,true);
    assert.equal(body.relay.activeTickets,0);
    assert.equal(body.operator.failedAuthAttempts,1);
    assert.doesNotMatch(JSON.stringify(body),/password|token|sourceUrl|customerIp/);
    const page=await (await fetch(base+'/operator',{headers:{authorization:auth}})).text();
    assert.match(page,/id="security-center"/);
    assert.match(page,/loadSecurity\(\)/);
  });
});
test('invalid operator passwords are rate-limited but correct credentials never lock out',async()=>{
  await withServer({adminToken:secret},async base=>{
    const bad='Basic '+Buffer.from('operator:wrong-password').toString('base64');
    let capped=0;
    for(let i=0;i<16;i++){
      const resp=await fetch(base+'/operator/api/security',{headers:{authorization:bad}});
      if(resp.status===429)capped++;
      else assert.equal(resp.status,401);
    }
    assert.ok(capped>=4);
    const valid=await fetch(base+'/operator/api/security',{headers:{authorization:auth}});
    assert.equal(valid.status,200);
    const body=await valid.json();
    assert.equal(body.operator.failedAuthAttempts,16);
    assert.equal(body.operator.throttledAuthAttempts,capped);
    assert.ok(!('ipAddresses' in body.operator));
  });
});


test('shared-live 26-second canary endpoint requires operator auth and explicit rights',async()=>{
 await withServer({adminToken:secret},async base=>{
  const denied=await fetch(base+'/operator/api/shared-live/probe',{method:'POST'});
  assert.equal(denied.status,401);
  const noHeader=await fetch(base+'/operator/api/shared-live/probe',{
   method:'POST',headers:{authorization:auth,'content-type':'application/json'},
   body:JSON.stringify({sourceId:'11111111-1111-4111-8111-111111111111',
    channelId:'100',rightsConfirmed:true})
  });
  assert.equal(noHeader.status,403);
  const noRights=await fetch(base+'/operator/api/shared-live/probe',{
   method:'POST',headers:{authorization:auth,
    'x-blofy-operator-action':'shared-live-probe',
    'content-type':'application/json'},
   body:JSON.stringify({sourceId:'11111111-1111-4111-8111-111111111111',
    channelId:'100',rightsConfirmed:false})
  });
  assert.equal(noRights.status,403);
  const body=await noRights.json();
  assert.equal(body.code,'stream_rights_confirmation_required');
  assert.doesNotMatch(JSON.stringify(body),/sourceUrl|token|password/);
  const page=await(await fetch(base+'/operator',{headers:{authorization:auth}})).text();
  assert.match(page,/id="shared-live-probe"/);
  assert.match(page,/id="shared-live-probe-result"/);
 });
});

test('new live paths tell the operator On-Demand is not verified playback',async()=>{
 await withServer({adminToken:secret},async base=>{
  const r=await fetch(base+'/operator',{headers:{authorization:auth}});
  assert.equal(r.status,200);
  const page=await r.text();
  assert.match(page,/جاهز عند الطلب · لا يوجد سحب حالي/);
  assert.match(page,/لم يبدأ HLS/);
  assert.match(page,/لم يبدأ سحب المصدر بعد/);
  assert.match(page,/اضغط فحص HLS في صف القناة/);
  assert.doesNotMatch(page,/\b0 سحب مباشر\b/);
 });
});

test('read-only shared-source readiness is authenticated and never leaks source secrets',async()=>{
 await withServer({adminToken:secret},async base=>{
  const bad=await fetch(base+'/operator/api/shared-live/status');
  assert.equal(bad.status,401);
  const ok=await fetch(base+'/operator/api/shared-live/status',{headers:{authorization:auth}});
  assert.equal(ok.status,200);
  const body=await ok.json();
  assert.equal(body.ok,true);
  assert.equal(body.state,'not_tested');
  assert.equal(body.last,null);
  assert.equal(body.customerTrafficChanged,false);
  assert.doesNotMatch(JSON.stringify(body),/sourceUrl|password|username|ticket|credential/);
  const html=await (await fetch(base+'/operator',{headers:{authorization:auth}})).text();
  assert.match(html,/id="shared-live-readiness-state"/);
  assert.match(html,/id="shared-live-readiness-upstreams"/);
  assert.match(html,/loadSharedReadiness\(\)/);
  const script=html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
  assert.ok(script);assert.doesNotThrow(()=>new Function(script[1]));
 });
});

test('security dashboard describes active fanout feeds, bounded retry and recovered streams',async()=>{
 await withServer({adminToken:secret},async base=>{
  const r=await fetch(base+'/operator',{headers:{authorization:auth}});
  assert.equal(r.status,200);
  const page=await r.text();
  for(const id of ['security-active-feeds','security-viewers',
    'security-source-sessions','security-initial-retries',
    'security-reconnect-recovered','security-source-outages'])
   assert.ok(page.includes('id="'+id+'"'),id);
  assert.match(page,/لا توجد قناة مشتركة نشطة الآن/);
  assert.match(page,/المقاييس إجمالية منذ آخر تشغيل/);
 });
});

test('authenticated security dashboard has anonymous per-channel stream diagnostics',async()=>{
 await withServer({adminToken:secret},async base=>{
  const res=await fetch(base+'/operator',{headers:{authorization:auth}});
  assert.equal(res.status,200);
  const html=await res.text();
  for(const id of ['security-channel-health','security-channel-events'])
   assert.match(html,new RegExp('id="'+id+'"'));
  assert.match(html,/لا توجد قنوات مشتركة قيد المشاهدة/);
  assert.match(html,/توقف لعدم وجود مشاهدين/);
  const script=html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
  assert.ok(script);
  assert.doesNotThrow(()=>new Function(script[1]));
 });
});


test('website proxy credential works independently and cannot replace the original operator secret',async()=>{
  const proxyToken='dedicated-private-website-proxy-credential-1234567890';
  const proxyAuth='Basic '+Buffer.from('operator:'+proxyToken).toString('base64');
  await withServer({adminToken:secret,operatorProxyToken:proxyToken},async base=>{
    assert.equal((await fetch(base+'/operator')).status,401);
    assert.equal((await fetch(base+'/operator',{headers:{authorization:auth}})).status,200);
    assert.equal((await fetch(base+'/operator',{headers:{authorization:proxyAuth}})).status,200);
    assert.equal((await fetch(base+'/operator/api/state',{headers:{authorization:proxyAuth}})).status,200);
    assert.equal((await fetch(base+'/operator',{headers:{authorization:'Basic '+Buffer.from('operator:invalid').toString('base64')}})).status,401);
  });
});
test('short or missing proxy credential is never an operator credential',async()=>{
  await withServer({adminToken:secret,operatorProxyToken:'short'},async base=>{
    const denied=await fetch(base+'/operator',{headers:{authorization:'Basic '+Buffer.from('operator:short').toString('base64')}});
    assert.equal(denied.status,401);
    assert.equal((await fetch(base+'/operator',{headers:{authorization:auth}})).status,200);
  });
});


test('bounded media probe queue is protected and inert without explicit approvals',async()=>{
  await withServer({adminToken:secret},async base=>{
    const anonymous=await fetch(base+'/operator/api/media-scan/queue');
    assert.equal(anonymous.status,401);
    const response=await fetch(base+'/operator/api/media-scan/queue',{
      headers:{authorization:auth}
    });
    assert.equal(response.status,200);
    const state=await response.json();
    assert.equal(state.ok,true);
    assert.equal(state.requiresExplicitStart,true);
    assert.equal(state.maxPerRun,2);
    assert.equal(state.concurrentProbes,1);
    assert.equal(state.newOperatorPathsCreated,0);
    assert.equal(state.upstreamSessionsCreated,null);
    assert.equal(state.job,null);
    const panel=await fetch(base+'/operator',{headers:{authorization:auth}});
    assert.match(await panel.text(),/id="media-probe-queue-start"/);
    const noHeader=await fetch(base+'/operator/api/media-scan/queue/start',{
      method:'POST',headers:{authorization:auth,'content-type':'application/json'},
      body:'{}'
    });
    assert.equal(noHeader.status,403);
    const noConsent=await fetch(base+'/operator/api/media-scan/queue/start',{
      method:'POST',headers:{authorization:auth,
        'content-type':'application/json',
        'x-blofy-operator-action':'media-scan-start'},
      body:JSON.stringify({paths:['live-123456abcdef']})
    });
    assert.equal(noConsent.status,403);
    assert.equal((await noConsent.json()).code,'operator_live_probe_confirmation_required');
    const noActive=await fetch(base+'/operator/api/media-scan/queue/start',{
      method:'POST',headers:{authorization:auth,
        'content-type':'application/json',
        'x-blofy-operator-action':'media-scan-start'},
      body:JSON.stringify({paths:['live-123456abcdef'],rightsConfirmed:true,
        capacityAcknowledged:true})
    });
    assert.equal(noActive.status,409);
    assert.equal((await noActive.json()).code,'operator_live_probe_path_not_active');
  });
});


test('media scan result UI describes diagnosed audio/video status and safe JSON/CSV exports',async()=>{
  await withServer({adminToken:secret},async base=>{
    const response=await fetch(base+'/operator',{headers:{authorization:auth}});
    assert.equal(response.status,200);
    const page=await response.text();
    assert.match(page,/id="media-probe-queue-export-json"/);
    assert.match(page,/id="media-probe-queue-export-csv"/);
    assert.match(page,/id="media-probe-queue-history"/);
    assert.match(page,/id="media-probe-queue-summary"/);
    assert.match(page,/diagnosis\.nextStep/);
    assert.match(page,/completeCatalogVerified|decodedVideo|videoDecoded/);
    assert.doesNotMatch(page,/localStorage\.setItem\([^)]*media-probe-queue/);
  });
});


test('synthetic decoder lab status is owner-only and cannot trigger any decoder action',async()=>{
  await withServer({adminToken:secret},async base=>{
    const noAuth=await fetch(base+'/operator/api/media-scan/decoder-lab');
    assert.equal(noAuth.status,401);
    const allowed=await fetch(base+'/operator/api/media-scan/decoder-lab',{
      headers:{authorization:auth}
    });
    assert.equal(allowed.status,200);
    const report=await allowed.json();
    assert.equal(report.readOnly,true);
    assert.equal(report.scope,'synthetic_local_only');
    assert.equal(report.productionStreamVerified,false);
    assert.ok(['not_configured','unavailable','synthetic_verified'].includes(report.state));
    assert.equal((await fetch(base+'/operator/api/media-scan/decoder-lab',{
      method:'POST',headers:{authorization:auth,'content-type':'application/json'},
      body:'{}'
    })).status,404);
    const page=await fetch(base+'/operator',{headers:{authorization:auth}});
    const html=await page.text();
    assert.match(html,/id="decoder-lab-panel"/);
    assert.match(html,/id="decoder-lab-audio-frames"/);
    assert.match(html,/api\("media-scan\/decoder-lab"\)/);
    assert.match(html,/productionStreamVerified===false/);
  });
});


test('decoder audio matrix is visible as explicit synthetic-only observations',async()=>{
  await withServer({adminToken:secret},async base=>{
    const response=await fetch(base+'/operator',{headers:{authorization:auth}});
    assert.equal(response.status,200);
    const html=await response.text();
    assert.match(html,/id="decoder-lab-codec-rows"/);
    assert.match(html,/showDecoderLabCodecs/);
    assert.match(html,/MP2 · AAC · AC3 · E-AC3/);
    assert.match(html,/توافق الترميز مع Android 9/);
  });
});


test('manual owner TS analyzer remains protected, inactive without confirmation, and never auto-fetches a channel',async()=>{
  await withServer({adminToken:secret},async base=>{
    const bytes=Buffer.alloc(188*12);
    for(let i=0;i<12;i++){bytes[188*i]=0x47;bytes[188*i+3]=0x10;}
    const unauth=await fetch(base+'/operator/api/media-scan/owner-sample',{
      method:'POST',headers:{'content-type':'video/mp2t',
        'x-blofy-operator-action':'media-scan-owner-sample',
        'x-blofy-sample-rights':'confirmed'},body:bytes
    });
    assert.equal(unauth.status,401);
    const noRights=await fetch(base+'/operator/api/media-scan/owner-sample',{
      method:'POST',headers:{authorization:auth,
        'content-type':'video/mp2t',
        'x-blofy-operator-action':'media-scan-owner-sample'},body:bytes
    });
    assert.equal(noRights.status,403);
    assert.equal((await noRights.json()).code,'operator_sample_rights_required');
    const noLab=await fetch(base+'/operator/api/media-scan/owner-sample',{
      method:'POST',headers:{authorization:auth,
        'content-type':'video/mp2t',
        'x-blofy-operator-action':'media-scan-owner-sample',
        'x-blofy-sample-rights':'confirmed'},body:bytes
    });
    assert.equal(noLab.status,503);
    assert.equal((await noLab.json()).code,'sample_lab_not_configured');
    const page=await fetch(base+'/operator',{headers:{authorization:auth}});
    const html=await page.text();
    assert.match(html,/id="owner-ts-sample-panel"/);
    assert.match(html,/id="owner-ts-sample-file"/);
    assert.match(html,/id="owner-ts-sample-consent"/);
    assert.match(html,/x-blofy-sample-rights/);
    assert.match(html,/لا يفتح النظام اتصالًا جديدًا بالمصدر/);
  });
});


test('passive sample remains owner-only, opt-in, and does not start disconnected channels',async()=>{
  const previous=process.env.BLOFY_DECODER_LAB_SAMPLE_TOKEN;
  process.env.BLOFY_DECODER_LAB_SAMPLE_TOKEN='TEST_ONLY_PASSIVE_CAPTURE_TOKEN_NOT_PUBLIC_OR_REAL_1234567';
  try{
    await withServer({adminToken:secret},async base=>{
      const url=base+'/operator/api/media-scan/passive-sample';
      const body=JSON.stringify({path:'live-123456abcdef',rightsConfirmed:true});
      const unauthorized=await fetch(url,{method:'POST',
        headers:{'content-type':'application/json',
          'x-blofy-operator-action':'media-scan-passive-sample'},body});
      assert.equal(unauthorized.status,401);
      const noAction=await fetch(url,{method:'POST',
        headers:{authorization:auth,'content-type':'application/json'},body});
      assert.equal(noAction.status,403);
      const noConsent=await fetch(url,{method:'POST',
        headers:{authorization:auth,'content-type':'application/json',
          'x-blofy-operator-action':'media-scan-passive-sample'},
        body:JSON.stringify({path:'live-123456abcdef',rightsConfirmed:false})});
      assert.equal(noConsent.status,403);
      assert.equal((await noConsent.json()).code,'passive_sample_rights_required');
      const disconnected=await fetch(url,{method:'POST',
        headers:{authorization:auth,'content-type':'application/json',
          'x-blofy-operator-action':'media-scan-passive-sample'},body});
      assert.equal(disconnected.status,404);
      assert.equal((await disconnected.json()).code,'passive_capture_path_not_found');
      const page=await fetch(base+'/operator',{headers:{authorization:auth}});
      assert.equal(page.status,200);
      const html=await page.text();
      for(const id of ['passive-ts-refresh','passive-ts-path','passive-ts-rights',
        'passive-ts-run','passive-ts-status'])assert.ok(html.includes('id="'+id+'"'));
      assert.match(html,/media-scan\/passive-sample/);
      assert.match(html,/لا يفتح مسار Xtream أو HLS جديدًا/);
    });
  }finally{
    if(previous===undefined)delete process.env.BLOFY_DECODER_LAB_SAMPLE_TOKEN;
    else process.env.BLOFY_DECODER_LAB_SAMPLE_TOKEN=previous;
  }
});


test('original STREAM admin remains navigable to entire BLOFY website from same-origin portal',async()=>{
  await withServer({adminToken:secret},async base=>{
    const response=await fetch(base+'/operator',{headers:{authorization:auth}});
    assert.equal(response.status,200);
    const html=await response.text();
    assert.match(html,/class="blofy-top-website-link" href="https:\/\/blofyplayer\.com\/admin"/);
    assert.match(html,/href="https:\/\/blofyplayer\.com\/admin\/control-center\/health"/);
    assert.match(html,/href="https:\/\/updates\.blofyplayer\.com\/downloads"/);
    for(const tab of ['sources','restream','library','accounts','codes','distributors','diagnostics']){
      assert.match(html,new RegExp('data-tab="'+tab+'"'));
    }
    assert.doesNotMatch(html,/<iframe\s/i);
  });
});


test('operator overview uses the same explicitly configured isolated bridge as STREAM',async()=>{
 const calls=[];
 const bridgeSecret='migration-bridge-test-key-more-than-forty-characters';
 await withServer({adminToken:secret,unifiedSecret:bridgeSecret,unifiedOrigin:'http://127.0.0.1:18083',fetchImpl:async(url,init)=>{
  calls.push({url:String(url),auth:init.headers.authorization});
  return new Response(JSON.stringify({ok:true,totals:{servers:1}}),{status:200});
 }},async base=>{
  assert.equal((await fetch(base+'/operator/api/overview')).status,401);
  assert.equal(calls.length,0);
  const r=await fetch(base+'/operator/api/overview',{headers:{authorization:auth}});
  assert.equal(r.status,200);
  assert.equal((await r.json()).totals.servers,1);
  assert.deepEqual(calls,[{url:'http://127.0.0.1:18083/internal/blofy-stream/overview',auth:'Bearer '+bridgeSecret}]);
 });
});

"""Owner-authorized simultaneous playback through the official BLOFY web UI.
One Chromium, isolated browser contexts, normal login/logout, no quota overrides.
Authentication is deliberately paced; playback starts together after preparation.
"""
import argparse
import asyncio
from datetime import datetime, timezone
import json
from pathlib import Path
import secrets
import time
from collections import Counter
from urllib.parse import urlencode, urlsplit, parse_qs
from batch_check import (ORIGIN, WEB_URL, DEFAULT_HOME, load_accounts, device_key,
    same_origin, endpoint, media_request, scan_servers, save_report, utc, VIDEO_SAMPLE)
from browser_qoe import ProgressTracker
from diagnostics import diagnose

async def prepare(browser, account, key, slot):
    row=slot["row"]
    ctx=await browser.new_context(accept_downloads=False,viewport={"width":960,"height":540})
    slot["context"]=ctx
    await ctx.add_init_script("if(location.origin==="+json.dumps(ORIGIN)+"){localStorage.setItem('blofy_stream_web_device_v1',"+json.dumps(key)+");}")
    page=await ctx.new_page()
    slot["page"]=page
    page.set_default_timeout(15000)
    async def restrict(route):
        if route.request.is_navigation_request() and not same_origin(route.request.url):
            await route.abort()
        else:await route.fallback()
    await page.route("**/*",restrict)
    def seen(r):
        if media_request(r.url):slot["http"][str(r.status)]+=1
    def failed(r):
        if media_request(r.url):row["mediaRequestFailures"]+=1
    page.on("response",seen)
    page.on("requestfailed",failed)
    await page.goto(WEB_URL,wait_until="domcontentloaded",timeout=30000)
    if not same_origin(page.url):raise RuntimeError("origin")
    await page.locator("#stream-login-form").wait_for()
    mode=account["mode"]
    if mode=="code":
        await page.locator("#activation-code").fill(account["code"])
        path="/api/redeem"
    else:
        control=page.locator("#login-mode-"+mode)
        await page.wait_for_function("(id)=>{const e=document.getElementById(id);return e&&!e.disabled}",arg="login-mode-"+mode,timeout=15000)
        await control.click()
        if mode=="xtream":
            for field in ("host","username","password"):
                await page.locator("#provider-"+field).fill(account[field])
        else:await page.locator("#provider-url").fill(account["url"])
        path="/api/direct-login"
    if not same_origin(page.url):raise RuntimeError("origin")
    slot["attempted"]=True
    async with page.expect_response(lambda r:endpoint(r,path),timeout=45000) as response:
        await page.locator("#redeem").click()
    result=await response.value
    row["loginHttp"]=result.status
    if result.status!=200:
        row["result"]="login_rejected"
        return False
    # HTTP 200 alone is not login evidence. The UI can reload immediately.
    try:
        payload=await result.json()
        slot["logged"]=isinstance(payload,dict) and payload.get("ok") is True
        row["loginEvidence"]="response_json" if slot["logged"] else "response_not_confirmed"
    except Exception:row["loginEvidence"]="response_body_unavailable"
    await page.locator('[data-go="live"]:visible').first.wait_for(timeout=35000)
    if not same_origin(page.url):raise RuntimeError("origin")
    if not slot["logged"]:
        check=await page.evaluate("""async () => {
          const r=await fetch('/api/session',{credentials:'same-origin',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(18000)});
          const j=r.status===200?await r.json():{};
          return {http:r.status,ok:j.ok===true,active:j.active===true};
        }""")
        row["sessionHttp"]=check["http"]
        slot["logged"]=check["http"]==200 and check["ok"] and check["active"]
        if slot["logged"]:row["loginEvidence"]="verified_active_session"
    row["result"]="prepared" if slot["logged"] else "login_not_confirmed"
    return slot["logged"]

async def read_channels(slot):
    # Read only a bounded existing catalog page. Do not enter the live
    # view: it automatically opens a potentially different source feed.
    page=slot["page"]
    if not same_origin(page.url):raise RuntimeError("origin")
    result=await page.evaluate("""async () => {
        const r=await fetch('/api/page?kind=live&offset=0&limit=36',
          {credentials:'same-origin',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(25000)});
        if(!r.ok)return {http:r.status,items:[]};
        const j=await r.json();
        return {http:r.status,items:(Array.isArray(j.items)?j.items:[]).slice(0,36).map(x=>({
          id:String(x.stream_id||x.id||''),name:String(x.name||x.title||'').trim().slice(0,75)
        }))};
    }""")
    slot["row"]["catalogHttp"]=result["http"]
    return {x["id"]:x["name"] for x in result["items"]
        if x["id"].isascii() and x["id"].isdigit() and 0<len(x["id"])<=15 and len(x["name"])>=2}

def common_channel(catalogs):
    if not catalogs:return None
    # All accounts must expose the same ID. Use a name shared by all
    # accounts, so the ordinary search interface can locate it reliably.
    for channel,name in catalogs[0].items():
        if all(c.get(channel)==name for c in catalogs[1:]):
            return channel,name
    return None

async def find_channel(slot,channel,name):
    page=slot["page"]
    if not same_origin(page.url):raise RuntimeError("origin")
    await page.locator('[data-go="search"]:visible').first.click()
    await page.locator('[data-search-kind="live"]').click()
    await page.locator("#search-input").fill(name)
    await page.locator("#search-submit").click()
    target=page.locator('[data-details="live:'+channel+'"]:visible').first
    await target.wait_for(timeout=35000)
    slot["target"]=target
    slot["row"]["channelReady"]=True

async def start_live(slot):
    if not same_origin(slot["page"].url):raise RuntimeError("origin")
    slot["start"]=time.monotonic()
    await slot["target"].click()
    slot["row"]["result"]="playback_started"

async def sample(slot,deadline):
    row,page=slot["row"],slot["page"]
    tracker=ProgressTracker()
    first=None
    video_error=False
    last=None
    try:
        while time.monotonic()<deadline:
            if not same_origin(page.url):raise RuntimeError("origin")
            now=time.monotonic()
            if last is not None:row["maxSamplingGapMs"]=max(row["maxSamplingGapMs"],round((now-last)*1000))
            last=now
            data=await asyncio.wait_for(page.evaluate(VIDEO_SAMPLE),timeout=10)
            samples=tracker.sample(data,now)
            row["samples"]+=1
            for v in samples:
                if v.get("error"):video_error=True
                if first is None and v.get("width",0)>0 and (v.get("currentTime") or 0)>0 and (v.get("totalFrames") or 0)>0:
                    first=now
                    row["firstPictureMs"]=round((now-slot["start"])*1000)
                    slot["first"]=now
                for dst,src in (("noFrameProgressMs","noFrameProgressMs"),("waitingMs","waitingMs"),("backwardPositionEvents","backwardPositionEvents")):
                    row[dst]=max(row[dst],v["qoe"][src])
                n=v.get("droppedFrames")
                if type(n) is int:row["droppedFrames"]=max(row["droppedFrames"] or 0,n)
            await asyncio.sleep(1)
        row["result"]="video_error" if video_error else "no_picture_evidence" if first is None else "sampling_gap" if row["maxSamplingGapMs"]>2500 else "playback_warning" if row["noFrameProgressMs"]>=2000 or row["waitingMs"]>=2000 or row["backwardPositionEvents"] else "picture_observed"
    except Exception:row["result"]="failed_playback"
    finally:slot["end"]=time.monotonic()

async def cleanup(slot):
    row,page,ctx=slot["row"],slot.get("page"),slot.get("context")
    try:
        if page and slot["attempted"] and same_origin(page.url):
            # Use the official same-origin logout once, even if login evidence
            # was lost. This closes media and clears normal account cookies.
            check=await asyncio.wait_for(page.evaluate("""async()=> {
                const r=await fetch('/api/logout',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(15000)});
                const j=r.status===200?await r.json():{};
                return r.status===200&&j.ok===true;
            }"""),timeout=20)
            row["logoutConfirmed"]=check is True
    except Exception:pass
    finally:
        if ctx:
            try:await asyncio.wait_for(ctx.close(),timeout=15)
            except Exception:row["logoutConfirmed"]=False
        row["mediaHttp"]=dict(slot["http"])

def make_slot(account):
    return {"row":{"id":account["id"],"mode":account["mode"],"result":"not_started",
        "loginHttp":None,"logoutConfirmed":False,"firstPictureMs":None,"samples":0,
        "maxSamplingGapMs":0,"noFrameProgressMs":0,"waitingMs":0,"backwardPositionEvents":0,
        "droppedFrames":None,"mediaRequestFailures":0,"mediaHttp":{}},
        "http":Counter(),"attempted":False,"logged":False}

async def run_parallel(browser,accounts,key,seconds,report,checkpoint,observe=None,login_spacing=6):
    slots=[make_slot(a) for a in accounts]
    report["accounts"]=[s["row"] for s in slots]
    report["prepared"]=0
    report["sameChannelConfirmed"]=False
    report["pictureObserved"]=0
    report["allPictureObservationOverlapMs"]=0
    checkpoint()
    try:
        # Pace normal auth; no bypass or retry on rate limit / unknown writes.
        for i,(account,slot) in enumerate(zip(accounts,slots)):
            print(f'LOGIN {i+1}/{len(accounts)} {account["id"]} {account["mode"]}',flush=True)
            try:ok=await prepare(browser,account,key,slot)
            except Exception:
                slot["row"]["result"]="failed_login"
                ok=False
            checkpoint()
            if not ok:
                report["stopReason"]="Login not confirmed or rejected; shared playback not started."
                return
            report["prepared"]+=1
            if i+1<len(slots):await asyncio.sleep(login_spacing)
        # Confirm a shared entitlement and exact search result BEFORE any
        # media player is opened. Keep all source connection limits intact.
        catalogs=[]
        for i,slot in enumerate(slots):
            print(f'CATALOG {i+1}/{len(slots)}',flush=True)
            try:items=await read_channels(slot)
            except Exception:items={}
            if not items:
                slot["row"]["result"]="catalog_unavailable"
                report["stopReason"]="Catalog not confirmed; no media started."
                return
            catalogs.append(items)
        chosen=common_channel(catalogs)
        if chosen is None:
            report["stopReason"]="No identical shared channel in bounded catalog pages; no media started."
            return
        channel,name=chosen
        for i,slot in enumerate(slots):
            print(f'CHANNEL {i+1}/{len(slots)}',flush=True)
            try:await find_channel(slot,channel,name)
            except Exception:
                slot["row"]["result"]="channel_not_found"
                report["stopReason"]="Exact channel not found in normal search; no media started."
                return
        report["sameChannelConfirmed"]=True
        checkpoint()
        outcomes=await asyncio.gather(*(start_live(s) for s in slots),return_exceptions=True)
        if any(isinstance(x,BaseException) for x in outcomes):
            report["stopReason"]="One or more players could not be opened; stopped."
            return
        print(f'PLAYING {len(slots)} accounts on one common channel',flush=True)
        deadline=time.monotonic()+seconds
        tasks=[asyncio.create_task(sample(s,deadline)) for s in slots]
        async def snapshot():
            await asyncio.sleep(min(5,seconds/2))
            if observe is not None:
                try:report["serversDuring"]=await asyncio.to_thread(observe)
                except Exception:report["serverSnapshotUnavailable"]=True
        snapshot_task=asyncio.create_task(snapshot())
        try:await asyncio.gather(*tasks)
        finally:await snapshot_task
        seen=[s for s in slots if s.get("first") is not None]
        report["pictureObserved"]=len(seen)
        if len(seen)==len(slots):
            report["allPictureObservationOverlapMs"]=max(0,round((min(s["end"] for s in slots)-max(s["first"] for s in slots))*1000))
        report["completed"]=True
    except Exception:
        report["stopReason"]="Parallel preparation or playback failed; no retries."
    finally:
        # Stop all locally opened sessions, including uncertain login attempts.
        await asyncio.gather(*(cleanup(s) for s in slots),return_exceptions=True)
        if any(s["attempted"] and not s["row"]["logoutConfirmed"] for s in slots):
            report["cleanupUnconfirmed"]=True
            report["completed"]=False
        checkpoint()
        for s in slots:
            r=s["row"]
            print(f'{r["id"]} {r["result"]} logout={r["logoutConfirmed"]}',flush=True)

def mix_m3u(accounts):
    """Split existing Xtream cases between two login modes, never duplicate a subscription."""
    indexes=[i for i,a in enumerate(accounts) if a["mode"]=="xtream"]
    if len(indexes)<2:raise ValueError("At least two Xtream test accounts are required")
    converted=set(indexes[(len(indexes)+1)//2:])
    rows=[]
    for i,a in enumerate(accounts):
        if i not in converted:
            rows.append(dict(a))
            continue
        query=urlencode({"username":a["username"],"password":a["password"],"type":"m3u_plus","output":"ts"})
        rows.append({"id":a["id"],"mode":"m3u","url":"https://y.blofyplayer.com:443/get.php?"+query})
    return rows

def account_identity(account):
    if account["mode"]=="code":return ("code",account["code"])
    if account["mode"]=="xtream":return ("provider",account["username"])
    params=parse_qs(urlsplit(account["url"]).query,keep_blank_values=True)
    user=params.get("username",[])
    password=params.get("password",[])
    if len(user)!=1 or not user[0] or len(password)!=1 or not password[0]:
        raise ValueError("Invalid M3U credentials")
    return ("provider",user[0])

def mode_summary(rows):
    result={}
    for row in rows:
        counts=result.setdefault(row["mode"],{"total":0,"results":{},"logoutConfirmed":0})
        counts["total"]+=1
        status=row["result"]
        counts["results"][status]=counts["results"].get(status,0)+1
        counts["logoutConfirmed"]+=int(row["logoutConfirmed"] is True)
    return result

def main():
    p=argparse.ArgumentParser(description="BLOFY simultaneous authorized same-channel test")
    p.add_argument("--accounts",required=True,type=Path)
    p.add_argument("--confirm-test-accounts",action="store_true")
    p.add_argument("--confirm-shared-feed",action="store_true",help="Confirm 30 viewers are authorized and the prevalidated common feed is within provider limits")
    p.add_argument("--seconds",type=int,choices=(30,60,120),default=60)
    p.add_argument("--include-m3u",action="store_true",help="Convert approximately half the Xtream cases to M3U login without increasing total accounts")
    p.add_argument("--headed",action="store_true")
    p.add_argument("--skip-servers",action="store_true")
    p.add_argument("--key",type=Path,default=Path.home()/".ssh"/"blofy_engine_v2")
    p.add_argument("--device-key-file",type=Path,default=DEFAULT_HOME/"device-key.txt")
    p.add_argument("--output",type=Path,default=DEFAULT_HOME/"reports")
    args=p.parse_args()
    if not args.confirm_test_accounts or not args.confirm_shared_feed:
        p.error("Explicit confirmation of dedicated test accounts and authorized shared-feed capacity is required.")
    try:
        accounts=load_accounts(args.accounts)
        key=device_key(args.device_key_file)
        if not 2<=len(accounts)<=30 or any(a.get("channel_id") for a in accounts):
            raise ValueError("Expected 2–30 accounts without custom channels")
        if args.include_m3u:accounts=mix_m3u(accounts)
        identities=[account_identity(a) for a in accounts]
        if len(set(identities))!=len(accounts):raise ValueError("Duplicate accounts")
        from playwright.async_api import async_playwright
    except (OSError,ValueError,ImportError):p.error("Invalid account file, duplicated accounts, missing dependencies or device key; secrets withheld.")
    stamp=datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")+"-"+secrets.token_hex(3)
    path=args.output/("blofy-parallel-"+stamp+".json")
    report={"startedAt":utc(),"scope":"simultaneous official browser playback of one prevalidated common channel; no provider capacity proof","target":len(accounts),"accounts":[],"completed":False}
    def checkpoint():save_report(path,report)
    async def run():
        async with async_playwright() as pw:
            browser=await pw.chromium.launch(headless=not args.headed,args=["--disable-background-timer-throttling","--disable-renderer-backgrounding","--disable-backgrounding-occluded-windows"])
            try:await run_parallel(browser,accounts,key,args.seconds,report,checkpoint,None if args.skip_servers else lambda:scan_servers(args.key))
            finally:await browser.close()
    try:
        if not args.skip_servers:report["serversBefore"]=scan_servers(args.key)
        checkpoint()
        asyncio.run(run())
    except KeyboardInterrupt:
        report["stopReason"]="Operator cancelled; check cleanup evidence before rerunning."
        report["completed"]=False
    except Exception:
        report["stopReason"]="Runner failure; raw exception withheld."
        report["completed"]=False
    finally:
        if not args.skip_servers:
            try:
                report["serversAfter"]=scan_servers(args.key)
                report["serverDiagnosis"]={n:diagnose((report.get("serversBefore") or {}).get(n),d) for n,d in report["serversAfter"].items()}
            except Exception:report["serverSnapshotUnavailable"]=True
        report["modeSummary"]=mode_summary(report["accounts"])
        report["finishedAt"]=utc()
        checkpoint()
        print("REPORT: "+str(path),flush=True)
    return 0 if report["completed"] else 2

if __name__=="__main__":raise SystemExit(main())

"""Local, sequential authorized BLOFY account smoke tests. Never log credentials."""
import argparse
import concurrent.futures
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import secrets
import time
from urllib.parse import urlsplit
from collections import Counter

from app import HOSTS, collect
from diagnostics import diagnose
from browser_lab import WEB_URL, VIDEO_SAMPLE
from browser_qoe import ProgressTracker

ORIGIN="https://tv.blofyplayer.com"
BLOFY_HOST="https://y.blofyplayer.com"
MAX_ACCOUNTS=30
DEFAULT_HOME=Path(os.environ.get("LOCALAPPDATA",str(Path.home())))/"BLOFY-Control"

def load_accounts(path):
    if path.stat().st_size>131072:raise ValueError("Account file too large")
    data=json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(data,list) or len(data)>MAX_ACCOUNTS:raise ValueError("Expected a JSON list of at most 30 entries")
    items=[]
    for i,row in enumerate(data,1):
        if not isinstance(row,dict):raise ValueError("Invalid account entry "+str(i))
        if row.get("enabled") is False:continue
        mode=row.get("mode")
        def field(k,maxlen=256):
            v=row.get(k)
            if not isinstance(v,str) or not v or len(v)>maxlen or any(ord(c)<32 for c in v):
                raise ValueError("Invalid "+k+" in entry "+str(i))
            return v
        entry={"id":f"test-{i:02d}","mode":mode}
        if mode=="code":
            code=re.sub(r"[\s-]","",field("code",64)).upper()
            if not re.fullmatch(r"[0-9]{8,12}|[A-F0-9]{24}",code):raise ValueError("Invalid code in entry "+str(i))
            entry["code"]=code
        elif mode=="xtream":
            host=field("host",512).rstrip("/")
            if host=="https://y.blofyplayer.com:443":host=BLOFY_HOST
            if host!=BLOFY_HOST:raise ValueError("Entry "+str(i)+": only official BLOFY HTTPS host supported in this release")
            entry.update(host=host,username=field("username"),password=field("password"))
        elif mode=="m3u":
            url=field("url",2048)
            u=urlsplit(url)
            if u.scheme!="https" or u.netloc not in ("y.blofyplayer.com","y.blofyplayer.com:443") or u.path!="/get.php" or u.fragment or not u.query:
                raise ValueError("Entry "+str(i)+": only official BLOFY M3U supported")
            entry["url"]=url
        else:raise ValueError("Unknown mode in entry "+str(i))
        if "channel_id" in row:
            entry["channel_id"]=field("channel_id",32)
            if not re.fullmatch(r"[0-9]+",entry["channel_id"]):raise ValueError("Invalid channel_id in entry "+str(i))
        items.append(entry)
    return items

def device_key(path):
    path.parent.mkdir(parents=True,exist_ok=True)
    try:
        with path.open("x",encoding="ascii") as f:f.write(secrets.token_hex(32))
    except FileExistsError:pass
    key=path.read_text(encoding="ascii").strip()
    if not re.fullmatch(r"[0-9a-f]{64}",key):raise ValueError("Invalid local device key file")
    return key

def same_origin(url):
    u=urlsplit(url)
    return u.scheme=="https" and u.netloc=="tv.blofyplayer.com"

def endpoint(response,path):
    return same_origin(response.url) and urlsplit(response.url).path==path and response.request.method=="POST"

def media_request(url):
    if not same_origin(url):return False
    return urlsplit(url).path.startswith(("/api/media/","/api/hls/","/api/vod/","/api/external/live"))

def run_account(browser,account,key,seconds,observe=None):
    row={"id":account["id"],"mode":account["mode"],"result":"inconclusive","loginHttp":None,"logoutConfirmed":False,"firstPictureFromLiveNavigationMs":None,"mediaHttp":{},"mediaRequestFailures":0,"samples":0,"maxNoFrameProgressMs":0,"maxWaitingMs":0,"maxBackwardPositionEvents":0,"maxDroppedFrames":None}
    http_counts=Counter()
    context=None
    page=None
    login_attempted=False
    logged_in=False
    safe_to_continue=False
    phase="open"
    try:
        context=browser.new_context(accept_downloads=False,viewport={"width":1280,"height":800})
        # Reuse a stable, dedicated test-device identity, not a new device for each code.
        context.add_init_script("if(location.origin==="+json.dumps(ORIGIN)+"){localStorage.setItem('blofy_stream_web_device_v1',"+json.dumps(key)+");}")
        page=context.new_page()
        page.set_default_timeout(12000)
        def restrict(route):
            request=route.request
            if request.is_navigation_request() and not same_origin(request.url):
                route.abort()
            else:route.fallback()
        page.route("**/*",restrict)
        def response_seen(r):
            if media_request(r.url):http_counts[str(r.status)]+=1
        def failed(r):
            if media_request(r.url):row["mediaRequestFailures"]+=1
        page.on("response",response_seen)
        page.on("requestfailed",failed)
        page.goto(WEB_URL,wait_until="domcontentloaded",timeout=25000)
        if not same_origin(page.url):raise RuntimeError("unexpected origin")
        phase="login"
        page.locator("#stream-login-form").wait_for()
        mode=account["mode"]
        if mode=="code":
            page.locator("#activation-code").fill(account["code"])
            login_path="/api/redeem"
        else:
            control=page.locator("#login-mode-"+mode)
            control.wait_for()
            # Allow a bounded wait for the official server's login-modes response.
            page.wait_for_function("(id)=>{const e=document.getElementById(id);return e&&!e.disabled}",arg="login-mode-"+mode,timeout=12000)
            control.click()
            if mode=="xtream":
                for field in ("host","username","password"):
                    page.locator("#provider-"+field).fill(account[field])
            else:page.locator("#provider-url").fill(account["url"])
            login_path="/api/direct-login"
        if not same_origin(page.url):raise RuntimeError("unexpected origin")
        login_attempted=True
        with page.expect_response(lambda r:endpoint(r,login_path),timeout=45000) as response:
            page.locator("#redeem").click()
        result=response.value
        row["loginHttp"]=result.status
        if result.status!=200:
            row["result"]="login_rejected"
            safe_to_continue=result.status in (400,401,403,409,422)
            return row,safe_to_continue
        # The official saved-login UI reloads immediately after a successful
        # exchange. Chromium can discard the POST body during that navigation.
        # Verify the existing cookie-backed session without repeating redemption.
        try:
            payload=result.json()
            logged_in=isinstance(payload,dict) and payload.get("ok") is True
            row["loginEvidence"]="response_json" if logged_in else "response_not_confirmed"
        except Exception:
            row["loginEvidence"]="response_body_unavailable"
        if not logged_in:
            try:
                # Wait for the saved-login reload to settle before querying the
                # session in the browser's original same-origin context.
                page.locator('[data-go="live"]:visible').first.wait_for(timeout=30000)
                if not same_origin(page.url):raise RuntimeError("unexpected origin")
                check=page.evaluate("""async () => {
                    const r=await fetch('/api/session',{credentials:'same-origin',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(18000)});
                    const j=r.status===200?await r.json():{};
                    return {http:r.status,ok:j.ok===true,active:j.active===true};
                }""")
                row["sessionHttp"]=check["http"]
                status=check if check["http"]==200 else {}
                logged_in=isinstance(status,dict) and status.get("ok") is True and status.get("active") is True
                if logged_in:row["loginEvidence"]="verified_active_session"
            except Exception:
                row["loginEvidence"]="session_unconfirmed"
        if not logged_in:
            row["result"]="login_not_confirmed"
            return row,False
        phase="catalog"
        live=page.locator('[data-go="live"]:visible').first
        live.wait_for(timeout=30000)
        start=time.monotonic()
        live.click()
        page.locator("[data-channel]").first.wait_for(timeout=35000)
        if account.get("channel_id"):
            channel=page.locator('[data-channel="'+account["channel_id"]+'"]:visible').first
            if not channel.count():
                raise LookupError("requested channel not visible")
            if "selected" not in (channel.get_attribute("class") or "").split():
                channel.click()
                start=time.monotonic()
        phase="playback"
        tracker=ProgressTracker()
        deadline=time.monotonic()+seconds
        first=False
        video_error=False
        while time.monotonic()<deadline:
            if not same_origin(page.url):raise RuntimeError("unexpected origin")
            samples=tracker.sample(page.evaluate(VIDEO_SAMPLE),time.monotonic())
            row["samples"]+=1
            for v in samples:
                if v.get("error"):video_error=True
                if not first and v.get("width",0)>0 and (v.get("currentTime") or 0)>0 and (v.get("totalFrames") or 0)>0:
                    first=True
                    row["firstPictureFromLiveNavigationMs"]=round((time.monotonic()-start)*1000)
                for dst,src in (("maxNoFrameProgressMs","noFrameProgressMs"),("maxWaitingMs","waitingMs"),("maxBackwardPositionEvents","backwardPositionEvents")):
                    row[dst]=max(row[dst],v["qoe"][src])
                n=v.get("droppedFrames")
                if type(n) is int:row["maxDroppedFrames"]=max(row["maxDroppedFrames"] or 0,n)
            page.wait_for_timeout(1000)
        if observe is not None:
            row["serversDuring"]=observe()
        row["result"]="video_error" if video_error else "no_picture_evidence" if not first else "playback_warning" if row["maxNoFrameProgressMs"]>=2000 or row["maxBackwardPositionEvents"] or row["maxWaitingMs"]>=2000 else "picture_observed"
    except KeyboardInterrupt:
        raise
    except LookupError:
        row["result"]="requested_channel_not_visible"
    except Exception:
        # Exception messages and Playwright traces may contain credentials.
        row["result"]="failed_"+phase
    finally:
        if logged_in and page is not None:
            try:
                if not same_origin(page.url):raise RuntimeError("unexpected origin")
                home=page.locator('[data-go="home"]:visible').first
                if home.count():home.click()
                page.locator('[data-go="settings"]:visible').first.click(timeout=15000)
                with page.expect_response(lambda r:endpoint(r,"/api/logout"),timeout=20000) as response:
                    page.locator("#logout").click()
                row["logoutConfirmed"]=response.value.status==200
            except Exception:pass
        if context is not None:
            try:context.close()
            except Exception:row["logoutConfirmed"]=False
        row["mediaHttp"]=dict(http_counts)
        if logged_in:safe_to_continue=row["logoutConfirmed"]
        elif not login_attempted:safe_to_continue=True
    return row,safe_to_continue

def scan_servers(key):
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        tasks={name:pool.submit(collect,host,key) for name,host in HOSTS.items()}
        return {name:f.result() for name,f in tasks.items()}

def utc():return datetime.now(timezone.utc).isoformat()

def save_report(path,report):
    path.parent.mkdir(parents=True,exist_ok=True)
    temp=path.with_suffix(".tmp")
    temp.write_text(json.dumps(report,ensure_ascii=False,indent=2,allow_nan=False),encoding="utf-8")
    os.replace(temp,path)

def main():
    p=argparse.ArgumentParser(description="BLOFY local sequential QA; no source load test")
    p.add_argument("--accounts",type=Path)
    p.add_argument("--confirm-test-accounts",action="store_true")
    p.add_argument("--seconds",type=int,default=60,choices=(30,60,120))
    p.add_argument("--headed",action="store_true")
    p.add_argument("--skip-servers",action="store_true")
    p.add_argument("--key",type=Path,default=Path.home()/".ssh"/"blofy_engine_v2")
    p.add_argument("--device-key-file",type=Path,default=DEFAULT_HOME/"device-key.txt")
    p.add_argument("--output",type=Path,default=DEFAULT_HOME/"reports")
    args=p.parse_args()
    if args.accounts and not args.confirm_test_accounts:p.error("Use dedicated authorized test accounts and explicitly confirm.")
    try:accounts=load_accounts(args.accounts) if args.accounts else []
    except (OSError,ValueError):p.error("Invalid account file. Check schema, official host and account fields. No secrets are printed.")
    if args.accounts and not accounts:p.error("No enabled test accounts. Fill the local template and enable selected entries.")
    if not accounts and args.skip_servers:p.error("No tests selected")
    if accounts:
        try:
            from playwright.sync_api import sync_playwright
            key=device_key(args.device_key_file)
        except (ImportError,OSError,ValueError):p.error("Install Playwright/Chromium and verify local device key file.")
    stamp=datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")+ "-"+secrets.token_hex(3)
    path=args.output/("blofy-batch-"+stamp+".json")
    report={"startedAt":utc(),"scope":"sequential official browser playback; host-wide transport counters; no provider capacity proof","accounts":[],"serversBefore":None,"serversAfter":None,"completed":False}
    try:
        if not args.skip_servers:
            print("Scanning both servers (read only)",flush=True)
            report["serversBefore"]=scan_servers(args.key)
        save_report(path,report)
        if accounts:
            with sync_playwright() as pw:
                browser=pw.chromium.launch(headless=not args.headed)
                try:
                    for index,account in enumerate(accounts):
                        print(f'{index+1}/{len(accounts)} {account["id"]} {account["mode"]}',flush=True)
                        before=scan_servers(args.key) if not args.skip_servers else None
                        row,proceed=run_account(browser,account,key,args.seconds,
                            observe=None if args.skip_servers else lambda:scan_servers(args.key))
                        during=row.pop("serversDuring",None)
                        if before is not None and during is not None:
                            row["serverObservation"]={name:{
                                "feedsBefore":(before.get(name,{}).get("metrics") or {}).get("activeFeeds"),
                                "feedsDuring":(data.get("metrics") or {}).get("activeFeeds"),
                                "viewersDuring":(data.get("metrics") or {}).get("viewers"),
                                "diagnosis":diagnose(before.get(name),data)
                            } for name,data in during.items()}
                        report["accounts"].append(row)
                        save_report(path,report)
                        print(row["result"]+" | logout="+str(row["logoutConfirmed"]),flush=True)
                        if not proceed:
                            report["stopReason"]="Login or cleanup not confirmed; no further accounts opened."
                            break
                        if index+1<len(accounts):time.sleep(5)
                finally:browser.close()
        report["completed"]=len(report["accounts"])==len(accounts) and "stopReason" not in report
    except KeyboardInterrupt:report["stopReason"]="Operator cancelled"
    except Exception:report["stopReason"]="Runner failure; raw exception withheld"
    finally:
        if not args.skip_servers:
            report["serversAfter"]=scan_servers(args.key)
            report["serverDiagnosis"]={name:diagnose((report["serversBefore"] or {}).get(name),data) for name,data in report["serversAfter"].items()}
        report["finishedAt"]=utc()
        save_report(path,report)
        print("REPORT: "+str(path),flush=True)
    return 0 if report["completed"] else 2

if __name__=="__main__":raise SystemExit(main())

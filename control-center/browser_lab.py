"""One operator-driven BLOFY web QA browser, with anonymous video telemetry.

The dashboard never accepts subscription credentials. The operator signs in
inside the official site using a dedicated test subscription. No automated
login, source retries, extra viewers, or persistent browser profile.
"""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from browser_qoe import ProgressTracker

WEB_URL="https://tv.blofyplayer.com/"
MAX_SECONDS=300
VIDEO_SAMPLE=r"""() => {
 const key=Symbol.for('blofy.qa.anonymous.video.ids');
 const ids=window[key]??(window[key]={map:new WeakMap(),seq:0,epoch:crypto.randomUUID()});
 return Array.from(document.querySelectorAll('video')).slice(0,8).map(v=>{
 if(!ids.map.has(v))ids.map.set(v,++ids.seq);
 const q=v.getVideoPlaybackQuality?.();
 return {sampleId:ids.epoch+":"+ids.map.get(v),paused:v.paused,ended:v.ended,seeking:v.seeking,readyState:v.readyState,
  currentTime:Number.isFinite(v.currentTime)?v.currentTime:null,
  width:v.videoWidth,height:v.videoHeight,error:v.error?.code??null,
  totalFrames:q?.totalVideoFrames??null,droppedFrames:q?.droppedVideoFrames??null};
})}"""

def write_state(folder,data):
    path=folder/"state.json"
    temp=folder/"state.tmp"
    temp.write_text(json.dumps(data,allow_nan=False),encoding="utf-8")
    os.replace(temp,path)

def worker(folder):
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        write_state(folder,{"status":"unavailable","reason":"Install Python playwright and its Chromium browser."})
        return
    try:
        with sync_playwright() as p:
            browser=p.chromium.launch(headless=False,timeout=15000)
            try:
                context=browser.new_context(accept_downloads=False)
                page=context.new_page()
                deadline=time.monotonic()+MAX_SECONDS
                write_state(folder,{"status":"opening","secondsRemaining":MAX_SECONDS})
                page.goto(WEB_URL,wait_until="domcontentloaded",timeout=20000)
                page.set_default_timeout(3000)
                tracker=ProgressTracker()
                while time.monotonic()<deadline and not (folder/"stop").exists() and not page.is_closed():
                    # Do not inspect fields, credentials, page text, media URLs,
                    # cookies, network headers, source names or customer IDs.
                    from urllib.parse import urlsplit
                    u=urlsplit(page.url)
                    rows=[]
                    if u.scheme=="https" and u.netloc=="tv.blofyplayer.com":
                        try:rows=page.evaluate(VIDEO_SAMPLE)
                        except Exception:pass  # navigation may replace the document
                    write_state(folder,{"status":"running","secondsRemaining":max(0,int(deadline-time.monotonic())),"videos":tracker.sample(rows,time.monotonic())})
                    page.wait_for_timeout(1000)
                context.close()
                write_state(folder,{"status":"stopped"})
            finally:
                browser.close()
    except Exception:
        # Playwright errors can contain URLs and credentials; never expose them.
        write_state(folder,{"status":"error","reason":"Browser launch, navigation or telemetry failed."})

class BrowserLab:
    def __init__(self):
        self.lock=threading.RLock()
        self.proc=None
        self.temp=None
        self.started=0

    def status(self):
        with self.lock:
            if self.temp is None:return {"status":"idle"}
            folder=Path(self.temp.name)
            try:
                data=json.loads((folder/"state.json").read_text(encoding="utf-8"))
            except (OSError,ValueError):
                data={"status":"opening"}
            if self.proc is not None and self.proc.poll() is not None and data.get("status") in ("opening","running"):
                return {"status":"error","reason":"Browser process ended."}
            if self.proc is not None and self.proc.poll() is None and (folder/"stop").exists():
                return {"status":"stopping"}
            return data

    def start(self):
        with self.lock:
            if self.proc is not None and self.proc.poll() is None:return {"status":"busy"}
            if self.temp is not None:self.temp.cleanup()
            self.proc=None
            self.temp=tempfile.TemporaryDirectory(prefix="blofy-browser-")
            env={k:os.environ[k] for k in ("PATH","SystemRoot","WINDIR","TEMP","TMP","TMPDIR","HOME","USERPROFILE","LOCALAPPDATA","APPDATA","DISPLAY","WAYLAND_DISPLAY","XDG_RUNTIME_DIR","PLAYWRIGHT_BROWSERS_PATH") if k in os.environ}
            try:
                self.proc=subprocess.Popen([sys.executable,str(Path(__file__).resolve()),"--worker",self.temp.name],env=env,stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            except OSError:
                self.temp.cleanup()
                self.temp=None
                return {"status":"error","reason":"Unable to start isolated browser."}
            self.started=time.monotonic()
            return {"status":"opening"}

    def stop(self):
        with self.lock:
            if self.temp is not None and self.proc is not None and self.proc.poll() is None:
                (Path(self.temp.name)/"stop").touch()
                return {"status":"stopping"}
            return self.status()

    def close(self):
        with self.lock:
            self.stop()
            if self.proc is not None:
                try:self.proc.wait(timeout=25)
                except subprocess.TimeoutExpired:
                    self.proc.terminate()
                    try:self.proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:self.proc.kill();self.proc.wait()
            if self.temp is not None:self.temp.cleanup()
            self.temp=None
            self.proc=None

if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--worker",type=Path,required=True)
    args=parser.parse_args()
    worker(args.worker)

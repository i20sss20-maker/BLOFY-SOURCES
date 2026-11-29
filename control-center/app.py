"""Local, on-demand BLOFY operations dashboard. Python 3.10+, OpenSSH.

No server-side upstream media requests, no subscription secrets, no production writes.
SSH uses the operator's existing key/agent and strict known-host verification.
"""
import argparse
import concurrent.futures
import http.server
import json
import os
from pathlib import Path
import secrets
import subprocess
import threading
from urllib.parse import urlsplit
from synthetic_lab import run_synthetic
from diagnostics import diagnose
from browser_lab import BrowserLab

HOSTS = {"HostBrr": "77.90.2.179", "Linode": "172.239.239.142"}
REMOTE = r'''
import json, os, subprocess, urllib.request, shutil
def run(*args):
    return subprocess.check_output(args,text=True,timeout=5).strip()
unit="blofy-relay-migration"
p=run("systemctl","show",unit,"-p","MainPID","--value")
env=dict(x.split("=",1) for x in open("/proc/"+p+"/environ","rb").read().decode().split("\0") if "=" in x)
req=urllib.request.Request("http://127.0.0.1:19300/internal/relay-health",headers={"Authorization":"Bearer "+env["BLOFY_STREAM_RELAY_SHARED_TOKEN"]})
with urllib.request.urlopen(req,timeout=5) as r:
    d=json.load(r)
f=d["fanout"]
keys=("activeFeeds","viewers","upstreamReconnects","sourceOutages","slowViewerDisconnects","sourceLimitRejections","capacityRejections","sourceReleaseStalls","viewerPaceWaitMs","reconnectDiscontinuityMarkedPids","maxFeeds","maxTotalViewers")
reason_keys=("fanout_upstream_ended","fanout_read_idle_timeout","provider_denied","provider_not_media","provider_not_ts","provider_unavailable","other_transport","relay_origin_unresolved","provider_redirect_denied","relay_private_origin","relay_bad_origin")
clock_keys=("sessions","samples","boundarySamples","backwardAcross","forwardAcross","backwardWithin","forwardWithin","signalledDiscontinuities")
channels=[]
for c in f.get("channels",[])[:64]:
    item={k:c.get(k) for k in ("channel","state","viewers","sourceStarts","reconnects","lastUpstreamMediaDurationMs","lastRetryDelayMs","maxLocalDeliveryDelayMs","lastMediaAgeMs")}
    item["lastFailureReason"]=c.get("lastFailureReason") if c.get("lastFailureReason") in reason_keys else None
    item["clock"]={k:(c.get("transportClock") or {}).get(k) for k in clock_keys}
    channels.append(item)
mem={}
for line in open("/proc/meminfo"):
    k,v=line.split(":",1)
    if k in ("MemTotal","MemAvailable"):mem[k]=int(v.split()[0])
journal=env.get("BLOFY_RELAY_CLEANUP_JOURNAL_DIR","")
out={"ok":d.get("ok") is True,"version":os.path.basename(os.readlink("/proc/"+p+"/cwd")),"instance":open("/proc/sys/kernel/random/boot_id").read().strip()+":"+p+":"+open("/proc/"+p+"/stat").read().rsplit(")",1)[1].split()[19],"restarts":int(run("systemctl","show",unit,"-p","NRestarts","--value")),"cpuCount":os.cpu_count(),"load":os.getloadavg(),"memoryKiB":mem,"diskFreeBytes":shutil.disk_usage("/").free,"direct":d.get("activeDirectMediaClients"),"metrics":{k:f.get(k) for k in keys},"failureReasons":{k:f.get("failureReasons",{}).get(k,0) for k in reason_keys},"latency":f.get("mediaLatency"),"channels":channels,"pendingCleanup":sum(x.startswith(("close-","abandon-")) for x in os.listdir(journal)) if os.path.isdir(journal) else None}
print(json.dumps(out,allow_nan=False))
'''

def collect(host, key):
    try:
        proc = subprocess.run(["ssh","-T","-o","BatchMode=yes","-o","StrictHostKeyChecking=yes","-o","ConnectTimeout=6","-o","IdentitiesOnly=yes","-i",str(key),"root@"+host,"python3 -"],input=REMOTE,text=True,capture_output=True,timeout=18)
        if proc.returncode != 0:
            return {"error":"SSH/collector failed; verify key agent, known host and service."}
        if len(proc.stdout)>512000:
            return {"error":"Collector response exceeded size limit."}
        result=json.loads(proc.stdout)
        if not isinstance(result,dict) or "metrics" not in result:
            return {"error":"Unexpected collector response."}
        return result
    except (OSError,subprocess.TimeoutExpired,ValueError):
        return {"error":"Unable to collect snapshot."}

def make_handler(key, token, port, browser_lab=None):
    browser_lab=browser_lab or BrowserLab()
    lock=threading.Lock()
    lab_lock=threading.Lock()
    previous={ }
    html=Path(__file__).with_name("index.html").read_text(encoding="utf-8")
    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self,*args): pass
        def respond(self,status,body,kind):
            self.send_response(status)
            self.send_header("Content-Type",kind)
            self.send_header("Content-Length",str(len(body)))
            self.send_header("Cache-Control","no-store")
            self.send_header("X-Content-Type-Options","nosniff")
            self.send_header("X-Frame-Options","DENY")
            self.send_header("Referrer-Policy","no-referrer")
            self.send_header("Content-Security-Policy","default-src 'none'; script-src 'nonce-"+token+"'; style-src 'nonce-"+token+"'; connect-src 'self'; media-src blob: https:; frame-ancestors 'none'; base-uri 'none'")
            self.end_headers()
            self.wfile.write(body)
        def do_POST(self):
            if (self.headers.get("Host") != "127.0.0.1:"+str(port)
                or self.path not in ("/api/synthetic-test","/api/browser-start","/api/browser-stop")
                or not secrets.compare_digest(self.headers.get("X-Blofy-Local",""),token)):
                return self.respond(403,b"Forbidden","text/plain")
            if self.headers.get("Transfer-Encoding") or self.headers.get("Content-Length","0")!="0":
                return self.respond(400,b"Unexpected body","text/plain")
            if self.path in ("/api/browser-start","/api/browser-stop"):
                data=browser_lab.start() if self.path.endswith("-start") else browser_lab.stop()
                return self.respond(200,json.dumps(data).encode(),"application/json")
            if not lab_lock.acquire(blocking=False):
                return self.respond(429,b"Busy","text/plain")
            try:
                data=run_synthetic()
                return self.respond(200,json.dumps(data,allow_nan=False).encode(),"application/json")
            finally:
                lab_lock.release()
        def do_GET(self):
            if self.headers.get("Host") != "127.0.0.1:"+str(port):
                return self.respond(403,b"Forbidden","text/plain")
            path=urlsplit(self.path).path
            if path=="/":
                return self.respond(200,html.replace("__NONCE__",token).encode(),"text/html; charset=utf-8")
            if path not in ("/api/snapshot","/api/browser-status") or not secrets.compare_digest(self.headers.get("X-Blofy-Local",""),token):
                return self.respond(403,b"Forbidden","text/plain")
            if path=="/api/browser-status":
                return self.respond(200,json.dumps(browser_lab.status()).encode(),"application/json")
            if not lock.acquire(blocking=False):
                return self.respond(429,b"Busy","text/plain")
            try:
                with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                    futures={name:pool.submit(collect,host,key) for name,host in HOSTS.items()}
                    data={name:future.result() for name,future in futures.items()}
                for name,item in data.items():
                    item["diagnosis"]=diagnose(previous.get(name),item)
                    previous[name]=item
                return self.respond(200,json.dumps(data,allow_nan=False).encode(),"application/json")
            finally: lock.release()
    return Handler

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--key",type=Path,default=Path.home()/".ssh"/"blofy_engine_v2")
    parser.add_argument("--port",type=int,default=8765)
    args=parser.parse_args()
    if not args.key.is_file(): parser.error("SSH private key path is missing")
    if not 1024<=args.port<=65535: parser.error("port must be 1024..65535")
    browser_lab=BrowserLab()
    server=http.server.ThreadingHTTPServer(("127.0.0.1",args.port),make_handler(args.key,secrets.token_hex(24),args.port,browser_lab))
    print("BLOFY Control Center: http://127.0.0.1:"+str(args.port),flush=True)
    try: server.serve_forever()
    except KeyboardInterrupt: pass
    finally:
        server.server_close()
        browser_lab.close()

if __name__=="__main__": main()

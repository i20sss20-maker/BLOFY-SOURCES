"""Operator-only paired screen test, using the existing SSH key.
No media requests, no service changes, no background monitoring.
Run from Windows with Python 3 and OpenSSH. Existing trusted host keys required.
"""
import argparse
import concurrent.futures
import datetime
import json
import pathlib
import subprocess
import sys
import time

HOSTS={"HostBrr":"77.90.2.179","Linode":"172.239.239.142"}
REMOTE=r'''
import json,os,subprocess,time,urllib.request
def main():
    unit="blofy-relay-migration"
    pid=int(subprocess.check_output(["systemctl","show",unit,"-p","MainPID","--value"],timeout=5,text=True).strip())
    if pid<=0: raise RuntimeError("service unavailable")
    env=dict(x.split("=",1) for x in open("/proc/"+str(pid)+"/environ","rb").read().decode().split("\0") if "=" in x)
    request=urllib.request.Request("http://127.0.0.1:19300/internal/relay-health",headers={"Authorization":"Bearer "+env["BLOFY_STREAM_RELAY_SHARED_TOKEN"]})
    with urllib.request.urlopen(request,timeout=5) as response: data=json.load(response)
    f=data["fanout"]
    def ints(obj,keys):
        return {k:obj.get(k) if type(obj.get(k)) is int else None for k in keys}
    ck=("sessions","samples","boundarySamples","backwardAcross","forwardAcross","backwardWithin","forwardWithin","signalledDiscontinuities","lastBoundaryDeltaMs","maxBackwardAcrossMs","maxForwardAcrossMs")
    channels=[]
    for c in f.get("channels",[])[:64]:
        row=ints(c,("channel","viewers","sourceStarts","reconnects","maxLocalDeliveryDelayMs","lastMediaAgeMs","lastUpstreamReadAgeMs","lastRecoveryTransportGapMs"))
        row["clock"]=ints(c.get("transportClock") or {},ck)
        row["outputClock"]=ints(c.get("outputTransportClock") or {},ck)
        row["inputProgress"]=ints((c.get("transportClock") or {}).get("relativeProgress") or {},("samples","resets","maxDeficitMs","maxSurplusMs"))
        row["outputProgress"]=ints((c.get("outputTransportClock") or {}).get("relativeProgress") or {},("samples","resets","maxDeficitMs","maxSurplusMs"))
        channels.append(row)
    incidents=[]
    for ev in (f.get("recentIncidents") or f.get("events") or [])[:64]:
        if ev.get("kind") not in ("reconnecting","failed","slow_viewer_disconnect","viewer_write_failed","viewer_transport_error"): continue
        item=ints(ev,("channel","at","queuedBytes","incomingBytes","lastUpstreamMediaDurationMs","maxLocalDeliveryDelayMs"))
        item["kind"]=ev["kind"]
        item["end"]=ints(ev.get("upstreamEnd") or {},("status","declaredBytes","receivedBytes","redirectHops"))
        item["clock"]=ints(ev.get("transportClock") or {},ck)
        incidents.append(item)
    instance=open("/proc/sys/kernel/random/boot_id").read().strip()+":"+str(pid)+":"+open("/proc/"+str(pid)+"/stat").read().rsplit(")",1)[1].split()[19]
    print(json.dumps({"ok":data.get("ok") is True,"capturedUnixMs":int(time.time()*1000),"instance":instance,
      "metrics":ints(f,("activeFeeds","viewers","upstreamReconnects","sourceOutages","slowViewerDisconnects","sourceReleaseStalls","maxViewerQueueBytes","maxTotalViewers","pendingSourceHandoffs")),
      "admission":{**ints(data,("activeTickets","activeDirectMediaClients","activeDirectRequests","pendingIngressHolds","unconfirmedIngressReleases")),
        "draining":data.get("draining") if type(data.get("draining")) is bool else None,
        "runtimeLease":{k:v for k,v in (data.get("runtimeLease") or {}).items() if k in ("enabled","configured","permitted","revoked","stopped","renewalInFlight") and type(v) is bool}},
      "failureReasons":ints(f.get("failureReasons") or {},("fanout_upstream_ended","fanout_read_idle_timeout","other_transport")),
      "channels":channels,"incidents":incidents}))
try: main()
except Exception: print('{"ok":false,"error":"remote_health_unavailable"}')
'''
def capture(name,host,key):
    args=["ssh","-T","-o","BatchMode=yes","-o","StrictHostKeyChecking=yes","-o","ConnectTimeout=8"]
    if key: args+=["-i",str(key)]
    args+=["root@"+host,"python3 -"]
    try:
        p=subprocess.run(args,input=REMOTE,text=True,capture_output=True,timeout=18)
        if p.returncode: return {"ok":False,"error":"ssh_unavailable"}
        result=json.loads(p.stdout)
        return result if isinstance(result,dict) else {"ok":False,"error":"invalid_response"}
    except (OSError,subprocess.SubprocessError,ValueError):
        return {"ok":False,"error":"collector_unavailable"}
def snapshot(key):
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        tasks={name:pool.submit(capture,name,host,key) for name,host in HOSTS.items()}
        return {name:job.result() for name,job in tasks.items()}
def delta(a,b,k):
    x,y=a.get(k),b.get(k)
    return y-x if type(x) is int and type(y) is int and 0<=x<=y else None
def compare(before,after):
    result={}
    for name in HOSTS:
        a,b=before[name],after[name]
        if not a.get("ok") or not b.get("ok") or not a.get("instance") or a.get("instance")!=b.get("instance"):
            result[name]={"state":"unavailable_or_process_changed"};continue
        old={c["channel"]:c for c in a["channels"] if c.get("channel") is not None}
        rows=[]
        for c in b["channels"]:
            p=old.get(c.get("channel"))
            if p is None: continue
            rows.append({"channel":c["channel"],"viewersBefore":p["viewers"],"viewersAfter":c["viewers"],
                "sourceStartsDelta":delta(p,c,"sourceStarts"),"reconnectsDelta":delta(p,c,"reconnects"),
                "pcrBackwardAcrossDelta":delta(p["clock"],c["clock"],"backwardAcross"),
                "maxLocalDeliveryDelayMs":c["maxLocalDeliveryDelayMs"],
                "lastBoundaryDeltaMs":c["clock"].get("lastBoundaryDeltaMs"),
                "maxBackwardAcrossMs":c["clock"].get("maxBackwardAcrossMs"),
                "inputRelativeProgress":c.get("inputProgress"),"outputRelativeProgress":c.get("outputProgress")})
        result[name]={"state":"same_process","metricsDelta":{k:delta(a["metrics"],b["metrics"],k) for k in ("upstreamReconnects","sourceOutages","slowViewerDisconnects","sourceReleaseStalls")},
            "matchingChannels":rows}
    return result
def preflight(data):
    """Local evidence only. Never a provider release or authorization proof."""
    out={}
    for name in HOSTS:
        row=data.get(name) or {}
        metrics=row.get("metrics") or {}
        admission=row.get("admission") or {}
        lease=admission.get("runtimeLease") or {}
        local={k:metrics.get(k) for k in ("activeFeeds","viewers","pendingSourceHandoffs")}
        local.update({k:admission.get(k) for k in ("activeTickets","activeDirectMediaClients","activeDirectRequests","pendingIngressHolds","unconfirmedIngressReleases")})
        complete=row.get("ok") is True and all(type(v) is int and v>=0 for v in local.values())
        out[name]={"healthAvailable":row.get("ok") is True,"countersComplete":complete,
          "localIdle":complete and all(v==0 for v in local.values()),"counters":local,
          "draining":admission.get("draining"),"runtimeLease":lease,
          "providerReleaseVerified":False,"allPathsDrained":False,"promotionAuthorized":False}
    return out

def self_test():
    compile(REMOTE,"remote-health","exec")
    a={"ok":True,"instance":"test","metrics":{"upstreamReconnects":2},"channels":[{"channel":1,"viewers":1,"sourceStarts":1,"reconnects":0,"clock":{"backwardAcross":0},"maxLocalDeliveryDelayMs":0}]}
    b={"ok":True,"instance":"test","metrics":{"upstreamReconnects":3},"channels":[{"channel":1,"viewers":2,"sourceStarts":2,"reconnects":1,"clock":{"backwardAcross":1},"maxLocalDeliveryDelayMs":12}]}
    result=compare({"HostBrr":a,"Linode":a},{"HostBrr":b,"Linode":dict(b,instance="restarted")})
    assert result["HostBrr"]["metricsDelta"]["upstreamReconnects"]==1
    assert result["HostBrr"]["matchingChannels"][0]["viewersAfter"]==2
    assert result["HostBrr"]["matchingChannels"][0]["pcrBackwardAcrossDelta"]==1
    assert result["Linode"]["state"]=="unavailable_or_process_changed"
    assert delta({"x":4},{"x":1},"x") is None
    idle={"ok":True,"metrics":{"activeFeeds":0,"viewers":0,"pendingSourceHandoffs":0},"admission":{"activeTickets":0,"activeDirectMediaClients":0,"activeDirectRequests":0,"pendingIngressHolds":0,"unconfirmedIngressReleases":0}}
    busy={**idle,"admission":{**idle["admission"],"activeDirectRequests":1}}
    p=preflight({"HostBrr":idle,"Linode":busy})
    assert p["HostBrr"]["localIdle"] and not p["HostBrr"]["promotionAuthorized"]
    assert not p["Linode"]["localIdle"]
    assert not preflight({"HostBrr":{"ok":True,"metrics":idle["metrics"]}})["HostBrr"]["countersComplete"]
    print("Paired screen collector self-test passed (no SSH or media requests).")

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--self-test",action="store_true")
    parser.add_argument("--preflight",action="store_true",help="Read-only one-shot local admission and drain evidence; does not authorize failover")
    parser.add_argument("--key",type=pathlib.Path,default=pathlib.Path.home()/".ssh"/"blofy_engine_v2")
    parser.add_argument("--output",type=pathlib.Path,default=pathlib.Path.home()/("blofy-paired-"+datetime.datetime.now().strftime("%Y%m%d-%H%M%S")+".json"))
    args=parser.parse_args()
    if args.self_test: self_test();return
    if not args.key.is_file(): parser.error("existing SSH key file not found; specify --key")
    if args.preflight:
        data=snapshot(args.key)
        report={"observedUtc":datetime.datetime.now(datetime.timezone.utc).isoformat(),"localEvidence":preflight(data),"providerReleaseVerified":False,"promotionAuthorized":False}
        with args.output.open("x",encoding="utf-8") as f: json.dump(report,f,indent=2)
        print(json.dumps(report,indent=2));return
    print("Start the dedicated authorized test channel on device A. Keep it running.")
    input("Press Enter to take the first snapshot: ")
    a=snapshot(args.key)
    print("First snapshot:",{k:v.get("ok",False) for k,v in a.items()})
    if not any(v.get("ok") for v in a.values()): sys.exit("No engine reachable; check existing SSH access.")
    print("When A becomes delayed, open the same channel on device B without closing A.")
    print("Use permitted test sessions only. Compare the same visible event on both screens.")
    input("Press Enter while both sessions are playing to take the second snapshot: ")
    b=snapshot(args.key)
    while True:
        raw=input("Seconds B is ahead of A (blank if unknown): ").strip()
        if not raw: offset=None;break
        try:
            offset=float(raw)
            if -3600<=offset<=3600:break
        except ValueError: pass
        print("Enter a number between -3600 and 3600, or blank.")
    report={"observedUtc":datetime.datetime.now(datetime.timezone.utc).isoformat(),"operatorObservedBAheadSeconds":offset,
      "before":a,"after":b,"comparison":compare(a,b),"sameFeedMustBeVerified":True,"physicalPresentationMeasuredAutomatically":False}
    with args.output.open("x",encoding="utf-8") as f: json.dump(report,f,indent=2)
    print("Report saved:",args.output)
if __name__=="__main__":main()

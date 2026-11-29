"""Deterministic, evidence-limited transport diagnostics; no external AI calls."""
COUNTERS=("upstreamReconnects","sourceOutages","slowViewerDisconnects","sourceLimitRejections","capacityRejections","sourceReleaseStalls")
def delta(a,b,key):
    x,y=a.get(key),b.get(key)
    if type(x) is int and type(y) is int and 0<=x<=y:
        return y-x
    return None

def diagnose(before,after):
    if not isinstance(after,dict) or after.get("error"):
        return {"state":"unavailable","findings":["collector_unavailable"],"deltas":{}}
    if not after.get("ok"):
        return {"state":"warning","findings":["health_not_ok"],"deltas":{}}
    if not isinstance(before,dict) or not before.get("instance") or before.get("instance")!=after.get("instance") or before.get("version")!=after.get("version"):
        return {"state":"baseline","findings":["need_same_process_baseline"],"deltas":{}}
    a,b=before.get("metrics",{}),after.get("metrics",{})
    changes={k:delta(a,b,k) for k in COUNTERS}
    eof=delta(before.get("failureReasons",{}),after.get("failureReasons",{}),"fanout_upstream_ended")
    changes["upstreamEOF"]=eof
    findings=[]
    if eof and eof>0:
        findings.append("upstream_response_ended")
        if type(b.get("activeFeeds")) is int and b["activeFeeds"]>1: findings.append("check_source_quota_and_path")
    if changes["slowViewerDisconnects"]: findings.append("downstream_backpressure")
    if changes["sourceLimitRejections"]: findings.append("declared_source_limit_reached")
    if changes["capacityRejections"]: findings.append("local_capacity_rejection")
    if changes["sourceReleaseStalls"]: findings.append("source_release_unconfirmed")
    if changes["sourceOutages"]: findings.append("source_outage_recorded")
    if changes["upstreamReconnects"] and not eof: findings.append("reconnect_other_or_unknown")
    old={x.get("channel"):x for x in before.get("channels",[]) if isinstance(x,dict)}
    clock=None
    for c in after.get("channels",[]):
        prev=old.get(c.get("channel"))
        if prev:
            n=delta(prev.get("clock",{}),c.get("clock",{}),"backwardAcross")
            if n is not None: clock=(clock or 0)+n
    changes["observedPCRBackwardAcross"]=clock
    if clock: findings.append("pcr_boundary_backwards_not_video_proof")
    if not findings:
        findings.append("no_new_listed_faults" if all(v is not None for v in changes.values()) else "incomplete_metrics")
    return {"state":"warning" if any(k not in ("no_new_listed_faults","incomplete_metrics") for k in findings) else "observed","findings":findings,"deltas":changes}

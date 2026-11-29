"""Conservative browser QoE sampling; no content or credentials."""
import math

class ProgressTracker:
    def __init__(self):
        self.previous={}
        self.totals={}
        self.last_at=None

    def sample(self,rows,now):
        dt=None if self.last_at is None else now-self.last_at
        self.last_at=now
        current={}
        out=[]
        for row in rows[:8]:
            key=row.get("sampleId")
            if not isinstance(key,str) or len(key)>100:continue
            old=self.previous.get(key)
            counts=self.totals.get(key,{"samples":0,"noFrameProgressMs":0,"backwardPositionEvents":0,"waitingMs":0}).copy()
            counts["samples"]+=1
            def active(v):
                return v and not any(v.get(k) is not False for k in ("paused","ended","seeking"))
            if old and dt is not None and 0<dt<=2.5 and active(old) and active(row):
                ms=round(dt*1000)
                a,b=old.get("totalFrames"),row.get("totalFrames")
                if type(a) is int and type(b) is int and a==b and row.get("width",0)>0:
                    counts["noFrameProgressMs"]+=ms
                a,b=old.get("currentTime"),row.get("currentTime")
                if type(a) in (int,float) and type(b) in (int,float) and math.isfinite(a) and math.isfinite(b) and b<a-0.5:
                    counts["backwardPositionEvents"]+=1
                if old.get("readyState",4)<3 and row.get("readyState",4)<3:
                    counts["waitingMs"]+=ms
            current[key]=row
            self.totals[key]=counts
            out.append({k:v for k,v in row.items() if k!="sampleId"}|{"qoe":counts})
        self.previous=current
        self.totals={k:self.totals[k] for k in current}
        return out

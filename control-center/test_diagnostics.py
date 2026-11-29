import unittest
from diagnostics import diagnose, COUNTERS

def sample(instance="a",feeds=4,eof=0,reconnect=0,pcr=0):
    return {"ok":True,"instance":instance,"version":"test","metrics":{**dict.fromkeys(COUNTERS,0),"activeFeeds":feeds,"upstreamReconnects":reconnect},"failureReasons":{"fanout_upstream_ended":eof},"channels":[{"channel":1,"clock":{"backwardAcross":pcr}}]}

class DiagnosisTests(unittest.TestCase):
    def test_eof_and_clock(self):
        d=diagnose(sample(),sample(eof=12,reconnect=12,pcr=3))
        self.assertEqual(d["state"],"warning")
        self.assertEqual(d["deltas"]["upstreamEOF"],12)
        self.assertEqual(d["deltas"]["observedPCRBackwardAcross"],3)
        self.assertIn("check_source_quota_and_path",d["findings"])
        self.assertIn("pcr_boundary_backwards_not_video_proof",d["findings"])
    def test_stable_sample(self):
        self.assertEqual(diagnose(sample(),sample())["findings"],["no_new_listed_faults"])
    def test_restart_resets_baseline(self):
        self.assertEqual(diagnose(sample(),sample(instance="b"))["state"],"baseline")
    def test_missing_and_reset_counters(self):
        a=sample(eof=9,reconnect=9)
        b=sample()
        b["channels"]=[]
        b["metrics"]["activeFeeds"]=None
        d=diagnose(a,b)
        self.assertIsNone(d["deltas"]["upstreamEOF"])
        self.assertIsNone(d["deltas"]["observedPCRBackwardAcross"])
        self.assertIn("incomplete_metrics",d["findings"])
    def test_no_health_claim_on_connection_failure(self):
        self.assertEqual(diagnose(sample(),{"error":"offline"})["state"],"unavailable")

if __name__=="__main__": unittest.main()

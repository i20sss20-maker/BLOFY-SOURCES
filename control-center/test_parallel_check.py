"""Offline 30-slot orchestration checks; no production traffic."""
import unittest
from unittest.mock import patch, AsyncMock
import time
from parallel_check import run_parallel

class ParallelTests(unittest.IsolatedAsyncioTestCase):
    def accounts(self):
        return [{"id":f"test-{i:02d}","mode":"code"} for i in range(1,31)]
    async def test_all_30_overlap_and_cleanup(self):
        started=[]
        async def prepare(browser,account,key,slot):
            slot["logged"]=True;slot["attempted"]=True
            return True
        async def start(slot):
            started.append(slot)
            slot["start"]=time.monotonic()
            return "123"
        async def sample(slot,deadline):
            self.assertEqual(len(started),30)
            slot["first"]=time.monotonic()-1
            slot["end"]=time.monotonic()
            slot["row"]["result"]="picture_observed"
        async def cleanup(slot):slot["row"]["logoutConfirmed"]=True
        report={}
        with patch("parallel_check.prepare",prepare),patch("parallel_check.start_live",start),patch("parallel_check.sample",sample),patch("parallel_check.cleanup",cleanup):
            await run_parallel(None,self.accounts(),"a"*64,0,report,lambda:None,login_spacing=0)
        self.assertEqual(report["prepared"],30)
        self.assertEqual(report["pictureObserved"],30)
        self.assertGreater(report["allPictureObservationOverlapMs"],0)
        self.assertTrue(report["completed"])
    async def test_rate_limit_stops_before_playback(self):
        prepare=AsyncMock(return_value=False)
        start=AsyncMock()
        cleanup=AsyncMock()
        report={}
        with patch("parallel_check.prepare",prepare),patch("parallel_check.start_live",start),patch("parallel_check.cleanup",cleanup):
            await run_parallel(None,self.accounts(),"a"*64,0,report,lambda:None,login_spacing=0)
        self.assertEqual(prepare.await_count,1)
        self.assertEqual(start.await_count,0)
        self.assertEqual(cleanup.await_count,30)
        self.assertIn("stopReason",report)

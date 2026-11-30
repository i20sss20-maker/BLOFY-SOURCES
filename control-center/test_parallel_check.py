"""Offline 30-slot orchestration checks; no production traffic."""
import unittest
from unittest.mock import patch, AsyncMock
import time
from parallel_check import run_parallel, mix_m3u, account_identity, mode_summary, common_channel
from urllib.parse import urlsplit, parse_qs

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
        with patch("parallel_check.prepare",prepare),patch("parallel_check.read_channels",AsyncMock(return_value={"123":"Fixture channel"})),patch("parallel_check.find_channel",AsyncMock()),patch("parallel_check.start_live",start),patch("parallel_check.sample",sample),patch("parallel_check.cleanup",cleanup):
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

class MixedModesTests(unittest.TestCase):
    def test_30_distinct_accounts_include_all_modes(self):
        accounts=[{"id":f"test-{i:02d}","mode":"code","code":str(10000000+i)} for i in range(15)]
        accounts += [{"id":f"test-{i+15:02d}","mode":"xtream","host":"https://y.blofyplayer.com","username":f"fixture{i}","password":"p&+?="} for i in range(15)]
        result=mix_m3u(accounts)
        self.assertEqual(len(result),30)
        self.assertEqual(len(set(map(account_identity,result))),30)
        self.assertEqual(sum(x["mode"]=="code" for x in result),15)
        self.assertEqual(sum(x["mode"]=="xtream" for x in result),8)
        self.assertEqual(sum(x["mode"]=="m3u" for x in result),7)
        self.assertEqual(accounts[-1]["mode"],"xtream")
        self.assertEqual(account_identity(result[-1]),account_identity(accounts[-1]))
        u=urlsplit(result[-1]["url"])
        self.assertEqual(u.netloc,"y.blofyplayer.com:443")
        self.assertEqual(parse_qs(u.query)["password"],["p&+?="])
        self.assertNotIn("p&+?=",result[-1]["url"])
    def test_summary_has_counts_not_credentials(self):
        self.assertEqual(mode_summary([{"mode":"m3u","result":"picture_observed","logoutConfirmed":True}]),{"m3u":{"total":1,"results":{"picture_observed":1},"logoutConfirmed":1}})

    def test_channel_intersection(self):
        self.assertEqual(common_channel([{"1":"One","2":"Two"},{"3":"Three","2":"Two"}]),("2","Two"))
        self.assertIsNone(common_channel([{"1":"One"},{"1":"Other"}]))
        self.assertIsNone(common_channel([{"1":"One"},{"2":"Two"}]))

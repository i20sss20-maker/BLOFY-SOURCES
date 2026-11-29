import json
import tempfile
import unittest
from pathlib import Path
from batch_check import load_accounts,device_key,same_origin,media_request

class BatchConfigTests(unittest.TestCase):
    def setUp(self):
        self.tmp=tempfile.TemporaryDirectory()
        self.path=Path(self.tmp.name)/"accounts.json"
    def tearDown(self):self.tmp.cleanup()
    def load(self,rows):
        self.path.write_text(json.dumps(rows),encoding="utf-8")
        return load_accounts(self.path)
    def test_modes_and_disabled(self):
        rows=self.load([{"enabled":False,"code":"placeholder"},
            {"mode":"code","code":"1234-5678"},
            {"mode":"xtream","host":"https://y.blofyplayer.com/","username":"fixture","password":"fixture-pass"},
            {"mode":"m3u","url":"https://y.blofyplayer.com/get.php?username=fixture&password=fixture-pass"}])
        self.assertEqual([r["id"] for r in rows],["test-02","test-03","test-04"])
        self.assertEqual(rows[0]["code"],"12345678")
        self.assertEqual(rows[1]["host"],"https://y.blofyplayer.com")
    def test_reject_unapproved_hosts_and_invalid_count(self):
        with self.assertRaises(ValueError):self.load([{"mode":"xtream","host":"https://example.invalid","username":"fixture","password":"fixture-pass"}])
        with self.assertRaises(ValueError):self.load([{"mode":"m3u","url":"https://y.blofyplayer.com.evil.invalid/get.php?x=y"}])
        with self.assertRaises(ValueError):self.load([{"enabled":False}]*31)
    def test_stable_device(self):
        path=Path(self.tmp.name)/"device-key.txt"
        self.assertEqual(device_key(path),device_key(path))
        self.assertEqual(len(device_key(path)),64)
    def test_origin_and_media_classifier(self):
        self.assertTrue(same_origin("https://tv.blofyplayer.com/"))
        self.assertFalse(same_origin("https://tv.blofyplayer.com.evil.invalid/"))
        self.assertTrue(media_request("https://tv.blofyplayer.com/api/hls/foo/index.m3u8"))
        self.assertFalse(media_request("https://tv.blofyplayer.com/api/redeem"))

if __name__=="__main__":unittest.main()

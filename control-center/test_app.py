import http.client
import json
import threading
import unittest
from unittest.mock import patch, Mock
import app

class LocalDashboardTests(unittest.TestCase):
    def setUp(self):
        self.token = "a"*48
        self.server = app.http.server.ThreadingHTTPServer(("127.0.0.1",0), app.http.server.BaseHTTPRequestHandler)
        self.port = self.server.server_port
        self.browser=Mock()
        self.browser.start.return_value={"status":"opening"}
        self.browser.status.return_value={"status":"running","videos":[]}
        self.browser.stop.return_value={"status":"stopping"}
        self.server.RequestHandlerClass = app.make_handler("unused",self.token,self.port,self.browser)
        self.thread = threading.Thread(target=self.server.serve_forever,daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def get(self,path,headers=None,method="GET",body=None):
        c=http.client.HTTPConnection("127.0.0.1",self.port,timeout=4)
        try:
            c.request(method,path,body=body,headers=headers or {})
            r=c.getresponse()
            return r.status,dict(r.getheaders()),r.read()
        finally:
            c.close()

    def test_remote_collector_compiles(self):
        compile(app.REMOTE,"remote-collector","exec")

    def test_dashboard_headers(self):
        status,headers,body=self.get("/")
        self.assertEqual(status,200)
        self.assertIn("frame-ancestors 'none'",headers["Content-Security-Policy"])
        self.assertIn("media-src blob: https:",headers["Content-Security-Policy"])
        self.assertEqual(headers["Referrer-Policy"],"no-referrer")
        self.assertNotIn(b"__NONCE__",body)
        self.assertIn(b"STREAM LAB",body)

    @patch("app.collect")
    def test_snapshot_rejects_bad_host_and_token(self,collector):
        self.assertEqual(self.get("/api/snapshot")[0],403)
        self.assertEqual(self.get("/api/snapshot",{"X-Blofy-Local":self.token,"Host":"evil.example"})[0],403)
        collector.assert_not_called()

    @patch("app.collect",return_value={"metrics":{"activeFeeds":1},"ok":True})
    def test_snapshot_calls_only_two_fixed_hosts(self,collector):
        status,_,body=self.get("/api/snapshot",{"X-Blofy-Local":self.token})
        self.assertEqual(status,200)
        self.assertEqual(set(json.loads(body)),set(app.HOSTS))
        self.assertEqual(collector.call_count,2)
        self.assertEqual({x.args[0] for x in collector.call_args_list},set(app.HOSTS.values()))

    @patch("app.run_synthetic",return_value={"status":"pass"})
    def test_synthetic_requires_token_and_no_body(self,runner):
        self.assertEqual(self.get("/api/synthetic-test",method="POST")[0],403)
        headers={"X-Blofy-Local":self.token}
        self.assertEqual(self.get("/api/synthetic-test",headers,"POST",b"{}")[0],400)
        runner.assert_not_called()
        status,_,body=self.get("/api/synthetic-test",headers,"POST")
        self.assertEqual(status,200)
        self.assertEqual(json.loads(body),{"status":"pass"})
        runner.assert_called_once_with()

    def test_browser_controls_are_authenticated_and_bodyless(self):
        headers={"X-Blofy-Local":self.token}
        self.assertEqual(self.get("/api/browser-start",method="POST")[0],403)
        self.assertEqual(self.get("/api/browser-status")[0],403)
        self.assertEqual(self.get("/api/browser-start",headers,"POST",b"{}")[0],400)
        self.browser.start.assert_not_called()
        self.browser.status.assert_not_called()
        self.assertEqual(json.loads(self.get("/api/browser-start",headers,"POST")[2]),{"status":"opening"})
        self.assertEqual(json.loads(self.get("/api/browser-status",headers)[2]),{"status":"running","videos":[]})
        self.assertEqual(json.loads(self.get("/api/browser-stop",headers,"POST")[2]),{"status":"stopping"})
        self.browser.start.assert_called_once_with()
        self.browser.status.assert_called_once_with()
        self.browser.stop.assert_called_once_with()

if __name__=="__main__": unittest.main()

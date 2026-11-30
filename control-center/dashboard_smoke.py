"""Offline end-to-end dashboard smoke with mock collectors only."""
import threading
from unittest.mock import patch, Mock
from playwright.sync_api import sync_playwright
import app

def fake_collect(host,key):
    return {"ok":True,"version":"qa-fixture","instance":"fixture-"+host,
        "metrics":{"activeFeeds":1,"viewers":3,"upstreamReconnects":4,"sourceOutages":0,"slowViewerDisconnects":0,"sourceLimitRejections":0,"capacityRejections":0,"sourceReleaseStalls":0},
        "failureReasons":{"fanout_upstream_ended":4},"channels":[{"channel":1,"viewers":3,"reconnects":4,"clock":{"backwardAcross":0}}],
        "release":{"bundleFingerprint":"a"*64,"fileCount":10},"database":{"status":"observed","inRecovery":host==app.HOSTS["Linode"]}}

server=app.http.server.ThreadingHTTPServer(("127.0.0.1",0),app.http.server.BaseHTTPRequestHandler)
port=server.server_port
lab=Mock()
lab.status.return_value={"status":"idle"}
server.RequestHandlerClass=app.make_handler("fixture","a"*48,port,lab)
thread=threading.Thread(target=server.serve_forever,daemon=True)
thread.start()
try:
    with patch("app.collect",side_effect=fake_collect),sync_playwright() as p:
        browser=p.chromium.launch()
        try:
            page=browser.new_page()
            origin="http://127.0.0.1:"+str(port)
            page.route("**/*",lambda route:route.continue_() if route.request.url.startswith(origin+"/") else route.abort())
            errors=[]
            page.on("pageerror",lambda error:errors.append(str(error)))
            page.clock.install()
            page.goto(origin+"/")
            page.locator("#scan").click()
            page.get_by_text("بصمة ملفات المحركين متطابقة",exact=True).wait_for()
            page.locator("#scenario").select_option("xtream")
            page.locator("#scenario-run").click()
            page.get_by_text("القياس جارٍ لمدة 60 ثانية.",exact=True).wait_for()
            page.clock.fast_forward(61000)
            page.locator("#scenario-results table").wait_for()
            assert page.locator("#scenario-results tr").count()==3
            assert "Xtream" in page.locator("#scenario-results").inner_text()
            assert page.locator("#scenario-export").is_enabled()
            assert not errors,errors
            print("OFFLINE_DASHBOARD_COMPARISON_OK")
        finally:
            browser.close()
finally:
    server.shutdown();server.server_close();thread.join()

"""Offline Chromium fixture: no production requests or credentials."""
from playwright.sync_api import sync_playwright
from browser_lab import VIDEO_SAMPLE, WEB_URL
from browser_qoe import ProgressTracker

HTML="""<!doctype html><canvas width="320" height="180"></canvas><video muted autoplay playsinline></video>
<script>
const c=document.querySelector('canvas'), ctx=c.getContext('2d'), v=document.querySelector('video');
let n=0;
setInterval(()=>{ctx.fillStyle=n++%2?'red':'blue';ctx.fillRect(0,0,320,180);},40);
v.srcObject=c.captureStream(25);v.play();
</script>"""

with sync_playwright() as p:
    browser=p.chromium.launch()
    try:
        context=browser.new_context()
        context.route("**/*",lambda route: route.fulfill(status=200,content_type="text/html",body=HTML) if route.request.url==WEB_URL else route.abort())
        page=context.new_page()
        page.goto(WEB_URL)
        page.wait_for_function("document.querySelector('video').videoWidth === 320 && document.querySelector('video').currentTime > 0.1")
        first=page.evaluate(VIDEO_SAMPLE)
        page.wait_for_function("document.querySelector('video').currentTime > 0.5")
        last=page.evaluate(VIDEO_SAMPLE)
        assert len(first)==len(last)==1
        assert first[0]["sampleId"]==last[0]["sampleId"]
        assert last[0]["currentTime"]>first[0]["currentTime"]
        assert last[0]["width"]==320 and last[0]["height"]==180
        tracker=ProgressTracker()
        tracker.sample(first,1)
        row=tracker.sample(last,2)[0]
        assert row["qoe"]["backwardPositionEvents"]==0
        assert "sampleId" not in row
        page.reload()
        fresh=page.evaluate(VIDEO_SAMPLE)
        assert fresh[0]["sampleId"]!=last[0]["sampleId"]
        context.close()
        print("OFFLINE_BROWSER_TELEMETRY_OK")
    finally:
        browser.close()

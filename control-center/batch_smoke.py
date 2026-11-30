"""End-to-end batch runner against intercepted fake official UI. No real media or accounts."""
from playwright.sync_api import sync_playwright
from batch_check import run_account, ORIGIN

HTML="""<!doctype html><div id="app"></div><script>
const app=document.getElementById('app');let mode='code',timer;
function login(){
 app.innerHTML='<form id="stream-login-form"><button type="button" id="login-mode-xtream">Xtream</button><button type="button" id="login-mode-m3u">M3U</button><div id="fields"><input id="activation-code"></div><button id="redeem">Sign in</button></form>';
 for(const k of ['xtream','m3u'])document.getElementById('login-mode-'+k).onclick=()=>{
  mode=k;document.getElementById('fields').innerHTML=k==='xtream'?'<input id="provider-host"><input id="provider-username"><input id="provider-password" type="password">':'<input id="provider-url">';
 };
 document.getElementById('stream-login-form').onsubmit=async e=>{
  e.preventDefault();
  const response=await fetch(mode==='code'?'/api/redeem':'/api/direct-login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({mode})});
  if(response.ok)home();
 };
}
function home(){
 clearInterval(timer);
 app.innerHTML='<button data-go="live">Live</button><button data-go="settings">Settings</button>';
 app.querySelector('[data-go="live"]').onclick=live;
 app.querySelector('[data-go="settings"]').onclick=settings;
}
function live(){
 app.innerHTML='<button data-go="home">Home</button><button data-channel="123" class="selected">Channel</button><canvas width="320" height="180"></canvas><video muted autoplay playsinline></video>';
 app.querySelector('[data-go="home"]').onclick=home;
 const c=app.querySelector('canvas'),ctx=c.getContext('2d'),v=app.querySelector('video');
 let n=0;timer=setInterval(()=>{ctx.fillStyle=n++%2?'red':'blue';ctx.fillRect(0,0,320,180)},40);
 v.srcObject=c.captureStream(25);v.play();
}
function settings(){
 app.innerHTML='<button id="logout">Logout</button>';
 document.getElementById('logout').onclick=async()=>{await fetch('/api/logout',{method:'POST'});login()};
}
login();
</script>"""

class Fixture:
    def __init__(self,browser,reject=False,missing_body=False):
        self.browser=browser
        self.reject=reject
        self.missing_body=missing_body
        self.calls=[]
    def new_context(self,**kwargs):
        ctx=self.browser.new_context(**kwargs)
        def route_handler(route):
            url=route.request.url
            if url==ORIGIN+"/":
                return route.fulfill(status=200,content_type="text/html",body=HTML)
            if url==ORIGIN+"/api/session":
                self.calls.append("session")
                return route.fulfill(status=200,content_type="application/json",body='{"ok":true,"active":true}')
            if url in (ORIGIN+"/api/redeem",ORIGIN+"/api/direct-login",ORIGIN+"/api/logout"):
                self.calls.append(url.rsplit("/",1)[-1])
                code=401 if self.reject and not url.endswith("/logout") else 200
                body='{"ok":true}' if code==200 else '{"ok":false}'
                if self.missing_body and not url.endswith('/logout'):body=''
                return route.fulfill(status=code,content_type="application/json",body=body)
            return route.abort()
        ctx.route("**/*",route_handler)
        return ctx

with sync_playwright() as p:
    browser=p.chromium.launch()
    try:
        accounts=[{"id":"test-01","mode":"code","code":"12345678","channel_id":"123"},
                  {"id":"test-02","mode":"xtream","host":"https://y.blofyplayer.com","username":"fixture","password":"fixture-pass"},
                  {"id":"test-03","mode":"m3u","url":"https://y.blofyplayer.com/get.php?username=fixture&password=fixture-pass"}]
        for account in accounts:
            fixture=Fixture(browser)
            row,proceed=run_account(fixture,account,"a"*64,3)
            assert row["loginHttp"]==200 and row["logoutConfirmed"] and proceed,row
            assert row["result"] in ("picture_observed","playback_warning"),row
            assert row["firstPictureFromLiveNavigationMs"] is not None,row
            assert fixture.calls==["redeem" if account["mode"]=="code" else "direct-login","logout"],fixture.calls
            assert "fixture-pass" not in str(row) and "12345678" not in str(row),row
        fixture=Fixture(browser,missing_body=True)
        row,proceed=run_account(fixture,accounts[0],"a"*64,3)
        assert row["loginEvidence"]=="verified_active_session" and row["logoutConfirmed"] and proceed,row
        assert fixture.calls==["redeem","session","logout"],fixture.calls
        fixture=Fixture(browser,reject=True)
        row,proceed=run_account(fixture,accounts[0],"a"*64,3)
        assert row["result"]=="login_rejected" and row["loginHttp"]==401 and proceed,row
        assert fixture.calls==["redeem"]
        print("OFFLINE_BATCH_ACCOUNT_RUNNER_OK")
    finally:browser.close()

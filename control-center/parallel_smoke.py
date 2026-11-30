"""Real Chromium, intercepted fake official pages: four simultaneous viewers."""
import ast
import asyncio
from pathlib import Path
from playwright.async_api import async_playwright
from parallel_check import run_parallel, ORIGIN

tree=ast.parse(Path(__file__).with_name("batch_smoke.py").read_text(encoding="utf-8"))
HTML=next(ast.literal_eval(n.value) for n in tree.body if isinstance(n,ast.Assign) and any(isinstance(t,ast.Name) and t.id=="HTML" for t in n.targets))

# Mirror normal search navigation; catalog reads do not play media.
HTML=HTML.replace('<button data-go="live">Live</button>','<button data-go="live">Live</button><button data-go="search">Search</button>').replace(
 "app.querySelector('[data-go=\"live\"]').onclick=live;",
 """app.querySelector('[data-go="live"]').onclick=live;
 app.querySelector('[data-go="search"]').onclick=()=>{
   app.innerHTML='<button data-search-kind="live">Live search</button><input id="search-input"><button id="search-submit">Search</button><div id="results"></div>';
   document.getElementById('search-submit').onclick=()=>{
     document.getElementById('results').innerHTML='<button data-details="live:123">Fixture channel</button>';
     document.querySelector('[data-details="live:123"]').onclick=live;
   };
 };""")

class Fixture:
    def __init__(self,browser):
        self.browser=browser
        self.calls=[]
    async def new_context(self,**kwargs):
        ctx=await self.browser.new_context(**kwargs)
        async def handler(route):
            url=route.request.url
            if url==ORIGIN+"/":
                return await route.fulfill(status=200,content_type="text/html",body=HTML)
            if url==ORIGIN+"/api/page?kind=live&offset=0&limit=36":
                return await route.fulfill(status=200,content_type="application/json",body='{"items":[{"stream_id":123,"name":"Fixture channel"}]}')
            if url in (ORIGIN+"/api/redeem",ORIGIN+"/api/direct-login",ORIGIN+"/api/logout"):
                self.calls.append(url.rsplit("/",1)[-1])
                return await route.fulfill(status=200,content_type="application/json",body='{"ok":true}')
            return await route.abort()
        await ctx.route("**/*",handler)
        return ctx

async def main():
    async with async_playwright() as p:
        b=await p.chromium.launch(args=["--disable-background-timer-throttling","--disable-renderer-backgrounding"])
        try:
            fixture=Fixture(b)
            accounts=[{"id":"test-01","mode":"code","code":"12345678"},
              {"id":"test-02","mode":"xtream","host":"https://y.blofyplayer.com","username":"fixture","password":"fixture-pass"},
              {"id":"test-03","mode":"code","code":"12345679"},
              {"id":"test-04","mode":"m3u","url":"https://y.blofyplayer.com:443/get.php?username=fixture2&password=fixture-pass"}]
            report={"completed":False}
            await run_parallel(fixture,accounts,"a"*64,5,report,lambda:None,login_spacing=0)
            assert report["completed"] and report["pictureObserved"]==4,report
            assert report["allPictureObservationOverlapMs"]>0,report
            assert fixture.calls.count("logout")==4 and fixture.calls.count("redeem")==2 and fixture.calls.count("direct-login")==2,fixture.calls
            assert all(x["logoutConfirmed"] for x in report["accounts"]),report
            assert "fixture-pass" not in str(report) and "12345678" not in str(report)
            print("OFFLINE_PARALLEL_FOUR_BROWSER_CONTEXTS_OK")
        finally:await b.close()
if __name__=="__main__":asyncio.run(main())

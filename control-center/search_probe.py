"""Single test-account, read-only search diagnostic; never opens a media player."""
import argparse
import asyncio
import json
from pathlib import Path
from collections import Counter
from parallel_check import prepare, cleanup, make_slot, read_channels
from batch_check import load_accounts, device_key, DEFAULT_HOME, same_origin, ORIGIN

async def inspect(browser, account, key):
    slot=make_slot(account)
    out={"stage":"login","loginConfirmed":False,"catalogCount":0}
    try:
        if not await prepare(browser,account,key,slot):return out
        out["loginConfirmed"]=True
        out["stage"]="catalog"
        channels=await read_channels(slot)
        out["catalogCount"]=len(channels)
        if not channels:return out
        channel,name=next(iter(channels.items()))
        out["nameHasLettersOrDigits"]=any(c.isalnum() for c in name)
        page=slot["page"]
        out["stage"]="search_navigation"
        await page.locator('[data-go="search"]:visible').first.click()
        out["stage"]="search_filter"
        await page.locator('[data-search-kind="live"]').click()
        out["stage"]="search_submit"
        await page.locator("#search-input").fill(name)
        await page.locator("#search-submit").click()
        out["stage"]="search_result"
        try:
            await page.locator('[data-details="live:'+channel+'"]:visible').first.wait_for(timeout=35000)
            out["targetVisible"]=True
        except Exception:
            out["targetVisible"]=False
        if same_origin(page.url):
            out["resultCount"]=await page.locator('[data-details^="live:"]').count()
            out["targetExists"]=await page.locator('[data-details="live:'+channel+'"]').count()>0
        out["stage"]="finished"
    except Exception as e:
        out["errorType"]=type(e).__name__
    finally:
        await cleanup(slot)
        out["logoutConfirmed"]=slot["row"]["logoutConfirmed"]
        print(json.dumps(out,ensure_ascii=True),flush=True)
    return out

async def run(accounts,key):
    from playwright.async_api import async_playwright
    async with async_playwright() as pw:
        browser=await pw.chromium.launch()
        try:await inspect(browser,accounts[0],key)
        finally:await browser.close()

def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("--accounts",required=True,type=Path)
    p.add_argument("--confirm-test-account",action="store_true")
    p.add_argument("--device-key-file",type=Path,default=DEFAULT_HOME/"device-key.txt")
    a=p.parse_args()
    if not a.confirm_test_account:p.error("Use a dedicated authorized test account.")
    try:
        accounts=load_accounts(a.accounts)
        key=device_key(a.device_key_file)
        if not accounts:raise ValueError()
        asyncio.run(run(accounts,key))
    except (ValueError,OSError,ImportError):
        p.error("Missing or invalid local inputs; details withheld.")
if __name__=="__main__":main()

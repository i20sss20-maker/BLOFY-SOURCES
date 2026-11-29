"""Run the checked-in, mock-origin fanout tests, not real provider traffic."""
import os
from pathlib import Path
import re
import shutil
import subprocess

ROOT=Path(__file__).resolve().parent.parent
TEST=ROOT/"isolated-stream"/"test"/"licensed-fanout-capacity-admission.test.mjs"

def run_synthetic():
    node=shutil.which("node")
    if not node or not TEST.is_file():
        return {"status":"unavailable","reason":"Node.js 22 and the full QA checkout are required."}
    # Only OS execution essentials; never inherit live BLOFY tokens, proxy
    # settings, NODE_OPTIONS or provider credentials.
    env={k:os.environ[k] for k in ("PATH","SystemRoot","WINDIR","TEMP","TMP","TMPDIR") if k in os.environ}
    try:
        version=subprocess.run([node,"--version"],capture_output=True,text=True,env=env,timeout=5)
        if version.returncode or not re.match(r"^v22\.",version.stdout.strip()):
            return {"status":"unavailable","reason":"Use Node.js 22."}
        result=subprocess.run([node,"--test","--test-concurrency=1","--test-name-pattern=150 simulated concurrent viewers",str(TEST)],cwd=ROOT,env=env,capture_output=True,text=True,timeout=135)
    except subprocess.TimeoutExpired:
        return {"status":"timeout","reason":"Synthetic run exceeded its execution limit."}
    except OSError:
        return {"status":"unavailable","reason":"Unable to launch the local test runner."}
    # Return only fixed test names and TAP summary counts, never raw logs.
    text=result.stdout
    cases={}
    for n in (1,16):
        pattern=r"(?m)^(ok|not ok) \d+ - 150 simulated concurrent viewers across "+str(n)+r" channels receive media and retain capacity\s*$"
        match=re.search(pattern,text)
        cases[str(n)]=match.group(1)=="ok" if match else False
    counts={}
    for k in ("tests","pass","fail","skipped"):
        m=re.search(r"(?m)^# "+k+r" (\d+)\s*$",text)
        counts[k]=int(m.group(1)) if m else None
    success=result.returncode==0 and all(cases.values()) and counts["pass"]==2 and counts["fail"]==0
    return {"status":"pass" if success else "fail","cases":cases,"counts":counts,"scope":"mock-origin local loopback; no decoded video or provider capacity proof"}

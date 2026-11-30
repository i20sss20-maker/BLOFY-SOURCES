"""Import local test codes and official Xtream/M3U rows without hand-editing JSON."""
import argparse
import json
import os
from pathlib import Path
import re
import tempfile
from batch_check import load_accounts, DEFAULT_HOME, MAX_ACCOUNTS

def parse_rows(text):
    rows=[]
    for i,line in enumerate(text.splitlines(),1):
        line=line.strip()
        if not line or line.startswith("#"):continue
        if re.fullmatch(r"[0-9]{8,12}|[A-Fa-f0-9]{24}",line):
            rows.append({"enabled":True,"mode":"code","code":line.upper()})
        elif line.startswith("https://"):
            if "|" in line:
                parts=line.split("|")
                if len(parts)!=3:raise ValueError("Invalid Xtream row "+str(i))
                host,user,password=parts
                rows.append({"enabled":True,"mode":"xtream","host":host,"username":user,"password":password})
            else:
                rows.append({"enabled":True,"mode":"m3u","url":line})
        else:
            raise ValueError("Invalid row "+str(i))
    if not rows or len(rows)>MAX_ACCOUNTS:raise ValueError("Expected 1 to 30 account rows")
    return rows

def main():
    p=argparse.ArgumentParser()
    p.add_argument("--input",type=Path,default=DEFAULT_HOME/"import.txt")
    p.add_argument("--output",type=Path,default=DEFAULT_HOME/"accounts.json")
    p.add_argument("--replace",action="store_true")
    a=p.parse_args()
    try:
        if a.input.stat().st_size>131072:raise ValueError("Input too large")
        rows=parse_rows(a.input.read_text(encoding="utf-8-sig"))
        if a.output.exists() and not a.replace:
            if load_accounts(a.output):raise ValueError("Enabled accounts already exist; use --replace only if intended")
        a.output.parent.mkdir(parents=True,exist_ok=True)
        fd,name=tempfile.mkstemp(dir=a.output.parent,suffix=".json")
        try:
            with os.fdopen(fd,"w",encoding="utf-8") as f:json.dump(rows,f,ensure_ascii=False,indent=2)
            load_accounts(Path(name))
            os.replace(name,a.output)
        finally:
            if os.path.exists(name):os.unlink(name)
        print("IMPORTED:",len(rows))
        print("ACCOUNTS_FILE:",a.output)
    except (OSError,ValueError):
        print("IMPORT_FAILED: check row format, official host and existing enabled accounts. No credentials printed.")
        return 2
    return 0

if __name__=="__main__":raise SystemExit(main())

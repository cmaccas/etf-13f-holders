#!/usr/bin/env python3
"""Schedule 13G / 13D collector for the ETF universe (incremental).

Since Dec 18 2024, Schedules 13D/13G are filed as structured XML. For every ETF trust in our
universe (tickers -> SEC CIKs via company_tickers_mf.json / company_tickers.json) we scan
EDGAR's quarterly master indexes for SCHEDULE 13D/13G filings, fetch each new filing's XML once,
and keep the parsed result in data/raw/13g.json (stored on the "data" release with the rest).

usage: g13.py fetch        (needs SEC_USER_AGENT)
"""
from __future__ import annotations

import datetime as dt
import json
import os
import re
import sys
import time
import xml.etree.ElementTree as ET
from pathlib import Path

import requests

sys.path.insert(0, str(Path(__file__).parent))
import figi  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
STORE = RAW / "13g.json"
FIRST_Q = (2024, 4)  # XML mandate began Dec 18 2024
S = requests.Session()
S.headers.update({"User-Agent": os.environ.get("SEC_USER_AGENT") or "etf-13f g13 admin@example.com",
                  "Accept-Encoding": "gzip, deflate"})
_last = [0.0]


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def get(url):
    for attempt in range(5):
        wait = 0.12 - (time.time() - _last[0])  # SEC fair access: < 10 requests / second
        if wait > 0:
            time.sleep(wait)
        _last[0] = time.time()
        try:
            r = S.get(url, timeout=60)
        except Exception:  # noqa: BLE001
            time.sleep(3 * (attempt + 1))
            continue
        if r.status_code in (429, 503):
            time.sleep(10 * (attempt + 1))
            continue
        return r
    return None


def _num(s):
    try:
        return float(re.sub(r"[^0-9.\-]", "", s or "") or "nan")
    except ValueError:
        return None


def parse(xml: str) -> dict:
    """Namespace-agnostic parse of a Schedule 13D/13G XML primary document."""
    x = re.sub(r'\sxmlns(:\w+)?="[^"]*"', "", xml)
    x = re.sub(r"<(/?)\w+:", r"<\1", x)
    root = ET.fromstring(x.encode("utf-8"))
    t = lambda path: (root.findtext(path) or "").strip()  # noqa: E731
    cusips = sorted({re.sub(r"[^0-9A-Z]", "", (e.text or "").upper()) for e in root.iter() if "cusip" in e.tag.lower() and e.text})
    persons = []
    for blk in root.iter():
        if blk.tag.lower().startswith("coverpageheaderreportingpersondetails") or blk.tag == "reportingPersonDetails":
            nm = (blk.findtext(".//reportingPersonName") or "").strip()
            if not nm:
                continue
            persons.append({"name": nm,
                            "shares": _num(blk.findtext(".//reportingPersonBeneficiallyOwnedAggregateNumberOfShares") or blk.findtext(".//aggregateAmountOwned")),
                            "pct": _num(blk.findtext(".//classPercent")),
                            "type": (blk.findtext(".//typeOfReportingPerson") or "").strip()})
    if not persons:  # fall back to any reportingPersonName
        persons = [{"name": (e.text or "").strip(), "shares": None, "pct": None, "type": ""} for e in root.iter("reportingPersonName")]
    return {"form": t(".//submissionType"), "filer_cik": t(".//filerCredentials/cik").lstrip("0"),
            "cusips": cusips, "issuer": t(".//issuerName"), "cls": t(".//securitiesClassTitle"),
            "event": t(".//eventDateRequiresFilingThisStatement"), "amendment": t(".//amendmentNo"), "persons": persons}


def etf_ciks(cache: dict) -> set[int]:
    tickers = {m["ticker"] for m in cache.values() if m.get("ticker") and
               ((m.get("status") == "ok" and m.get("securityType") == "ETP") or m.get("status") == "textetf")}
    ciks = set()
    mf = get("https://www.sec.gov/files/company_tickers_mf.json").json()
    for row in mf["data"]:
        r = dict(zip(mf["fields"], row))
        if r.get("symbol") in tickers:
            ciks.add(int(r["cik"]))
    for r in get("https://www.sec.gov/files/company_tickers.json").json().values():
        if r.get("ticker") in tickers:
            ciks.add(int(r["cik_str"]))
    return ciks


def quarters(today: dt.date):
    y, q = FIRST_Q
    while (y, q) <= (today.year, (today.month - 1) // 3 + 1):
        yield y, q
        y, q = (y + 1, 1) if q == 4 else (y, q + 1)


def cmd_fetch(budget_min: float = 60) -> bool:
    store = json.loads(STORE.read_text()) if STORE.exists() else {"done_quarters": [], "filings": {}}
    cache = figi.load_cache(RAW / "figi_cache.csv")
    ciks = etf_ciks(cache)
    log(f"13G: {len(ciks):,} ETF trust CIKs; {len(store['filings']):,} filings already stored")
    t0, new, today = time.time(), 0, dt.date.today()
    cur = (today.year, (today.month - 1) // 3 + 1)
    for y, q in quarters(today):
        key = f"{y}Q{q}"
        if key in store["done_quarters"]:
            continue
        r = get(f"https://www.sec.gov/Archives/edgar/full-index/{y}/QTR{q}/master.idx")
        if r is None or r.status_code != 200:
            continue
        todo = []
        for line in r.text.splitlines():
            p = line.split("|")
            if len(p) == 5 and p[2].startswith("SCHEDULE 13") and p[0].isdigit() and int(p[0]) in ciks:
                acc = p[4].rsplit("/", 1)[-1].replace(".txt", "")
                if acc not in store["filings"]:
                    todo.append((acc, p[0], p[1], p[2], p[3]))
        log(f"  {key}: {len(todo):,} new filings on ETF trusts")
        stopped = False
        for acc, cik, trust, form, date in todo:
            if time.time() - t0 > budget_min * 60:
                stopped = True
                break
            base = f"https://www.sec.gov/Archives/edgar/data/{cik}/{acc.replace('-', '')}"
            rr = get(base + "/primary_doc.xml")
            if rr is None or rr.status_code != 200:
                idx = get(base + "/index.json")
                name = None
                if idx is not None and idx.status_code == 200:
                    name = next((it["name"] for it in idx.json().get("directory", {}).get("item", [])
                                 if it["name"].endswith(".xml") and "primary" in it["name"].lower()), None)
                rr = get(f"{base}/{name}") if name else None
            rec = {"trust_cik": cik, "trust": trust, "form_idx": form, "filed": date}
            if rr is not None and rr.status_code == 200:
                try:
                    rec.update(parse(rr.text))
                except Exception as e:  # noqa: BLE001
                    rec["error"] = str(e)[:120]
            else:
                rec["error"] = "no xml"
            store["filings"][acc] = rec
            new += 1
            if new % 200 == 0:
                STORE.write_text(json.dumps(store))
                log(f"    ... {new:,} parsed")
        # a past quarter is final once fully scanned; the current quarter is rescanned every run
        if not stopped and (y, q) < cur:
            store["done_quarters"].append(key)
        if stopped:
            log("  time budget reached; the rest will be fetched next run")
            break
    STORE.write_text(json.dumps(store))
    log(f"13G: {new:,} new filings parsed; {len(store['filings']):,} stored")
    return new > 0


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "fetch":
        changed = cmd_fetch(float(os.environ.get("G13_BUDGET_MIN", "60")))
        if changed:
            p = RAW / ".changed"
            have = set(p.read_text().split()) if p.exists() else set()
            p.write_text("\n".join(sorted(have | {"13g.json"})) + "\n")
    else:
        print(__doc__)

#!/usr/bin/env python3
"""Measure 13D/13G coverage of the ETF universe, and 13F "other included managers".

1. Map our ETF tickers to the SEC CIKs of their trusts (company_tickers_mf.json for 1940-Act
   funds, company_tickers.json for grantor trusts such as GLD / IBIT).
2. Scan EDGAR master indexes since the XML mandate (Dec 18 2024) for SCHEDULE 13D/13G filings
   attached to those CIKs.
3. Fetch each filing's XML, read the CUSIP + reporting persons + percent of class, and map the
   CUSIP back to a specific ETF.
4. From one 13F data set: how often ETF positions name an "other included manager".

Prints a markdown report (for the job summary) and writes data/raw/13dg_measure.json.
"""
from __future__ import annotations

import csv
import io
import json
import os
import re
import sys
import time
import zipfile
from collections import Counter, defaultdict
from pathlib import Path

import requests

sys.path.insert(0, str(Path(__file__).parent))
import figi  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
UA = os.environ.get("SEC_USER_AGENT") or "etf-13f measure admin@example.com"
S = requests.Session()
S.headers.update({"User-Agent": UA, "Accept-Encoding": "gzip, deflate"})
_last = [0.0]


def get(url, **kw):
    for attempt in range(5):
        wait = 0.12 - (time.time() - _last[0])  # SEC fair access: <10 requests/second
        if wait > 0:
            time.sleep(wait)
        _last[0] = time.time()
        try:
            r = S.get(url, timeout=60, **kw)
        except Exception:  # noqa: BLE001
            time.sleep(3 * (attempt + 1))
            continue
        if r.status_code in (429, 503):
            time.sleep(10 * (attempt + 1))
            continue
        return r
    return None


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def main():
    cache = figi.load_cache(RAW / "figi_cache.csv")
    etf8 = {}  # CUSIP8 -> ticker (or CUSIP when no ticker)
    tickers = set()
    for c, m in cache.items():
        if (m.get("status") == "ok" and m.get("securityType") == "ETP") or m.get("status") == "textetf":
            t = m.get("ticker") or c
            etf8[c[:8]] = t
            if m.get("ticker"):
                tickers.add(m["ticker"])
    log(f"{len(etf8):,} ETF CUSIPs, {len(tickers):,} tickers in cache")

    # 1. ticker -> trust CIK
    ciks = set()
    mf = get("https://www.sec.gov/files/company_tickers_mf.json").json()
    f = mf["fields"]
    for row in mf["data"]:
        r = dict(zip(f, row))
        if r.get("symbol") in tickers:
            ciks.add(int(r["cik"]))
    ct = get("https://www.sec.gov/files/company_tickers.json").json()
    for r in ct.values():
        if r.get("ticker") in tickers:
            ciks.add(int(r["cik_str"]))
    log(f"{len(ciks):,} trust / issuer CIKs for our ETF tickers")

    # 2. master indexes since Dec 2024 (pipe-delimited: CIK|Company|Form|Date|File)
    filings = {}
    quarters = [(2024, 4)] + [(y, q) for y in (2025, 2026) for q in (1, 2, 3, 4)]
    for y, q in quarters:
        r = get(f"https://www.sec.gov/Archives/edgar/full-index/{y}/QTR{q}/master.idx")
        if r is None or r.status_code != 200:
            log(f"  {y}Q{q}: no index ({r.status_code if r else 'error'})")
            continue
        n = 0
        for line in r.text.splitlines():
            parts = line.split("|")
            if len(parts) != 5 or not parts[2].startswith("SCHEDULE 13"):
                continue
            n += 1
            if parts[0].isdigit() and int(parts[0]) in ciks:
                acc = parts[4].rsplit("/", 1)[-1].replace(".txt", "")
                filings[acc] = {"cik": parts[0], "trust": parts[1], "form": parts[2], "date": parts[3]}
        log(f"  {y}Q{q}: {n:,} SCHEDULE 13D/G filings in index; {len(filings):,} on ETF trusts so far")

    # 3. parse each filing's XML
    tag_counter: Counter = Counter()
    results = []
    for i, (acc, meta) in enumerate(sorted(filings.items(), key=lambda kv: kv[1]["date"])):
        base = f"https://www.sec.gov/Archives/edgar/data/{meta['cik']}/{acc.replace('-', '')}"
        r = get(base + "/primary_doc.xml")
        if r is None or r.status_code != 200:
            idx = get(base + "/index.json")
            xml_name = None
            if idx is not None and idx.status_code == 200:
                for it in idx.json().get("directory", {}).get("item", []):
                    if it["name"].endswith(".xml") and "primary" in it["name"].lower():
                        xml_name = it["name"]
            r = get(f"{base}/{xml_name}") if xml_name else None
        if r is None or r.status_code != 200:
            continue
        x = r.text
        if i < 3:
            tag_counter.update(re.findall(r"<([A-Za-z:]+)[ >]", x))
        cusips = {re.sub(r"[^0-9A-Z]", "", v.upper()) for v in re.findall(r"<[A-Za-z:]*[Cc]usip[A-Za-z]*>([^<]+)<", x)}
        names = [v.strip() for v in re.findall(r"<[A-Za-z:]*(?:reportingPersonName|ReportingPersonName|nameOfReportingPerson)[A-Za-z]*>([^<]+)<", x)]
        pcts = [v.strip() for v in re.findall(r"<[A-Za-z:]*(?:[Pp]ercent)[A-Za-z]*>([^<]+)<", x)]
        etfs = sorted({etf8[c[:8]] for c in cusips if c[:8] in etf8})
        results.append({"acc": acc, **meta, "cusips": sorted(cusips), "etfs": etfs, "persons": names[:6], "pcts": pcts[:6]})
        if i % 200 == 0:
            log(f"  parsed {i:,}/{len(filings):,}")

    # 4. 13F other included managers (latest data set)
    om = {}
    ds = os.environ.get("DATASET", "01mar2026-31may2026")
    r = get(f"https://www.sec.gov/files/structureddata/data/form-13f-data-sets/{ds}_form13f.zip")
    if r is not None and r.status_code == 200:
        zf = zipfile.ZipFile(io.BytesIO(r.content))
        names_ = {Path(n).name.upper(): n for n in zf.namelist()}
        info = zf.open(names_["INFOTABLE.TSV"])
        tot = with_om = 0
        rdr = csv.DictReader(io.TextIOWrapper(info, "utf-8", errors="replace"), delimiter="\t", quoting=csv.QUOTE_NONE)
        filers_with = set()
        for row in rdr:
            c = re.sub(r"[^0-9A-Z]", "", (row.get("CUSIP") or "").upper())[:8]
            if c in etf8:
                tot += 1
                if (row.get("OTHERMANAGER") or "").strip():
                    with_om += 1
                    filers_with.add(row["ACCESSION_NUMBER"])
        om_names = Counter()
        for key in ("OTHERMANAGER2.TSV", "OTHERMANAGER.TSV"):
            if key in names_:
                rdr = csv.DictReader(io.TextIOWrapper(zf.open(names_[key]), "utf-8", errors="replace"), delimiter="\t", quoting=csv.QUOTE_NONE)
                for row in rdr:
                    if row.get("ACCESSION_NUMBER") in filers_with:
                        om_names[(row.get("NAME") or "").strip().upper()] += 1
                break
        om = {"dataset": ds, "etf_rows": tot, "rows_with_other_manager": with_om, "filings_using_it": len(filers_with),
              "distinct_other_manager_names": len(om_names), "examples": om_names.most_common(15)}

    # report
    with_etf = [r for r in results if r["etfs"]]
    etf_set = Counter(t for r in with_etf for t in r["etfs"])
    forms = Counter(r["form"] for r in with_etf)
    persons = Counter(p for r in with_etf for p in r["persons"][:1])
    out = [
        f"## 13D/13G on ETFs (XML filings since Dec 18 2024)",
        f"- Trust/issuer CIKs searched: **{len(ciks):,}**",
        f"- SCHEDULE 13D/13G filings attached to those CIKs: **{len(filings):,}**; parsed: {len(results):,}",
        f"- Filings whose CUSIP matched one of our ETFs: **{len(with_etf):,}**",
        f"- **Distinct ETFs with at least one 13D/13G: {len(etf_set):,}** (of {len(set(etf8.values())):,} in the universe)",
        f"- By form: " + ", ".join(f"{k} {v:,}" for k, v in forms.most_common()),
        "", "**Most frequent first reporting person:**", "",
    ] + [f"- {p} — {n:,}" for p, n in persons.most_common(25)] + [
        "", "**ETFs with the most 13D/13G filings:**", "",
    ] + [f"- {t} — {n:,}" for t, n in etf_set.most_common(20)] + [
        "", "**Sample filings:**", "",
    ] + [f"- {r['date']} {r['form']} {r['etfs']} {r['persons'][:2]} {r['pcts'][:2]}" for r in with_etf[-12:]] + [
        "", "**XML tags seen (first docs):** " + ", ".join(f"{t}" for t, _ in tag_counter.most_common(60)),
        "", "## 13F other included managers (ETF rows)", "", "```", json.dumps(om, indent=1), "```"]
    print("\n".join(out))
    (RAW / "13dg_measure.json").write_text(json.dumps({"filings": results, "other_managers": om}, indent=1))


if __name__ == "__main__":
    main()

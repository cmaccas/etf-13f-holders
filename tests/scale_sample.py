#!/usr/bin/env python3
"""Synthetic, universe-scale test data (NOT real): SEC-format zips plus a pre-filled
OpenFIGI cache, so `fetch --local` + `build` can be exercised offline at realistic size.

usage: scale_sample.py OUT_DIR CACHE_CSV [n_etfs] [n_filers]
"""
import csv
import io
import random
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import figi  # noqa: E402

out, cache_path = Path(sys.argv[1]), Path(sys.argv[2])
N_ETF = int(sys.argv[3]) if len(sys.argv) > 3 else 3000
N_FIL = int(sys.argv[4]) if len(sys.argv) > 4 else 5000
rng = random.Random(3)
ALNUM = "0123456789ABCDEFGHJKLMNPQRSTUVWXYZ"


def cusip(i, kind):
    base = f"{kind}{i:05d}"[:6] + rng.choice(ALNUM) + rng.choice(ALNUM)
    s = 0
    for k, ch in enumerate(base):
        v = int(ch) if ch.isdigit() else ord(ch) - 55
        if k % 2:
            v *= 2
        s += v // 10 + v % 10
    return base + str((10 - s % 10) % 10)


ISS = ["ISHARES", "VANGUARD", "SPDR", "INVESCO", "SCHWAB", "FIRST TRUST", "PROSHARES", "DIREXION", "GLOBAL X", "WISDOMTREE"]
KIND = ["S&P 500 ETF", "TREASURY BOND ETF", "GOLD TRUST", "SMALL CAP VALUE ETF", "MSCI EAFE ETF", "DAILY SEMI BULL 3X ETF",
        "MUNI BOND ETF", "BITCOIN ETF", "DIVIDEND EQUITY ETF", "ULTRA SHORT-TERM BOND ETF"]
etfs = []
for i in range(N_ETF):
    nm = f"{rng.choice(ISS)} {rng.choice(KIND)} {i}"
    etfs.append({"cusip": cusip(i, "9E"), "ticker": f"E{i:04d}", "name": nm})
# a few ETNs (must be excluded) and a few ETFs OpenFIGI "doesn't know" (detected from 13F text)
etns = [{"cusip": cusip(i, "8N"), "ticker": f"N{i:03d}", "name": f"IPATH COMMODITY ETN {i}"} for i in range(20)]
unk = [{"cusip": cusip(i, "7U"), "desc": f"DIMENSIONAL ETF TRUST | US TEST VLU {i}"} for i in range(40)]
stocks = [{"cusip": cusip(i, "1S"), "desc": f"STOCK CO {i} | COM"} for i in range(800)]

cache = {}
for e in etfs:
    cache[e["cusip"]] = {"cusip": e["cusip"], "status": "ok", "ticker": e["ticker"], "name": e["name"], "securityType": "ETP",
                         "securityType2": "Mutual Fund", "marketSector": "Equity", "exchCode": "US"}
for e in etns:
    cache[e["cusip"]] = {"cusip": e["cusip"], "status": "ok", "ticker": e["ticker"], "name": e["name"], "securityType": "ETP",
                         "securityType2": "Mutual Fund", "marketSector": "Equity", "exchCode": "US"}
for e in unk + stocks[:400]:
    cache[e["cusip"]] = {"cusip": e["cusip"], "status": "none", "name": "No identifier found."}
for e in stocks[400:]:
    cache[e["cusip"]] = {"cusip": e["cusip"], "status": "ok", "ticker": "S" + e["cusip"][:4], "name": e["desc"],
                         "securityType": "Common Stock", "exchCode": "US"}
figi.save_cache(cache_path, cache)

# popularity: a few ETFs are held by thousands, most by a handful (power law)
weights = [1 / (k + 1) ** 0.9 for k in range(N_ETF)]
filers = [str(2000000 + i) for i in range(N_FIL)]
port = {}
for f in filers:
    n = min(N_ETF, int(rng.paretovariate(1.1) * 8))
    port[f] = {etfs[k]["cusip"]: rng.lognormvariate(8, 2) for k in set(rng.choices(range(N_ETF), weights, k=n))}
PRICE = {e["cusip"]: rng.uniform(10, 500) for e in etfs + etns}
DS = [("01jun2025-31aug2025", "30-JUN-2025", "AUG"), ("01sep2025-30nov2025", "30-SEP-2025", "NOV"),
      ("01dec2025-28feb2026", "31-DEC-2025", "FEB"), ("01mar2026-31may2026", "31-MAR-2026", "MAY")]
COLS = ["ACCESSION_NUMBER", "INFOTABLE_SK", "NAMEOFISSUER", "TITLEOFCLASS", "CUSIP", "FIGI", "VALUE", "SSHPRNAMT",
        "SSHPRNAMTTYPE", "PUTCALL", "INVESTMENTDISCRETION", "OTHERMANAGER", "VOTING_AUTH_SOLE", "VOTING_AUTH_SHARED", "VOTING_AUTH_NONE"]
out.mkdir(parents=True, exist_ok=True)
acc_n = 0
name_of = {e["cusip"]: e["name"] for e in etfs + etns}
for k, (ds, period, mon) in enumerate(DS):
    year = ds[-4:]
    sub, cov = io.StringIO(), io.StringIO()
    sub.write("ACCESSION_NUMBER\tFILING_DATE\tSUBMISSIONTYPE\tCIK\tPERIODOFREPORT\n")
    cov.write("ACCESSION_NUMBER\tISAMENDMENT\tAMENDMENTTYPE\tFILINGMANAGER_NAME\n")
    om2 = io.StringIO()
    om2.write("ACCESSION_NUMBER\tSEQUENCENUMBER\tCIK\tNAME\n")
    info = io.StringIO()
    info.write("\t".join(COLS) + "\n")
    for f in filers:
        acc_n += 1
        acc = f"000{f}-{year[2:]}-{acc_n:06d}"
        sub.write(f"{acc}\t1{k}-{mon}-{year}\t13F-HR\t{f.zfill(10)}\t{period}\n")
        cov.write(f"{acc}\tN\t\tTEST MANAGER {f}\n")
        if int(f) % 7 == 0:
            om2.write(f"{acc}\t1\t\tTEST MANAGER {f} PRIVATE WEALTH LLC\n{acc}\t2\t\tTEST MANAGER {f} TRUST CO\n")
        p = port[f]
        for c in list(p):
            if rng.random() < 0.03:
                del p[c]
                continue
            p[c] *= rng.uniform(0.85, 1.2)
            sh = int(p[c])
            om_seq = (str(1 + (int(c[2:5], 36) % 2)) if int(f) % 7 == 0 else "")
            info.write(f"{acc}\t1\t{name_of[c][:30]}\tETF\t{c}\t\t{int(sh * PRICE[c])}\t{sh}\tSH\t\tSOLE\t{om_seq}\t{sh}\t0\t0\n")
        if rng.random() < 0.02:
            p[rng.choice(etfs)["cusip"]] = rng.lognormvariate(7, 2)
        for e in rng.sample(etns, 1) + rng.sample(unk, 2) + rng.sample(stocks, 15):
            c = e["cusip"]
            nm, _, tc = (e.get("desc") or f"{e['name']} | ETN").partition(" | ")
            info.write(f"{acc}\t1\t{nm}\t{tc}\t{c}\t\t{1000 * 40}\t1000\tSH\t\tSOLE\t\t1000\t0\t0\n")
    with zipfile.ZipFile(out / f"{ds}_form13f.zip", "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("SUBMISSION.tsv", sub.getvalue())
        z.writestr("COVERPAGE.tsv", cov.getvalue())
        z.writestr("INFOTABLE.tsv", info.getvalue())
        z.writestr("OTHERMANAGER2.tsv", om2.getvalue())
    print(ds, "written")

import json as _json
g = {"done_quarters": [], "filings": {}}
for i, e in enumerate(etfs[:40]):
    holders = [("2001001", "TEST MANAGER 2001001", 7.5 + i % 5), ("9990001", "SOME FAMILY OFFICE LLC", 5.2)]
    if i % 3 == 0:
        holders.append(("9990002", e["name"].split()[0] + " CAPITAL MANAGEMENT LLC", 41.0))  # issuer seed
    for k, (cik, nm, pct) in enumerate(holders):
        g["filings"][f"0000000000-26-{i:03d}{k}"] = {"trust_cik": "1", "trust": "T", "form_idx": "SCHEDULE 13G", "filed": "2026-02-1" + str(k),
            "form": "SCHEDULE 13G", "filer_cik": cik, "cusips": [e["cusip"]], "persons": [{"name": nm, "shares": 100000 * (k + 1), "pct": pct, "type": "IA"}]}
(cache_path.parent / "13g.json").write_text(_json.dumps(g))
print("13g.json written")

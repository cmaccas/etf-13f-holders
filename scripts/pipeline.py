#!/usr/bin/env python3
"""
ETF 13F holders pipeline.

  fetch  - download SEC Form 13F data sets and keep only rows for the CUSIPs in
           etfs.csv (plus a light list of every 13F-HR filing, so we can tell a
           holder that exited from one that simply hasn't filed yet).
  build  - merge everything in data/raw/, resolve amendments, and write the JSON
           the website reads into site/data/.

SEC data sets: https://www.sec.gov/dera/data/form-13f
Since March 2024 SEC publishes one zip per 3-month *filing* window
(Dec-Feb, Mar-May, Jun-Aug, Sep-Nov); earlier zips are calendar quarters.
"""
from __future__ import annotations

import argparse
import calendar
import csv
import datetime as dt
import gzip
import io
import json
import os
import re
import sys
import tempfile
import time
import zipfile
from collections import Counter, defaultdict
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "data" / "raw"
SITE_DATA = ROOT / "site" / "data"
ETFS_CSV = ROOT / "etfs.csv"
MANIFEST = RAW / "manifest.json"
BASE_URL = "https://www.sec.gov/files/structureddata/data/form-13f-data-sets/"
MON = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]

HOLDING_COLS = ["ACCESSION_NUMBER", "CUSIP", "NAMEOFISSUER", "TITLEOFCLASS",
                "VALUE", "SSHPRNAMT", "SSHPRNAMTTYPE", "PUTCALL"]
SUB_COLS = ["ACCESSION_NUMBER", "CIK", "FILING_DATE", "SUBMISSIONTYPE", "PERIODOFREPORT",
            "FILINGMANAGER_NAME", "ISAMENDMENT", "AMENDMENTTYPE"]


# --------------------------------------------------------------------------- helpers
def log(*a):
    print(*a, file=sys.stderr, flush=True)


def load_etfs() -> list[dict]:
    with open(ETFS_CSV, newline="") as f:
        rows = [r for r in csv.DictReader(f) if r.get("ticker")]
    for r in rows:
        r["ticker"] = r["ticker"].strip().upper()
        r["cusip"] = r["cusip"].strip().upper()
    return rows


def parse_sec_date(s) -> str | None:
    """'30-SEP-2025' or '2025-09-30' -> '2025-09-30'."""
    if s is None or (isinstance(s, float) and pd.isna(s)):
        return None
    s = str(s).strip()
    for fmt in ("%d-%b-%Y", "%Y-%m-%d", "%m/%d/%Y", "%Y%m%d"):  # %b is case-insensitive
        try:
            return dt.datetime.strptime(s, fmt).date().isoformat()
        except ValueError:
            continue
    return None


def quarter_label(iso: str) -> str:
    d = dt.date.fromisoformat(iso)
    return f"{d.year}Q{(d.month - 1) // 3 + 1}"


def dataset_names(start: dt.date, today: dt.date) -> list[tuple[str, dt.date]]:
    """All SEC data set file stems (without _form13f.zip) whose window ends on/after
    `start`, and which whose window has closed (unpublished ones just 404 and are retried next run)."""
    out: list[tuple[str, dt.date]] = []
    # legacy calendar-quarter files, 2013q3 .. 2023q4
    for y in range(2013, 2024):
        for q in range(1, 5):
            if (y, q) < (2013, 3):
                continue
            end_m = q * 3
            end = dt.date(y, end_m, calendar.monthrange(y, end_m)[1])
            out.append((f"{y}q{q}", end))
    # 2024: first window is Jan-Feb
    out.append(("01jan2024-29feb2024", dt.date(2024, 2, 29)))
    y = 2024
    while True:
        windows = [((y, 3), (y, 5)), ((y, 6), (y, 8)), ((y, 9), (y, 11)), ((y, 12), (y + 1, 2))]
        for (sy, sm), (ey, em) in windows:
            end = dt.date(ey, em, calendar.monthrange(ey, em)[1])
            name = f"01{MON[sm-1]}{sy}-{end.day:02d}{MON[em-1]}{ey}"
            out.append((name, end))
        y += 1
        if y > today.year + 1:
            break
    return [(n, e) for n, e in out if e >= start and e < today]


def load_manifest() -> dict:
    if MANIFEST.exists():
        return json.loads(MANIFEST.read_text())
    return {}


def save_manifest(m: dict) -> None:
    MANIFEST.write_text(json.dumps(m, indent=2, sort_keys=True) + "\n")


def user_agent() -> str:
    ua = os.environ.get("SEC_USER_AGENT", "").strip()
    if not ua:
        repo = os.environ.get("GITHUB_REPOSITORY", "etf-13f")
        ua = f"{repo} etf-13f-bot admin@example.com"
        log("WARNING: set SEC_USER_AGENT to 'Your Name your@email.com' (SEC fair-access policy).")
    return ua


def download(name: str, dest: Path) -> bool:
    import requests

    url = f"{BASE_URL}{name}_form13f.zip"
    headers = {"User-Agent": user_agent(), "Accept-Encoding": "gzip, deflate"}
    for attempt in range(4):
        try:
            with requests.get(url, headers=headers, stream=True, timeout=120) as r:
                if r.status_code == 404:
                    log(f"  {name}: not published yet (404)")
                    return False
                r.raise_for_status()
                with open(dest, "wb") as f:
                    for chunk in r.iter_content(1 << 20):
                        f.write(chunk)
            log(f"  {name}: downloaded {dest.stat().st_size/1e6:.0f} MB")
            return True
        except Exception as e:  # noqa: BLE001
            wait = 10 * (attempt + 1)
            log(f"  {name}: download error {e!r}; retry in {wait}s")
            time.sleep(wait)
    raise RuntimeError(f"failed to download {url}")


def find_member(zf: zipfile.ZipFile, stem: str) -> str:
    for n in zf.namelist():
        base = Path(n).name.upper()
        if base in (f"{stem}.TSV", f"{stem}.TXT", f"{stem}.CSV"):
            return n
    raise KeyError(f"{stem} not found in zip: {zf.namelist()}")


def read_table(zf: zipfile.ZipFile, stem: str, usecols=None, chunksize=None):
    member = find_member(zf, stem)
    fh = zf.open(member)
    header = fh.readline().decode("utf-8", "replace").rstrip("\r\n").split("\t")
    fh.close()
    cols = [c for c in (usecols or header) if c in header]
    return pd.read_csv(zf.open(member), sep="\t", dtype=str, usecols=cols,
                       chunksize=chunksize, quoting=csv.QUOTE_NONE,
                       on_bad_lines="skip", encoding="utf-8", encoding_errors="replace",
                       keep_default_na=False, na_values=[""])


# --------------------------------------------------------------------------- fetch
def extract(zip_path: Path, name: str, cusips: set[str]) -> dict:
    """Filter one SEC zip down to our CUSIPs. Writes two gz CSVs into data/raw/."""
    cusip8 = {c[:8] for c in cusips}
    with zipfile.ZipFile(zip_path) as zf:
        sub = read_table(zf, "SUBMISSION")
        cov = read_table(zf, "COVERPAGE")
        sub = sub[sub["SUBMISSIONTYPE"].fillna("").str.upper().str.startswith("13F-HR")]
        keep_cov = [c for c in ["ACCESSION_NUMBER", "FILINGMANAGER_NAME", "ISAMENDMENT", "AMENDMENTTYPE"] if c in cov.columns]
        subs = sub.merge(cov[keep_cov], on="ACCESSION_NUMBER", how="left")
        for c in SUB_COLS:
            if c not in subs.columns:
                subs[c] = None
        subs = subs[SUB_COLS]
        accs = set(subs["ACCESSION_NUMBER"])

        parts = []
        n_rows = 0
        for chunk in read_table(zf, "INFOTABLE", usecols=HOLDING_COLS, chunksize=500_000):
            n_rows += len(chunk)
            cu = chunk["CUSIP"].fillna("").str.upper().str.replace(r"[^0-9A-Z*@#]", "", regex=True)
            mask = cu.isin(cusips) | ((cu.str.len() == 8) & cu.isin(cusip8)) | cu.str[:9].isin(cusips)
            if mask.any():
                c = chunk[mask].copy()
                c["CUSIP"] = cu[mask].str[:8]  # normalise to 8-char issue id
                parts.append(c)
        hold = pd.concat(parts) if parts else pd.DataFrame(columns=HOLDING_COLS)
        hold = hold[hold["ACCESSION_NUMBER"].isin(accs)]
    # map 8-char back to the configured 9-char CUSIP
    back = {c[:8]: c for c in cusips}
    hold["CUSIP"] = hold["CUSIP"].map(back)
    hold = hold[HOLDING_COLS]
    subs.to_csv(RAW / f"{name}.subs.csv.gz", index=False, compression="gzip")
    hold.to_csv(RAW / f"{name}.holdings.csv.gz", index=False, compression="gzip")
    log(f"  {name}: {len(subs):,} 13F-HR filings, {n_rows:,} info-table rows scanned, {len(hold):,} kept")
    return {"filings": int(len(subs)), "rows_scanned": int(n_rows), "rows_kept": int(len(hold))}


def cmd_fetch(args) -> None:
    RAW.mkdir(parents=True, exist_ok=True)
    etfs = load_etfs()
    cusips = {e["cusip"] for e in etfs}
    manifest = load_manifest()
    cusip_sig = ",".join(sorted(cusips))

    if args.local:
        for p in args.local:
            p = Path(p)
            name = p.name.replace("_form13f.zip", "")
            log(f"Processing local file {p}")
            stats = extract(p, name, cusips)
            manifest[name] = {**stats, "processed": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                              "cusips": cusip_sig, "source": "local"}
        save_manifest(manifest)
        return

    start = dt.date.fromisoformat(args.start)
    today = dt.date.today()
    names = dataset_names(start, today)
    log(f"Data sets in range: {', '.join(n for n, _ in names)}")
    done = 0
    for name, _end in names:
        m = manifest.get(name)
        stale = m and m.get("cusips") != cusip_sig  # etfs.csv changed -> reprocess
        if m and not stale and not args.force:
            continue
        if args.max and done >= args.max:
            log(f"Reached --max {args.max}; stopping (rerun to continue).")
            break
        with tempfile.TemporaryDirectory() as td:
            zp = Path(td) / f"{name}.zip"
            if not download(name, zp):
                continue
            stats = extract(zp, name, cusips)
        manifest[name] = {**stats, "processed": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                          "cusips": cusip_sig, "source": BASE_URL + name + "_form13f.zip"}
        save_manifest(manifest)
        done += 1
        time.sleep(1)
    log(f"Fetched {done} new data set(s).")


# --------------------------------------------------------------------------- build
def to_num(s: pd.Series) -> pd.Series:
    return pd.to_numeric(s.astype(str).str.replace(",", "", regex=False).str.strip(), errors="coerce").fillna(0)


def cmd_build(args) -> None:
    etfs = load_etfs()
    by_cusip = {e["cusip"]: e for e in etfs}
    manifest = load_manifest()

    subs_parts, hold_parts = [], []
    for name in sorted(manifest):
        sp, hp = RAW / f"{name}.subs.csv.gz", RAW / f"{name}.holdings.csv.gz"
        if sp.exists():
            subs_parts.append(pd.read_csv(sp, dtype=str))
        if hp.exists():
            hold_parts.append(pd.read_csv(hp, dtype=str))
    if not subs_parts:
        log("No raw data yet. Run `fetch` first.")
        SITE_DATA.mkdir(parents=True, exist_ok=True)
        (SITE_DATA / "index.json").write_text(json.dumps({"generated": None, "etfs": [
            {"ticker": e["ticker"], "name": e["name"], "cusip": e["cusip"]} for e in etfs], "periods": []}))
        return

    subs = pd.concat(subs_parts, ignore_index=True).drop_duplicates("ACCESSION_NUMBER")
    hold = pd.concat(hold_parts, ignore_index=True) if hold_parts else pd.DataFrame(columns=HOLDING_COLS)
    hold = hold.drop_duplicates()

    subs["period"] = subs["PERIODOFREPORT"].map(parse_sec_date)
    subs["filed"] = subs["FILING_DATE"].map(parse_sec_date)
    subs = subs.dropna(subset=["period", "filed"])
    subs["CIK"] = subs["CIK"].astype(str).str.lstrip("0")
    subs["amend"] = subs["AMENDMENTTYPE"].fillna("").str.upper()
    subs["type"] = subs["SUBMISSIONTYPE"].fillna("").str.upper()

    # ---- amendment resolution, per (CIK, period)
    # base   = latest 13F-HR or 13F-HR/A RESTATEMENT
    # extras = 13F-HR/A NEW HOLDINGS filed after base
    subs = subs.sort_values(["filed", "ACCESSION_NUMBER"]).reset_index(drop=True)
    is_base = (subs["type"] == "13F-HR") | ((subs["type"] == "13F-HR/A") & subs["amend"].str.startswith("RESTATE"))
    is_new = (subs["type"] == "13F-HR/A") & subs["amend"].str.startswith("NEW")
    base = subs[is_base].groupby(["CIK", "period"]).tail(1)
    base_filed = base.set_index(["CIK", "period"])["filed"].to_dict()
    extra = subs[is_new]
    extra = extra[[f >= base_filed.get((c, p), "0000") for c, p, f in zip(extra["CIK"], extra["period"], extra["filed"])]]
    use = pd.concat([base, extra])
    acc_info = use.set_index("ACCESSION_NUMBER")[["CIK", "period", "filed"]]

    # universe of filers per period (for "exited" vs "no filing yet")
    filers_by_period: dict[str, set] = defaultdict(set)
    for c, p in zip(base["CIK"], base["period"]):
        filers_by_period[p].add(c)
    # latest name per CIK
    names = subs.sort_values("filed").groupby("CIK")["FILINGMANAGER_NAME"].last().fillna("").to_dict()

    # keep only periods that look complete (>=60% of the busiest period's filer count)
    max_f = max(len(v) for v in filers_by_period.values())
    periods = sorted(p for p, v in filers_by_period.items() if len(v) >= 0.6 * max_f)
    if args.max_periods:
        periods = periods[-args.max_periods:]
    pidx = {p: i for i, p in enumerate(periods)}
    log(f"Periods: {', '.join(quarter_label(p) for p in periods)}")

    # ---- holdings
    h = hold.merge(acc_info, left_on="ACCESSION_NUMBER", right_index=True, how="inner")
    h = h[h["period"].isin(pidx)]
    validation_names = defaultdict(Counter)
    for cu, nm, tc in zip(h["CUSIP"], h["NAMEOFISSUER"].fillna(""), h["TITLEOFCLASS"].fillna("")):
        validation_names[cu][f"{nm.strip().upper()} | {tc.strip().upper()}"] += 1
    h = h[h["PUTCALL"].fillna("").str.strip() == ""]           # drop options
    h = h[h["SSHPRNAMTTYPE"].fillna("SH").str.upper() != "PRN"]  # shares only
    h["shares"] = to_num(h["SSHPRNAMT"])
    # VALUE was reported in $thousands until EDGAR 22.4.1 (Jan 3 2023), dollars after
    h["value"] = to_num(h["VALUE"]) * h["filed"].map(lambda f: 1 if f >= "2023-01-03" else 1000)
    agg = h.groupby(["CUSIP", "CIK", "period"], as_index=False)[["shares", "value"]].sum()

    SITE_DATA.mkdir(parents=True, exist_ok=True)
    etf_dir = SITE_DATA / "etf"
    etf_dir.mkdir(exist_ok=True)
    index_rows, validation = [], []
    nP = len(periods)
    for cusip, e in sorted(by_cusip.items(), key=lambda kv: kv[1]["ticker"]):
        a = agg[agg["CUSIP"] == cusip]
        holders = {}
        for cik, p, sh, val in zip(a["CIK"], a["period"], a["shares"], a["value"]):
            rec = holders.setdefault(cik, [[None] * nP, [None] * nP])
            rec[0][pidx[p]] = int(round(sh))
            rec[1][pidx[p]] = int(round(val))
        rows = []
        for cik, (sh, val) in holders.items():
            # 0 = filed a 13F that period but didn't report this ETF; None = no 13F on file
            for i, p in enumerate(periods):
                if sh[i] is None and cik in filers_by_period[p]:
                    sh[i], val[i] = 0, 0
            rows.append([cik, names.get(cik, ""), sh, val])
        rows.sort(key=lambda r: -(r[2][-1] or 0))
        totals = []
        for i in range(nP):
            hs = [r for r in rows if (r[2][i] or 0) > 0]
            totals.append({"holders": len(hs), "shares": sum(r[2][i] for r in hs),
                           "value": sum(r[3][i] for r in hs)})
        out = {"ticker": e["ticker"], "name": e["name"], "cusip": cusip,
               "periods": [quarter_label(p) for p in periods], "period_ends": periods,
               "filers": [len(filers_by_period[p]) for p in periods],
               "totals": totals, "holders": rows}
        (etf_dir / f"{e['ticker']}.json").write_text(json.dumps(out, separators=(",", ":")))
        last, prev = (totals[-1] if totals else {}), (totals[-2] if len(totals) > 1 else {})
        index_rows.append({"ticker": e["ticker"], "name": e["name"], "cusip": cusip,
                           "holders": last.get("holders", 0), "shares": last.get("shares", 0),
                           "value": last.get("value", 0), "prev_holders": prev.get("holders"),
                           "prev_value": prev.get("value"),
                           "trend": [t["holders"] for t in totals]})
        top = validation_names[cusip].most_common(3)
        validation.append({"ticker": e["ticker"], "cusip": cusip, "rows": sum(validation_names[cusip].values()),
                           "reported_as": [{"name": k, "rows": v} for k, v in top]})
        if not top:
            log(f"  WARNING {e['ticker']} {cusip}: no 13F rows matched — check the CUSIP")

    # ---- per-manager files: which tracked ETFs each 13F filer holds, by quarter
    ticker_of = {c: e["ticker"] for c, e in by_cusip.items()}
    pos: dict[str, dict[str, list]] = defaultdict(dict)
    for cu, cik, p, sh, val in zip(agg["CUSIP"], agg["CIK"], agg["period"], agg["shares"], agg["value"]):
        rec = pos[cik].setdefault(ticker_of[cu], [[None] * nP, [None] * nP])
        rec[0][pidx[p]] = int(round(sh))
        rec[1][pidx[p]] = int(round(val))
    filer_dir = SITE_DATA / "filer"
    if filer_dir.exists():
        for f in filer_dir.glob("*.json"):
            f.unlink()
    filer_dir.mkdir(exist_ok=True)
    filer_index = []
    for cik, etf_map in pos.items():
        filed = [cik in filers_by_period[p] for p in periods]
        positions = []
        for tk, (sh, val) in etf_map.items():
            for j in range(nP):
                if sh[j] is None and filed[j]:
                    sh[j], val[j] = 0, 0
            positions.append([tk, sh, val])
        positions.sort(key=lambda r: -(r[2][-1] or 0))
        (filer_dir / f"{cik}.json").write_text(json.dumps(
            {"cik": cik, "name": names.get(cik, ""), "periods": [quarter_label(p) for p in periods],
             "filed": filed, "positions": positions}, separators=(",", ":")))
        held = [r for r in positions if (r[1][-1] or 0) > 0]
        filer_index.append([cik, names.get(cik, ""), len(held), sum(r[2][-1] for r in held)])
    filer_index.sort(key=lambda r: -r[3])
    (SITE_DATA / "filers.json").write_text(json.dumps(filer_index, separators=(",", ":")))
    log(f"Wrote {len(filer_index)} manager files to {filer_dir}")

    index = {"generated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
             "periods": [quarter_label(p) for p in periods], "period_ends": periods,
             "filers": [len(filers_by_period[p]) for p in periods],
             "datasets": sorted(manifest), "etfs": index_rows}
    (SITE_DATA / "index.json").write_text(json.dumps(index, separators=(",", ":")))
    (SITE_DATA / "validation.json").write_text(json.dumps(validation, indent=1))
    log(f"Wrote {len(index_rows)} ETF files to {etf_dir}")


# --------------------------------------------------------------------------- find-cusip
def cmd_find(args) -> None:
    """Search a data-set zip for securities whose name matches all query words."""
    import requests  # noqa: F401
    words = [w.upper() for w in args.query.split()]
    zp = Path(args.zip) if args.zip else None
    td = None
    if zp is None:
        td = tempfile.TemporaryDirectory()
        names = dataset_names(dt.date.today() - dt.timedelta(days=200), dt.date.today())
        for name, _ in reversed(names):
            zp = Path(td.name) / "d.zip"
            if download(name, zp):
                break
    counts: Counter = Counter()
    labels: dict = {}
    with zipfile.ZipFile(zp) as zf:
        for chunk in read_table(zf, "INFOTABLE", usecols=["NAMEOFISSUER", "TITLEOFCLASS", "CUSIP"], chunksize=500_000):
            text = (chunk["NAMEOFISSUER"].fillna("") + " " + chunk["TITLEOFCLASS"].fillna("")).str.upper()
            m = pd.Series(True, index=chunk.index)
            for w in words:
                m &= text.str.contains(w, regex=False)
            for cu, t in zip(chunk.loc[m, "CUSIP"].fillna("").str.upper(), text[m]):
                counts[cu] += 1
                labels.setdefault(cu, Counter())[t] += 1
    lines = ["| CUSIP | rows | most common description |", "|---|---|---|"]
    for cu, n in counts.most_common(15):
        lines.append(f"| {cu} | {n:,} | {labels[cu].most_common(1)[0][0]} |")
    print("\n".join(lines))
    if td:
        td.cleanup()


def cmd_explore(args) -> None:
    """Measure the ETF universe in one data set: map every CUSIP through OpenFIGI and
    report how instruments are labelled and how many 13F rows each label covers."""
    sys.path.insert(0, str(Path(__file__).parent))
    import figi

    cache_path = Path(args.cache)
    cache = figi.load_cache(cache_path)
    with tempfile.TemporaryDirectory() as td:
        zp = Path(args.zip) if args.zip else Path(td) / "d.zip"
        if not args.zip and not download(args.dataset, zp):
            raise SystemExit(f"{args.dataset} not available")
        rows: Counter = Counter()
        holders: dict[str, set] = defaultdict(set)
        desc: dict[str, Counter] = defaultdict(Counter)
        with zipfile.ZipFile(zp) as zf:
            for chunk in read_table(zf, "INFOTABLE", usecols=["ACCESSION_NUMBER", "CUSIP", "NAMEOFISSUER", "TITLEOFCLASS", "PUTCALL"], chunksize=500_000):
                chunk = chunk[chunk["PUTCALL"].fillna("").str.strip() == ""]
                cu = chunk["CUSIP"].fillna("").str.upper().str.replace(r"[^0-9A-Z]", "", regex=True)
                for c, a, nm, tc in zip(cu, chunk["ACCESSION_NUMBER"], chunk["NAMEOFISSUER"].fillna(""), chunk["TITLEOFCLASS"].fillna("")):
                    rows[c] += 1
                    holders[c].add(a)
                    if len(desc[c]) < 3:
                        desc[c][f"{nm} | {tc}"] += 1
    total_rows = sum(rows.values())
    valid = [c for c in rows if figi.valid_cusip(c)]
    figi.map_cusips(valid, cache, cache_path)
    groups: dict[tuple, list] = defaultdict(list)
    for c in rows:
        m = cache.get(c)
        key = ("(invalid CUSIP)", "", "") if not figi.valid_cusip(c) else \
              ("(no US match)", "", "") if not m or m["status"] != "ok" else \
              (m["marketSector"], m["securityType"], m["securityType2"])
        groups[key].append(c)
    out = [f"**{args.dataset or args.zip}** · {total_rows:,} non-option rows · {len(rows):,} distinct CUSIPs · "
           f"{len(valid):,} valid · {sum(1 for c in valid if cache.get(c, {}).get('status') == 'ok'):,} matched to a US listing", "",
           "| marketSector | securityType | securityType2 | CUSIPs | rows | % rows | biggest examples (ticker · name · filers) |", "|---|---|---|---|---|---|---|"]
    for key, cs in sorted(groups.items(), key=lambda kv: -sum(rows[c] for c in kv[1])):
        r = sum(rows[c] for c in cs)
        if r < total_rows * 0.0005 and len(cs) < 20:
            continue
        ex = sorted(cs, key=lambda c: -len(holders[c]))[:4]
        exs = "; ".join(f"{cache.get(c, {}).get('ticker', '?')} · {cache.get(c, {}).get('name', desc[c].most_common(1)[0][0] if desc[c] else '')[:32]} · {len(holders[c])}" for c in ex)
        out.append(f"| {key[0]} | {key[1]} | {key[2]} | {len(cs):,} | {r:,} | {r / total_rows * 100:.1f}% | {exs} |")
    # ETP-specific detail: how ETNs / commodity trusts / leveraged funds are labelled
    etp = [c for c in rows if cache.get(c, {}).get("securityType") == "ETP"]
    out += ["", f"### securityType = ETP: {len(etp):,} CUSIPs, {sum(rows[c] for c in etp):,} rows", "",
            "| name keyword | CUSIPs | examples |", "|---|---|---|"]
    for kw in ["ETN", "NOTE", "TRUST", "GOLD", "BITCOIN", "2X", "3X", "ULTRA", "INVERSE", "BEAR", "CLOSED"]:
        hit = [c for c in etp if kw in cache[c]["name"].upper()]
        out.append(f"| {kw} | {len(hit):,} | " + "; ".join(f"{cache[c]['ticker']} {cache[c]['name'][:30]} [{cache[c]['securityType2']}]" for c in sorted(hit, key=lambda c: -len(holders[c]))[:5]) + " |")
    etf_text = re.compile(r"\bETFS?\b|ETF TR|\bISHARES\b|\bSPDR\b|SELECT SECTOR|PROSHARES|DIREXION|INVESCO EXCH|POWERSHARES|"
                          r"EXCHANGE TRADED|INDEX FDS|SCHWAB STRATEGIC|WISDOMTREE|GLOBAL X|VANECK|FIRST TR")
    lost = [c for c in rows if cache.get(c, {}).get("status") != "ok" and any(etf_text.search(k.upper()) for k in desc[c])]
    lost.sort(key=lambda c: -rows[c])
    got_isin = [c for c in rows if cache.get(c, {}).get("via") == "isin"]
    etp_isin = [c for c in got_isin if cache[c].get("securityType") == "ETP"]
    out += ["", f"### Recovery: ISIN fallback matched {len(got_isin):,} CUSIPs ({len(etp_isin):,} ETPs, {sum(rows[c] for c in etp_isin):,} rows)",
            f"Still unmatched but ETF-looking by 13F description: **{len(lost):,} CUSIPs, {sum(rows[c] for c in lost):,} rows** "
            f"(vs {sum(rows[c] for c in rows if cache.get(c, {}).get('securityType') == 'ETP'):,} ETP rows matched)", "",
            "| CUSIP | rows | filers | 13F description |", "|---|---|---|---|"]
    for c in lost[:25]:
        out.append(f"| {c} | {rows[c]:,} | {len(holders[c]):,} | {desc[c].most_common(1)[0][0][:60]} |")
    import requests, json as _json
    probe = [c for c in sorted(rows, key=lambda c: -len(holders[c])) if figi.valid_cusip(c) and cache.get(c, {}).get("status") != "ok"][:6]
    hdr = {"Content-Type": "application/json", "X-OPENFIGI-APIKEY": os.environ.get("OPENFIGI_API_KEY", "")}
    out += ["", "### Probe: biggest unmatched CUSIPs, re-queried", "", "| CUSIP | 13F description | cached status/message | with exchCode=US | no exchCode filter |", "|---|---|---|---|---|"]
    for c in probe:
        res = []
        for job in ({"idType": "ID_CUSIP", "idValue": c, "exchCode": "US"}, {"idType": "ID_CUSIP", "idValue": c}):
            time.sleep(0.5)
            j = requests.post(figi.URL, json=[job], headers=hdr, timeout=30).json()[0]
            d = j.get("data") or []
            res.append(f"{len(d)} hits: " + ", ".join(f"{x.get('ticker')}/{x.get('exchCode')}/{x.get('securityType')}" for x in d[:4]) if d else _json.dumps(j)[:90])
        out.append(f"| {c} | {desc[c].most_common(1)[0][0][:35]} | {cache.get(c, {}).get('status')}: {cache.get(c, {}).get('name', '')[:40]} | {res[0]} | {res[1]} |")
    out += ["", "### Labels for a few known products", "", "| ticker | CUSIP | sector | type | type2 | name |", "|---|---|---|---|---|---|"]
    known = {e["cusip"] for e in load_etfs()}
    for c in sorted(known):
        m = cache.get(c, {})
        out.append(f"| {m.get('ticker', '')} | {c} | {m.get('marketSector', '')} | {m.get('securityType', '')} | {m.get('securityType2', '')} | {m.get('name', '')} |")
    print("\n".join(out))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sp = ap.add_subparsers(dest="cmd", required=True)
    f = sp.add_parser("fetch", help="download + filter SEC data sets")
    f.add_argument("--start", default="2024-06-01",
                   help="process data sets whose filing window ends on/after this date (default 2024-06-01 ≈ 2024Q2 onward)")
    f.add_argument("--force", action="store_true", help="reprocess data sets already in the manifest")
    f.add_argument("--max", type=int, default=0, help="process at most N new data sets this run")
    f.add_argument("--local", nargs="*", help="process local zip file(s) instead of downloading")
    b = sp.add_parser("build", help="build site JSON from data/raw")
    b.add_argument("--max-periods", type=int, default=0, help="keep only the most recent N quarters")
    q = sp.add_parser("find-cusip", help="look up CUSIPs by name in a data set")
    q.add_argument("query", help='e.g. "ISHARES CORE S&P 500"')
    q.add_argument("--zip", help="local data-set zip (otherwise downloads the latest)")
    x = sp.add_parser("explore", help="measure the ETF universe in one data set via OpenFIGI")
    x.add_argument("--dataset", default="01mar2026-31may2026")
    x.add_argument("--zip", help="local data-set zip instead of downloading")
    x.add_argument("--cache", default=str(ROOT / "data" / "figi_cache.csv"))
    args = ap.parse_args()
    {"fetch": cmd_fetch, "build": cmd_build, "find-cusip": cmd_find, "explore": cmd_explore}[args.cmd](args)


if __name__ == "__main__":
    main()

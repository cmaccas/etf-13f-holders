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
# SEC moved where new data sets are posted (2026); try the newer location first, then the older one.
BASE_URLS = ["https://www.sec.gov/files/datastandardsinnovation/data/form-13f-data-sets/",
             "https://www.sec.gov/files/structureddata/data/form-13f-data-sets/"]
BASE_URL = BASE_URLS[-1]
LAST_SOURCE: dict[str, str] = {}
MON = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]

HOLDING_COLS = ["ACCESSION_NUMBER", "CUSIP", "NAMEOFISSUER", "TITLEOFCLASS",
                "VALUE", "SSHPRNAMT", "SSHPRNAMTTYPE", "PUTCALL", "OTHERMANAGER"]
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

    headers = {"User-Agent": user_agent(), "Accept-Encoding": "gzip, deflate"}
    for base in BASE_URLS:
        url = f"{base}{name}_form13f.zip"
        for attempt in range(4):
            try:
                with requests.get(url, headers=headers, stream=True, timeout=120) as r:
                    if r.status_code == 404:
                        break  # not at this location; try the next one
                    r.raise_for_status()
                    with open(dest, "wb") as f:
                        for chunk in r.iter_content(1 << 20):
                            f.write(chunk)
                log(f"  {name}: downloaded {dest.stat().st_size/1e6:.0f} MB from {base}")
                LAST_SOURCE[name] = url
                return True
            except Exception as e:  # noqa: BLE001
                wait = 10 * (attempt + 1)
                log(f"  {name}: download error {e!r}; retry in {wait}s")
                time.sleep(wait)
        else:
            raise RuntimeError(f"failed to download {url}")
    log(f"  {name}: not published yet (404 at both SEC locations)")
    return False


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


# --------------------------------------------------------------------------- universe
sys.path.insert(0, str(Path(__file__).resolve().parent))
import classify  # noqa: E402
import figi  # noqa: E402

FIGI_CACHE = RAW / "figi_cache.csv"
# Bump when the ETF selection rule changes: every data set is then reprocessed.
RULE = "etp-v3"  # v2: 13F-text ETFs need a majority vote; v3: keep OTHERMANAGER + sub-manager names
# OpenFIGI labels ETNs as ETPs too; drop them by name (ETFs only).
ETN_RX = re.compile(r"\bETNS?\d*\b|^IPATH\b|^MICROSECTORS\b|^UBS AG\b|^BARCLAYS\b|^ETRACS\b|^VELOCITYSHARES\b|"
                    r"^CREDIT SUISSE\b|^CS X-?LINKS\b|^X-?LINKS\b")


def is_etf(m: dict | None) -> bool:
    """OpenFIGI-identified ETF. (ETFs missing from OpenFIGI are decided per data set by text vote.)"""
    return bool(m) and m.get("status") == "ok" and m.get("securityType") == "ETP" and not ETN_RX.search(m.get("name", "").upper())


def norm_cusip(s: pd.Series) -> pd.Series:
    return s.fillna("").str.upper().str.replace(r"[^0-9A-Z]", "", regex=True)


def name_overrides() -> dict[str, str]:
    out = {}
    for p in (ROOT / "scripts" / "etf_pool.csv", ETFS_CSV):
        if p.exists():
            with open(p, newline="") as f:
                for r in csv.DictReader(f):
                    if r.get("ticker") and r.get("name"):
                        out[r["ticker"].strip().upper()] = r["name"].strip()
    return out


# --------------------------------------------------------------------------- fetch
def extract(zip_path: Path, name: str, cache: dict) -> dict:
    """Keep every 13F row whose security OpenFIGI identifies as a US-listed ETF."""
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

        # pass 1: every distinct CUSIP -> OpenFIGI (cached), plus how filers describe each one
        pairs: Counter = Counter()  # (cusip, "ISSUER | CLASS") -> rows
        for chunk in read_table(zf, "INFOTABLE", usecols=["CUSIP", "NAMEOFISSUER", "TITLEOFCLASS"], chunksize=1_000_000):
            d = pd.DataFrame({"c": norm_cusip(chunk["CUSIP"]),
                              "d": (chunk["NAMEOFISSUER"].fillna("").str.strip() + " | " + chunk["TITLEOFCLASS"].fillna("").str.strip()).str.upper()})
            pairs.update(d.value_counts().to_dict())
        rows_of: Counter = Counter()
        for (c, _), n in pairs.items():
            rows_of[c] += n
        seen = set(rows_of)
        figi.map_cusips([c for c in seen if len(c) == 9], cache, FIGI_CACHE)
        # ETFs OpenFIGI doesn't know: count as ETF only if most rows describe it as one
        etf_votes: Counter = Counter()
        best: dict[str, tuple] = {}
        for (c, desc), n in pairs.items():
            m = cache.get(c)
            if not m or m.get("status") not in ("none", "textetf"):
                continue
            if figi.ETF_TEXT.search(desc) and not ETN_RX.search(desc) and not figi.OPTION_TEXT.search(desc) \
                    and desc.partition(" | ")[2].strip():
                etf_votes[c] += n
                if n > best.get(c, ("", 0))[1]:
                    best[c] = (desc, n)
        text_etfs = {c for c, v in etf_votes.items() if v >= 0.5 * rows_of[c] and rows_of[c] >= 2}
        for c in text_etfs:
            m = cache[c]
            if m.get("status") != "textetf":
                cache[c] = {**m, "status": "textetf", "securityType": "ETP", "ticker": "", "name": figi.text_name(best[c][0]),
                            "via": "13f-text"}
            cache[c]["rows"] = str(max(int(cache[c].get("rows") or 0), rows_of[c]))
        # first 8 chars identify the issue (9th is a check digit), so match on them
        etf8 = {c[:8]: c for c in seen if len(c) == 9 and (is_etf(cache.get(c)) or c in text_etfs)}

        # pass 2: keep ETF rows
        parts, n_rows = [], 0
        for chunk in read_table(zf, "INFOTABLE", usecols=HOLDING_COLS, chunksize=500_000):
            n_rows += len(chunk)
            tgt = norm_cusip(chunk["CUSIP"]).str[:8].map(etf8)
            m = tgt.notna() & chunk["ACCESSION_NUMBER"].isin(accs)
            if m.any():
                c = chunk[m].copy()
                c["CUSIP"] = tgt[m]
                parts.append(c)
        # names of "other included managers" (sub-managers) for filings that hold ETFs
        try:
            om = read_table(zf, "OTHERMANAGER2")
            om = om[[c for c in ["ACCESSION_NUMBER", "SEQUENCENUMBER", "NAME"] if c in om.columns]]
        except KeyError:
            om = pd.DataFrame(columns=["ACCESSION_NUMBER", "SEQUENCENUMBER", "NAME"])
    hold = pd.concat(parts) if parts else pd.DataFrame(columns=HOLDING_COLS)
    for c in HOLDING_COLS:
        if c not in hold.columns:
            hold[c] = None
    hold = hold[HOLDING_COLS]
    om = om[om["ACCESSION_NUMBER"].isin(set(hold["ACCESSION_NUMBER"]))]
    om.to_csv(RAW / f"{name}.om.csv.gz", index=False, compression="gzip")
    subs.to_csv(RAW / f"{name}.subs.csv.gz", index=False, compression="gzip")
    hold.to_csv(RAW / f"{name}.holdings.csv.gz", index=False, compression="gzip")
    log(f"  {name}: {len(subs):,} 13F-HR filings, {n_rows:,} rows scanned, {len(etf8):,} ETFs "
        f"({len(text_etfs):,} from 13F text), {len(hold):,} ETF rows kept")
    return {"filings": int(len(subs)), "rows_scanned": int(n_rows), "etfs": len(etf8), "rows_kept": int(len(hold))}


def mark_changed(*names: str) -> None:
    p = RAW / ".changed"
    have = set(p.read_text().split()) if p.exists() else set()
    p.write_text("\n".join(sorted(have | set(names))) + "\n")


def cmd_fetch(args) -> None:
    RAW.mkdir(parents=True, exist_ok=True)
    manifest = load_manifest()
    cache = figi.load_cache(FIGI_CACHE)
    now = lambda: dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")  # noqa: E731

    def done(name, stats, source):
        manifest[name] = {**stats, "processed": now(), "rule": RULE, "source": source}
        save_manifest(manifest)
        figi.save_cache(FIGI_CACHE, cache)
        mark_changed(f"{name}.subs.csv.gz", f"{name}.holdings.csv.gz", f"{name}.om.csv.gz", "manifest.json", "figi_cache.csv")

    if args.local:
        for p in map(Path, args.local):
            name = p.name.replace("_form13f.zip", "")
            log(f"Processing local file {p}")
            done(name, extract(p, name, cache), "local")
        return

    names = dataset_names(dt.date.fromisoformat(args.start), dt.date.today())
    log(f"Data sets in range: {', '.join(n for n, _ in names)}")
    n_done = 0
    for name, _end in names:
        m = manifest.get(name)
        if m and m.get("rule") == RULE and not args.force and (RAW / f"{name}.holdings.csv.gz").exists():
            continue
        if args.max and n_done >= args.max:
            log(f"Reached --max {args.max}; stopping (rerun to continue).")
            break
        with tempfile.TemporaryDirectory() as td:
            zp = Path(td) / f"{name}.zip"
            if not download(name, zp):
                continue
            stats = extract(zp, name, cache)
        done(name, stats, LAST_SOURCE.get(name, BASE_URL + name + "_form13f.zip"))
        n_done += 1
        time.sleep(1)
    log(f"Fetched {n_done} new data set(s).")
    before = sum(1 for m in cache.values() if m.get("via") == "search")
    in_use: set[str] = set()  # only search for funds that are actually in the extracted data
    for n in manifest:
        hp = RAW / f"{n}.holdings.csv.gz"
        if manifest[n].get("rule") == RULE and hp.exists():
            in_use.update(pd.read_csv(hp, usecols=["CUSIP"], dtype=str)["CUSIP"].unique())
    figi.resolve_text_etfs(cache, FIGI_CACHE, budget_s=args.search_minutes * 60, only=in_use)
    if sum(1 for m in cache.values() if m.get("via") == "search") != before or n_done:
        mark_changed("figi_cache.csv")


# --------------------------------------------------------------------------- build
def to_num(s: pd.Series) -> pd.Series:
    return pd.to_numeric(s.astype(str).str.replace(",", "", regex=False).str.strip(), errors="coerce").fillna(0)


def cmd_build(args) -> None:
    manifest = load_manifest()
    cache = figi.load_cache(FIGI_CACHE)
    overrides = name_overrides()
    names_ds = [n for n in sorted(manifest) if manifest[n].get("rule") == RULE and (RAW / f"{n}.subs.csv.gz").exists()]
    SITE_DATA.mkdir(parents=True, exist_ok=True)
    if not names_ds:
        log("No raw data yet. Run `fetch` first.")
        (SITE_DATA / "index.json").write_text(json.dumps({"generated": None, "etfs": [], "periods": []}))
        return

    # ---- submissions + amendment resolution, per (CIK, period)
    subs = pd.concat([pd.read_csv(RAW / f"{n}.subs.csv.gz", dtype=str) for n in names_ds], ignore_index=True)
    subs = subs.drop_duplicates("ACCESSION_NUMBER")
    subs["period"] = subs["PERIODOFREPORT"].map(parse_sec_date)
    subs["filed"] = subs["FILING_DATE"].map(parse_sec_date)
    subs = subs.dropna(subset=["period", "filed"])
    subs["CIK"] = subs["CIK"].astype(str).str.lstrip("0")
    subs["amend"] = subs["AMENDMENTTYPE"].fillna("").str.upper()
    subs["type"] = subs["SUBMISSIONTYPE"].fillna("").str.upper()
    subs = subs.sort_values(["filed", "ACCESSION_NUMBER"]).reset_index(drop=True)
    # base = latest 13F-HR or 13F-HR/A RESTATEMENT; extras = later 13F-HR/A NEW HOLDINGS
    is_base = (subs["type"] == "13F-HR") | ((subs["type"] == "13F-HR/A") & subs["amend"].str.startswith("RESTATE"))
    is_new = (subs["type"] == "13F-HR/A") & subs["amend"].str.startswith("NEW")
    base = subs[is_base].groupby(["CIK", "period"]).tail(1)
    base_filed = base.set_index(["CIK", "period"])["filed"].to_dict()
    extra = subs[is_new]
    extra = extra[[f >= base_filed.get((c, p), "0000") for c, p, f in zip(extra["CIK"], extra["period"], extra["filed"])]]
    use = pd.concat([base, extra])
    acc_info = use.set_index("ACCESSION_NUMBER")[["CIK", "period", "filed"]]

    filers_by_period: dict[str, set] = defaultdict(set)
    for c, p in zip(base["CIK"], base["period"]):
        filers_by_period[p].add(c)
    names = subs.groupby("CIK")["FILINGMANAGER_NAME"].last().fillna("").to_dict()
    max_f = max(len(v) for v in filers_by_period.values())
    periods = sorted(p for p, v in filers_by_period.items() if len(v) >= 0.6 * max_f)
    if args.max_periods:
        periods = periods[-args.max_periods:]
    pidx = {p: i for i, p in enumerate(periods)}
    nP = len(periods)
    log(f"Periods: {', '.join(quarter_label(p) for p in periods)}")

    # ---- holdings, aggregated one data set at a time (keeps memory flat)
    aggs = []
    trust: dict[str, Counter] = defaultdict(Counter)  # CUSIP -> issuer/trust names filers report
    sub_split: dict[tuple, Counter] = defaultdict(Counter)  # (CIK, CUSIP) -> sub-manager label -> shares, latest quarter
    last_p = periods[-1]
    for n in names_ds:
        hp = RAW / f"{n}.holdings.csv.gz"
        cols = pd.read_csv(hp, nrows=0).columns
        h = pd.read_csv(hp, dtype=str, usecols=[c for c in ["ACCESSION_NUMBER", "CUSIP", "NAMEOFISSUER", "VALUE", "SSHPRNAMT",
                                                            "SSHPRNAMTTYPE", "PUTCALL", "OTHERMANAGER"] if c in cols])
        for (c, nm), k in h.groupby(["CUSIP", h["NAMEOFISSUER"].fillna("").str.strip().str.upper()]).size().items():
            trust[c][nm] += k
        h = h[h["PUTCALL"].fillna("").str.strip() == ""]           # drop options
        h = h[h["SSHPRNAMTTYPE"].fillna("SH").str.upper() != "PRN"]  # shares only
        h = h.join(acc_info, on="ACCESSION_NUMBER", how="inner")
        h = h[h["period"].isin(pidx)]
        h["shares"] = to_num(h["SSHPRNAMT"])
        # VALUE was in $thousands until EDGAR 22.4.1 (Jan 3 2023), dollars after
        h["value"] = to_num(h["VALUE"]) * h["filed"].map(lambda f: 1 if f >= "2023-01-03" else 1000)
        aggs.append(h.groupby(["CUSIP", "CIK", "period"], as_index=False)[["shares", "value"]].sum())
        omp = RAW / f"{n}.om.csv.gz"
        if "OTHERMANAGER" in h.columns and omp.exists():
            hl = h[(h["period"] == last_p)]
            if len(hl):
                om = pd.read_csv(omp, dtype=str)
                omap = {(a, str(sq).lstrip("0")): (nm or "").strip() for a, sq, nm in zip(om["ACCESSION_NUMBER"], om["SEQUENCENUMBER"], om["NAME"])}
                for a, cik, cu, oth, shv in zip(hl["ACCESSION_NUMBER"], hl["CIK"], hl["CUSIP"], hl["OTHERMANAGER"].fillna(""), hl["shares"]):
                    seqs = [x.strip().lstrip("0") for x in re.split(r"[,;\s]+", str(oth)) if x.strip().lstrip("0")]
                    label = " + ".join(sorted({omap.get((a, q_), f"Manager #{q_}") for q_ in seqs})) if seqs else ""
                    sub_split[(cik, cu)][label] += shv
        log(f"  {n}: {len(h):,} rows")
    agg = pd.concat(aggs, ignore_index=True)
    junk = {c for c in agg["CUSIP"].unique() if (cache.get(c) or {}).get("status") == "textetf" and not (cache.get(c) or {}).get("ticker")
            and (figi.OPTION_TEXT.search((cache.get(c) or {}).get("name", "").upper()) or len(figi._norm(cache[c].get("name", "")).split()) < 2)}
    agg = agg[~agg["CUSIP"].isin(junk)]
    tick = {c: (cache.get(c) or {}).get("ticker") or c for c in agg["CUSIP"].unique()}  # CUSIP if no ticker yet
    agg["ticker"] = agg["CUSIP"].map(tick)
    meta_cusips = agg.groupby("ticker")["CUSIP"].agg(lambda s: sorted(set(s))).to_dict()
    subs_by_filer: dict[str, dict] = defaultdict(lambda: defaultdict(Counter))
    for (cik, cu), cnt in sub_split.items():
        if cu in tick and any(k for k in cnt):  # only when some rows name a sub-manager
            for lab, v in cnt.items():
                subs_by_filer[cik][tick[cu]][lab or "(filer itself)"] += v
    agg = agg.groupby(["ticker", "CIK", "period"], as_index=False)[["shares", "value"]].sum()
    agg = agg[agg["shares"] > 0]
    agg["pi"] = agg["period"].map(pidx)

    # ---- one price per ETF per quarter: median reported value/share across filers.
    # Values on the site are shares x this price, which also neutralises filers that
    # reported VALUE in the wrong units.
    agg["ratio"] = agg["value"] / agg["shares"]
    px_df = agg[agg["value"] > 0].groupby(["ticker", "pi"])["ratio"].median()
    px: dict[str, list] = defaultdict(lambda: [None] * nP)
    for (tk, i), v in px_df.items():
        px[tk][i] = round(float(v), 4)
    agg["val"] = [s * (px[t][i] or 0) for t, i, s in zip(agg["ticker"], agg["pi"], agg["shares"])]

    # ---- metadata
    def meta(tk: str) -> dict:
        cs = meta_cusips[tk]
        raw = next(((cache.get(c) or {}).get("name", "") for c in cs if (cache.get(c) or {}).get("name")), tk)
        nm = overrides.get(tk) or classify.display_name(raw)
        text = f"{raw} {nm}"
        tr = sum((trust[c] for c in cs), Counter()).most_common(1)
        return {"ticker": tk, "name": nm, "cusips": cs, "issuer": classify.issuer(text, tr[0][0] if tr else ""),
                "asset": classify.asset_class(text), "lev": classify.leveraged(text),
                "noticker": tk in cs}

    g13_by_tk, g13_by_cik = load_13g(tick, meta_cusips)

    # ---- clean output dirs
    for sub in ("etf", "filer"):
        d = SITE_DATA / sub
        d.mkdir(exist_ok=True)
        for f in d.glob("*.json"):
            f.unlink()

    plabels = [quarter_label(p) for p in periods]
    filer_counts = [len(filers_by_period[p]) for p in periods]
    filed_sets = [filers_by_period[p] for p in periods]

    def fill(cik, sh):
        # 0 = filed a 13F that quarter without this ETF; None = no 13F on file
        return [(0 if cik in filed_sets[j] else None) if v is None else v for j, v in enumerate(sh)]

    index_rows = []
    fund_info: dict[str, dict] = {}
    by_filer: dict[str, list] = defaultdict(list)
    for tk, g in agg.groupby("ticker", sort=True):
        holders: dict[str, list] = {}
        for cik, i, sh in zip(g["CIK"], g["pi"], g["shares"]):
            holders.setdefault(cik, [None] * nP)[i] = int(round(sh))
        rows = []
        for cik, sh in holders.items():
            sh = fill(cik, sh)
            rows.append([cik, names.get(cik, ""), sh])
            by_filer[cik].append([tk, sh])
        p = px[tk]
        rows.sort(key=lambda r: -(r[2][-1] or 0))
        totals = []
        for j in range(nP):
            s = sum(r[2][j] or 0 for r in rows)
            totals.append({"holders": sum(1 for r in rows if (r[2][j] or 0) > 0), "shares": s, "value": round(s * (p[j] or 0))})
        md = meta(tk)
        fund_info[tk] = {"md": md, "totals": totals}
        g13 = mark_issuer(g13_by_tk.get(tk, []), md["issuer"])
        (SITE_DATA / "etf" / f"{tk.replace('/', '_')}.json").write_text(json.dumps(
            {**md, "periods": plabels, "period_ends": periods, "filers": filer_counts, "px": p,
             "totals": totals, "holders": rows, "g13": g13}, separators=(",", ":")))
        last, prev = totals[-1], (totals[-2] if nP > 1 else {})
        index_rows.append({"t": tk, "n": md["name"], "i": md["issuer"], "a": md["asset"], "l": int(md["lev"]),
                           **({"nt": 1} if md["noticker"] else {}), "c": md["cusips"][0],
                           "h": last["holders"], "v": last["value"], "ph": prev.get("holders"), "pv": prev.get("value"),
                           "tr": [t["holders"] for t in totals], "px": p,
                           **({"g": sum(1 for x in g13 if not x.get("below"))} if g13 else {})})
    log(f"Wrote {len(index_rows):,} ETF files")

    filer_index = []
    for cik, positions in by_filer.items():
        positions.sort(key=lambda r: -((r[1][-1] or 0) * (px[r[0]][-1] or 0)))
        extra = {}
        if cik in subs_by_filer:
            extra["subs"] = {tk: sorted(([k, int(v)] for k, v in c.items()), key=lambda x: -x[1]) for tk, c in subs_by_filer[cik].items()}
        if cik in g13_by_cik:
            extra["g13"] = g13_by_cik[cik]
        (SITE_DATA / "filer" / f"{cik}.json").write_text(json.dumps(
            {"cik": cik, "name": names.get(cik, ""), "periods": plabels,
             "filed": [cik in s for s in filed_sets], "positions": positions, **extra}, separators=(",", ":")))
        held = [r for r in positions if (r[1][-1] or 0) > 0]
        filer_index.append([cik, names.get(cik, ""), len(held), round(sum(r[1][-1] * (px[r[0]][-1] or 0) for r in held))])
    filer_index.sort(key=lambda r: -r[3])
    (SITE_DATA / "filers.json").write_text(json.dumps(filer_index, separators=(",", ":")))
    log(f"Wrote {len(filer_index):,} manager files")
    write_issuers(fund_info, by_filer, px, names, filed_sets, plabels, periods, nP)

    index_rows.sort(key=lambda r: -r["v"])
    index = {"generated": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
             "periods": plabels, "period_ends": periods, "filers": filer_counts, "datasets": names_ds,
             "etfs": index_rows}
    (SITE_DATA / "index.json").write_text(json.dumps(index, separators=(",", ":")))
    known = {e["ticker"] for e in load_etfs()} - {r["t"] for r in index_rows}
    if known:
        log(f"  WARNING: tickers from etfs.csv not found in the universe: {', '.join(sorted(known))}")


ISSUER_ALIASES = {"iShares": ["BLACKROCK", "ISHARES"], "SPDR": ["STATE STREET", "SSGA", "SPDR"], "Fidelity": ["FMR", "FIDELITY"],
                  "Avantis": ["AMERICAN CENTURY", "AVANTIS"], "Global X": ["GLOBAL X", "MIRAE"], "Xtrackers": ["DWS", "DEUTSCHE", "XTRACKERS"],
                  "FlexShares": ["NORTHERN TRUST", "FLEXSHARES"], "Capital Group": ["CAPITAL RESEARCH", "CAPITAL GROUP", "CAPITAL INTERNATIONAL"],
                  "John Hancock": ["JOHN HANCOCK", "MANULIFE"], "PGIM": ["PRUDENTIAL", "PGIM"], "Putnam": ["PUTNAM", "FRANKLIN"],
                  "New York Life": ["NEW YORK LIFE", "NYLI", "INDEXIQ"], "AB": ["ALLIANCEBERNSTEIN"], "Morgan Stanley": ["MORGAN STANLEY", "EATON VANCE", "CALVERT"]}


def mark_issuer(rows: list, issuer: str) -> list:
    """Flag 13G holders that are the fund's own issuer/sponsor (typically seed capital)."""
    keys = ISSUER_ALIASES.get(issuer, [issuer.upper()]) if issuer and issuer != "Other" else []
    out = []
    for r in rows:
        text = " ".join([r["f"]] + r.get("p", [])).upper()
        out.append({**r, **({"role": "issuer"} if any(k in text for k in keys) else {})})
    return out


def load_13g(tick: dict, meta_cusips: dict):
    """Latest 13G per (filer, ETF). Returns ({ticker: [holder,...]}, {filer_cik: [position,...]})."""
    p = RAW / "13g.json"
    if not p.exists():
        return {}, {}
    store = json.loads(p.read_text())
    by8 = {}
    for tk, cs in meta_cusips.items():
        for c in cs:
            by8[c[:8]] = tk
    latest: dict[tuple, dict] = {}
    for acc, f in store.get("filings", {}).items():
        if f.get("error") or not f.get("persons"):
            continue
        tks = {by8[c[:8]] for c in f.get("cusips", []) if c[:8] in by8}
        if not tks:
            continue
        who = f.get("filer_cik") or f["persons"][0]["name"]
        for tk in tks:
            k = (who, tk)
            if k not in latest or (f["filed"], acc) > (latest[k]["filed"], latest[k]["acc"]):
                latest[k] = {**f, "acc": acc}
    by_tk: dict[str, list] = defaultdict(list)
    by_cik: dict[str, list] = defaultdict(list)
    for (who, tk), f in latest.items():
        ps = f["persons"]
        top = max(ps, key=lambda x: (x.get("pct") or 0))
        pct = top.get("pct")
        rec = {"f": ps[0]["name"], "cik": f.get("filer_cik", ""), "pct": pct, "sh": top.get("shares"), "d": f["filed"],
               "e": f.get("event", ""), "form": f.get("form") or f.get("form_idx", ""), "acc": f["acc"],
               "tcik": f.get("trust_cik", ""), "p": [x["name"] for x in ps[1:4] if x["name"] != ps[0]["name"]]}
        if pct is not None and pct < 5:
            rec["below"] = 1  # latest filing reports the holder fell below 5%
        by_tk[tk].append(rec)
        if f.get("filer_cik"):
            by_cik[f["filer_cik"]].append({"t": tk, "pct": pct, "sh": top.get("shares"), "d": f["filed"], **({"below": 1} if rec.get("below") else {})})
    for v in by_tk.values():
        v.sort(key=lambda r: (r.get("below", 0), -(r["pct"] or 0)))
    log(f"13G: {sum(len(v) for v in by_tk.values()):,} holder records across {len(by_tk):,} ETFs")
    return dict(by_tk), dict(by_cik)


def slugify(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", s.lower()).strip("-") or "other"


def write_issuers(fund_info, by_filer, px, names, filed_sets, plabels, periods, nP) -> None:
    """One summary file per issuer: its funds, and every manager's position across them by quarter.
    Managers carry totals only; the site loads a manager's own file for fund-level detail."""
    issuer_of = {tk: fi["md"]["issuer"] for tk, fi in fund_info.items()}
    d = SITE_DATA / "issuer"
    d.mkdir(exist_ok=True)
    for f in d.glob("*.json"):
        f.unlink()
    mgr: dict[str, dict] = defaultdict(dict)  # issuer -> cik -> record
    wallet: dict[str, list] = {}               # cik -> total ETF value per quarter
    for cik, positions in by_filer.items():
        tot = [0.0] * nP
        for tk, sh in positions:
            p = px[tk]
            iss = issuer_of.get(tk, "Other")
            r = mgr[iss].get(cik)
            if r is None:
                r = mgr[iss][cik] = {"v": [0.0] * nP, "n": [0] * nP, "b": [0.0] * nP, "top": Counter()}
            for j in range(nP):
                s_ = sh[j] or 0
                if s_ > 0:
                    v = s_ * (p[j] or 0)
                    r["v"][j] += v
                    r["n"][j] += 1
                    tot[j] += v
                if j > 0 and sh[j] is not None and sh[j - 1] is not None:
                    r["b"][j] += (sh[j] - sh[j - 1]) * (p[j] or 0)  # at this quarter's price: excludes market moves
            if sh[-1]:
                r["top"][tk] += sh[-1] * (p[-1] or 0)
        wallet[cik] = tot
    index = []
    for iss, recs in mgr.items():
        funds = sorted((tk for tk, i in issuer_of.items() if i == iss), key=lambda t: -fund_info[t]["totals"][-1]["value"])
        flist = []
        for tk in funds:
            md, tt = fund_info[tk]["md"], fund_info[tk]["totals"]
            flist.append({"t": tk, "n": md["name"], "a": md["asset"], "l": int(md["lev"]), **({"nt": 1} if md["noticker"] else {}),
                          "h": [x["holders"] for x in tt], "v": [x["value"] for x in tt]})
        rows = []
        for cik, r in recs.items():
            if not any(r["v"]):
                continue
            filed = [cik in s_ for s_ in filed_sets]
            # value None = no 13F on file that quarter (not the same as holding nothing)
            v = [round(x) if filed[j] else None for j, x in enumerate(r["v"])]
            rows.append([cik, names.get(cik, ""), v, r["n"], [round(x) for x in r["b"]], [round(x) for x in wallet[cik]],
                         [t for t, _ in r["top"].most_common(4)]])
        rows.sort(key=lambda x: -(x[2][-1] or 0))
        vtot = [sum(f["v"][j] for f in flist) for j in range(nP)]
        uniq = [sum(1 for x in rows if (x[2][j] or 0) > 0) for j in range(nP)]
        slug = slugify(iss)
        (d / f"{slug}.json").write_text(json.dumps({"issuer": iss, "slug": slug, "periods": plabels, "period_ends": periods,
                                                    "funds": flist, "managers": rows}, separators=(",", ":")))
        index.append({"slug": slug, "name": iss, "funds": len(flist), "held": sum(1 for f in flist if f["h"][-1] > 0),
                      "v": vtot, "h": uniq})
    index.sort(key=lambda x: -x["v"][-1])
    (SITE_DATA / "issuers.json").write_text(json.dumps(index, separators=(",", ":")))
    log(f"Wrote {len(index)} issuer files")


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
    import requests
    hdr = {"Content-Type": "application/json", "X-OPENFIGI-APIKEY": os.environ.get("OPENFIGI_API_KEY", "")}
    out += ["", "### Probe: OpenFIGI name search for unmatched ETF-looking CUSIPs", "",
            "| CUSIP | 13F description | query | top hits (ticker/exch/type/name) |", "|---|---|---|---|"]
    for c in lost[:15]:
        d = desc[c].most_common(1)[0][0]
        nm, _, tc = d.partition(" | ")
        q = re.sub(r"\b(TR|TRUST|FDS|FUNDS|SER|SHS|COM|ETF|ETFS|INC|II)\b", " ", f"{nm} {tc}".upper())
        q = re.sub(r"\s+", " ", q).strip()
        time.sleep(3.2)
        r = requests.post("https://api.openfigi.com/v3/search", json={"query": q, "exchCode": "US"}, headers=hdr, timeout=30)
        hits = r.json().get("data", []) if r.ok else [{"ticker": f"HTTP {r.status_code}"}]
        out.append(f"| {c} | {d[:45]} | {q[:40]} | " + "; ".join(f"{h.get('ticker')}/{h.get('exchCode')}/{h.get('securityType')}/{(h.get('name') or '')[:28]}" for h in hits[:3]) + " |")
    out += ["", "### Labels for a few known products", "", "| ticker | CUSIP | sector | type | type2 | name |", "|---|---|---|---|---|---|"]
    known = {e["cusip"] for e in load_etfs()}
    for c in sorted(known):
        m = cache.get(c, {})
        out.append(f"| {m.get('ticker', '')} | {c} | {m.get('marketSector', '')} | {m.get('securityType', '')} | {m.get('securityType2', '')} | {m.get('name', '')} |")
    print("\n".join(out))


def cmd_debug_search(args) -> None:
    """Print raw OpenFIGI search hits for each query and what our matcher would pick."""
    import requests
    key = os.environ.get("OPENFIGI_API_KEY", "").strip()
    hdr = {"Content-Type": "application/json", **({"X-OPENFIGI-APIKEY": key} if key else {})}
    for q in args.queries:
        nq = figi._norm(q)
        r = requests.post(figi.SEARCH_URL, json={"query": nq, "exchCode": "US"}, headers=hdr, timeout=30)
        print(f"\n### query {q!r} -> normalised {nq!r} · HTTP {r.status_code} · headers {dict((k, v) for k, v in r.headers.items() if 'limit' in k.lower())}")
        data = r.json().get("data", []) if r.ok else []
        print(f"{len(data)} hits; next={r.json().get('next') if r.ok else None}")
        for h in data[:12]:
            print(f"  {h.get('ticker')!s:8} {h.get('exchCode')!s:4} {h.get('securityType')!s:14} {h.get('securityType2')!s:14} {h.get('name')!r} -> norm {figi._norm(h.get('name') or '')!r}")
        time.sleep(4)
        print("matcher picks:", figi.search_ticker(nq, hdr))
        time.sleep(4)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sp = ap.add_subparsers(dest="cmd", required=True)
    f = sp.add_parser("fetch", help="download + filter SEC data sets")
    f.add_argument("--start", default="2024-06-01",
                   help="process data sets whose filing window ends on/after this date (default 2024-06-01 ≈ 2024Q2 onward)")
    f.add_argument("--force", action="store_true", help="reprocess data sets already in the manifest")
    f.add_argument("--max", type=int, default=0, help="process at most N new data sets this run")
    f.add_argument("--local", nargs="*", help="process local zip file(s) instead of downloading")
    f.add_argument("--search-minutes", type=float, default=25, help="time budget for OpenFIGI ticker searches")
    b = sp.add_parser("build", help="build site JSON from data/raw")
    b.add_argument("--max-periods", type=int, default=0, help="keep only the most recent N quarters")
    q = sp.add_parser("find-cusip", help="look up CUSIPs by name in a data set")
    q.add_argument("query", help='e.g. "ISHARES CORE S&P 500"')
    q.add_argument("--zip", help="local data-set zip (otherwise downloads the latest)")
    x = sp.add_parser("explore", help="measure the ETF universe in one data set via OpenFIGI")
    x.add_argument("--dataset", default="01mar2026-31may2026")
    x.add_argument("--zip", help="local data-set zip instead of downloading")
    x.add_argument("--cache", default=str(RAW / "figi_cache.csv"))
    ds = sp.add_parser("debug-search", help="show raw OpenFIGI search results for queries")
    ds.add_argument("queries", nargs="+")
    args = ap.parse_args()
    {"fetch": cmd_fetch, "build": cmd_build, "find-cusip": cmd_find, "explore": cmd_explore,
     "debug-search": cmd_debug_search}[args.cmd](args)


if __name__ == "__main__":
    main()

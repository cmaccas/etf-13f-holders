"""OpenFIGI CUSIP -> instrument lookup with an on-disk cache.

Docs: https://www.openfigi.com/api/documentation
With an API key (env OPENFIGI_API_KEY): 25 requests / 6 s, 100 jobs per request.
Without one: 25 requests / minute, 10 jobs per request.
Each CUSIP is looked up once with exchCode=US (US composite listing) and cached.
"""
from __future__ import annotations

import csv
import datetime as dt
import os
import re
import sys
import time
from collections import Counter
from pathlib import Path

MESSAGES: Counter = Counter()  # (status, message) -> count, for diagnostics

URL = "https://api.openfigi.com/v3/mapping"
FIELDS = ["cusip", "status", "ticker", "name", "securityType", "securityType2", "marketSector",
          "exchCode", "figi", "compositeFIGI", "mapped", "via", "rows", "search_tried"]


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def load_cache(path: Path) -> dict[str, dict]:
    if not path.exists():
        return {}
    with open(path, newline="", encoding="utf-8") as f:
        return {r["cusip"]: r for r in csv.DictReader(f)}


def save_cache(path: Path, cache: dict[str, dict]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    with open(tmp, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=FIELDS, extrasaction="ignore")
        w.writeheader()
        for k in sorted(cache):
            w.writerow(cache[k])
    tmp.replace(path)


def valid_cusip(c: str) -> bool:
    if len(c) != 9 or not c.isalnum():
        return False
    s = 0
    for i, ch in enumerate(c[:8]):
        v = int(ch) if ch.isdigit() else ord(ch) - 55
        if i % 2:
            v *= 2
        s += v // 10 + v % 10
    return str((10 - s % 10) % 10) == c[8]


def isin_from_cusip(c: str) -> str:
    """US ISIN = 'US' + CUSIP + Luhn check digit over the letter-expanded string."""
    body = "US" + c
    digits = "".join(str(int(ch, 36)) for ch in body)
    total = 0
    for i, ch in enumerate(reversed(digits)):
        d = int(ch)
        if i % 2 == 0:
            d *= 2
        total += d // 10 + d % 10
    return body + str((10 - total % 10) % 10)


def map_cusips(cusips, cache: dict[str, dict], cache_path: Path | None = None, _retry: bool = True,
               via_isin: bool = False) -> int:
    """Look up every CUSIP not already in the cache. Returns number looked up."""
    import requests

    key = os.environ.get("OPENFIGI_API_KEY", "").strip()
    batch, gap = (100, 6.6 / 25) if key else (10, 62 / 25)
    todo = sorted({c for c in cusips if (via_isin or c not in cache or cache[c].get("status") == "error") and valid_cusip(c)})
    if not todo:
        return 0
    log(f"OpenFIGI: mapping {len(todo):,} {'CUSIPs by ISIN' if via_isin else 'new CUSIPs'} ({'with' if key else 'WITHOUT'} API key, "
        f"~{len(todo) / batch * gap / 60:.0f} min)")
    headers = {"Content-Type": "application/json"}
    if key:
        headers["X-OPENFIGI-APIKEY"] = key
    today = dt.date.today().isoformat()
    last = 0.0
    for n, i in enumerate(range(0, len(todo), batch)):
        chunk = todo[i:i + batch]
        jobs = [{"idType": "ID_ISIN", "idValue": isin_from_cusip(c), "exchCode": "US"} if via_isin else
                {"idType": "ID_CUSIP", "idValue": c, "exchCode": "US"} for c in chunk]
        for attempt in range(8):
            wait = gap - (time.time() - last)
            if wait > 0:
                time.sleep(wait)
            last = time.time()
            try:
                r = requests.post(URL, json=jobs, headers=headers, timeout=60)
            except Exception as e:  # noqa: BLE001
                log(f"  OpenFIGI network error {e!r}; retrying")
                time.sleep(5 * (attempt + 1))
                continue
            if r.status_code == 429:
                time.sleep(float(r.headers.get("ratelimit-reset", 0) or 0) + 6 * (attempt + 1))
                continue
            if r.status_code >= 500:
                time.sleep(10 * (attempt + 1))
                continue
            r.raise_for_status()
            break
        else:
            raise RuntimeError("OpenFIGI: too many failed attempts")
        for c, res in zip(chunk, r.json()):
            data = res.get("data") or []
            if not data and via_isin and cache.get(c, {}).get("status") == "none":
                continue  # keep the CUSIP-pass result
            if not data:
                msg = res.get("error") or res.get("warning") or "empty"
                MESSAGES[("error" if "error" in res else "none", msg[:80])] += 1
                cache[c] = {"cusip": c, "status": "error" if "error" in res else "none", "name": msg[:80], "mapped": today}
                continue
            d = next((x for x in data if x.get("exchCode") == "US"), data[0])
            cache[c] = {"cusip": c, "status": "ok", "ticker": d.get("ticker") or "", "name": d.get("name") or "",
                        "securityType": d.get("securityType") or "", "securityType2": d.get("securityType2") or "",
                        "marketSector": d.get("marketSector") or "", "exchCode": d.get("exchCode") or "",
                        "figi": d.get("figi") or "", "compositeFIGI": d.get("compositeFIGI") or "", "mapped": today,
                        "via": "isin" if via_isin else "cusip"}
        if cache_path and n % 50 == 49:
            save_cache(cache_path, cache)
            log(f"  ... {i + len(chunk):,}/{len(todo):,}")
    if cache_path:
        save_cache(cache_path, cache)
    errs = [c for c in todo if cache[c]["status"] == "error"]
    for (st, msg), n in MESSAGES.most_common(8):
        log(f"  OpenFIGI {st}: {n:,} x {msg}")
    if errs and _retry:
        log(f"  retrying {len(errs):,} errored CUSIPs after a pause")
        time.sleep(30)
        map_cusips(errs, cache, cache_path, _retry=False)
    return len(todo)


# --------------------------------------------------------------------------- 13F-text ETFs
# Some US ETFs (e.g. many Dimensional funds) are missing from OpenFIGI's CUSIP index.
# Those are recognised from the issuer/class text filers report, kept as status "textetf",
# and we try to find their ticker with OpenFIGI's name search (slow, rate-limited, cached).
SEARCH_URL = "https://api.openfigi.com/v3/search"
SEARCH_V = "3"  # bump to retry earlier unsuccessful searches after improving matching
ETF_TEXT = re.compile(r"\bETFS?\b|\bETF TR|EXCHANGE TRADED|^ISHARES\b|^SPDR\b|SELECT SECTOR|^PROSHARES\b|^DIREXION\b|"
                      r"^INVESCO EXCH|^SCHWAB STRATEGIC|^WISDOMTREE\b|^GLOBAL X\b|^VANECK\b|^DIMENSIONAL ETF|"
                      r"^J P MORGAN EXCHANGE|^FIRST TR EXCHANGE")
OPTION_TEXT = re.compile(r"\b(PUTS?|CALLS?)\b")
_DROP = re.compile(r"\b(TR|TRUST|FDS|FD|FUNDS?|SER|SHS|SHARES|COM|ETF|ETFS|INC|II|III|THE)\b")


def _norm(s: str) -> str:
    s = re.sub(r"[^A-Z0-9 ]", " ", s.upper())
    s = re.sub(r"\bU S\b", "US", re.sub(r"\s+", " ", s))  # "U.S." / "U S" -> "US"
    return re.sub(r"\s+", " ", _DROP.sub(" ", s)).strip()


def text_name(desc: str) -> str:
    nm, _, tc = desc.partition(" | ")
    tc = re.sub(r"^(SHS|COM|SH BEN INT|UNIT)$", "", tc.strip(), flags=re.I)
    return f"{nm.strip()} {tc}".strip()


def search_ticker(query: str, hdr: dict) -> tuple[str, str] | None:
    """Exact normalised-name match wins; otherwise accept a single ETP whose name starts with the query."""
    import requests

    for attempt in range(6):
        try:
            r = requests.post(SEARCH_URL, json={"query": query, "exchCode": "US"}, headers=hdr, timeout=30)
        except requests.RequestException:
            time.sleep(5 * (attempt + 1))  # dropped connection: back off and retry
            continue
        if r.status_code == 429:
            time.sleep(max(float(r.headers.get("ratelimit-reset", 0) or 0), 12) + 3 * attempt)
            continue
        r.raise_for_status()
        break
    else:
        raise RuntimeError("OpenFIGI search: rate limited")
    q = _norm(query)
    hits = [h for h in r.json().get("data", []) if h.get("securityType") == "ETP" and h.get("ticker")]
    exact = [h for h in hits if _norm(h.get("name", "")) == q]
    if len({h["ticker"] for h in exact}) == 1:
        return exact[0]["ticker"], exact[0]["name"]
    # OpenFIGI truncates names (~28 chars), so also accept its name being a cut-off start of ours.
    # Either direction counts, but only when exactly one fund fits.
    cand = {}
    for h in hits:
        n = _norm(h.get("name", ""))
        if n.startswith(q) or (len(n) >= 15 and q.startswith(n)):
            cand[h["ticker"]] = h
    if len(cand) == 1:
        h = next(iter(cand.values()))
        return h["ticker"], h["name"]
    return None


def resolve_text_etfs(cache: dict, cache_path: Path | None, budget_s: float = 1500, only: set | None = None) -> None:
    key = os.environ.get("OPENFIGI_API_KEY", "").strip()
    hdr = {"Content-Type": "application/json", **({"X-OPENFIGI-APIKEY": key} if key else {})}
    todo = [c for c, m in cache.items() if m.get("status") == "textetf" and not m.get("ticker") and m.get("search_tried") != SEARCH_V
            and (only is None or c in only)]
    todo.sort(key=lambda c: -int(cache[c].get("rows") or 0))
    if not todo:
        return
    gap = 3.2 if key else 12.5
    t0, found, n = time.time(), 0, 0
    log(f"OpenFIGI search: looking up tickers for {len(todo):,} ETFs missing from the CUSIP index (budget {budget_s / 60:.0f} min)")
    for c in todo:
        if time.time() - t0 > budget_s:
            break
        q = _norm(cache[c]["name"])
        try:
            res = search_ticker(q, hdr) if q else None
            fails = 0
        except Exception as e:  # noqa: BLE001  - never fail the run over the optional ticker search
            fails = locals().get("fails", 0) + 1
            log(f"  search failed for {c}: {e!r}")
            if fails >= 3:
                log("  OpenFIGI search unavailable; stopping for this run")
                break
            continue
        n += 1
        cache[c]["search_tried"] = SEARCH_V
        if res:
            cache[c]["ticker"], cache[c]["name"], cache[c]["via"] = res[0], res[1], "search"
            found += 1
        if cache_path and n % 25 == 0:
            save_cache(cache_path, cache)
        time.sleep(gap)
    left = len(todo) - n
    log(f"  searched {n:,}: ticker found for {found:,}; {left:,} left for later runs")
    if cache_path:
        save_cache(cache_path, cache)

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
import sys
import time
from pathlib import Path

URL = "https://api.openfigi.com/v3/mapping"
FIELDS = ["cusip", "status", "ticker", "name", "securityType", "securityType2", "marketSector",
          "exchCode", "figi", "compositeFIGI", "mapped"]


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


def map_cusips(cusips, cache: dict[str, dict], cache_path: Path | None = None) -> int:
    """Look up every CUSIP not already in the cache. Returns number looked up."""
    import requests

    key = os.environ.get("OPENFIGI_API_KEY", "").strip()
    batch, gap = (100, 6.2 / 25) if key else (10, 60.5 / 25)
    todo = sorted({c for c in cusips if c not in cache and valid_cusip(c)})
    if not todo:
        return 0
    log(f"OpenFIGI: mapping {len(todo):,} new CUSIPs ({'with' if key else 'WITHOUT'} API key, "
        f"~{len(todo) / batch * gap / 60:.0f} min)")
    headers = {"Content-Type": "application/json"}
    if key:
        headers["X-OPENFIGI-APIKEY"] = key
    today = dt.date.today().isoformat()
    last = 0.0
    for n, i in enumerate(range(0, len(todo), batch)):
        chunk = todo[i:i + batch]
        jobs = [{"idType": "ID_CUSIP", "idValue": c, "exchCode": "US"} for c in chunk]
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
            if not data:
                cache[c] = {"cusip": c, "status": "none", "mapped": today}
                continue
            d = next((x for x in data if x.get("exchCode") == "US"), data[0])
            cache[c] = {"cusip": c, "status": "ok", "ticker": d.get("ticker") or "", "name": d.get("name") or "",
                        "securityType": d.get("securityType") or "", "securityType2": d.get("securityType2") or "",
                        "marketSector": d.get("marketSector") or "", "exchCode": d.get("exchCode") or "",
                        "figi": d.get("figi") or "", "compositeFIGI": d.get("compositeFIGI") or "", "mapped": today}
        if cache_path and n % 50 == 49:
            save_cache(cache_path, cache)
            log(f"  ... {i + len(chunk):,}/{len(todo):,}")
    if cache_path:
        save_cache(cache_path, cache)
    return len(todo)

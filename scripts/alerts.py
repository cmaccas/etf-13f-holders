#!/usr/bin/env python3
"""Quarterly alert reports for saved screens.

Runs in the private alerts repo's GitHub Action. Each open issue there whose body carries the
`etf13f-alert` marker and a ```json screen spec is an alert. For the latest quarter on the site,
if the issue has no report for that quarter yet, a markdown report is posted as a comment
(GitHub then notifies the issue author by email / mobile).

usage:
  alerts.py --repo OWNER/REPO --site https://user.github.io/etf-13f-holders [--issue N] [--force]
  alerts.py --site URL --dry '{"type":"prospects","mine":"GUNR","t":["GNR"],"name":"x"}'   # print only
"""
from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
from bisect import bisect_left

import requests

MARK = "etf13f-alert"
MM_RX = re.compile(r"\b(JANE STREET|CITADEL|SUSQUEHANNA|VIRTU|FLOW TRADERS|OPTIVER|IMC[- ]|HUDSON RIVER|WOLVERINE|GROUP ONE|BELVEDERE|"
                   r"SIMPLEX|AKUNA|PEAK6|GTS SECURITIES|XR SECURITIES|DRW|JUMP TRADING|TOWER RESEARCH|CTC|OLD MISSION|CUBIST|"
                   r"SG AMERICAS|BNP PARIBAS ARBITRAGE|GOLDMAN SACHS & CO|MORGAN STANLEY & CO|BARCLAYS CAPITAL|UBS SECURITIES|"
                   r"BOFA SECURITIES|CITIGROUP GLOBAL MARKETS|RBC CAPITAL MARKETS|SCOTIA CAPITAL|CANTOR|CLEAR STREET|GOLDENTREE|"
                   r"MARQUETTE|TWO SIGMA SECURITIES|MAVEN SECURITIES|QUANTLAB|HRT)\b", re.I)
SEG = {"conquest": "Conquest", "winback": "Win back", "expand": "Expand", "loyal": "Loyal",
       "buying": "Buying", "holding": "Holding", "selling": "Selling", "seed": "Issuer / seed"}
OPP = {"conquest", "winback", "expand", "buying"}


# ----------------------------------------------------------------------------- formatting
def usd(v):
    if v is None:
        return "–"
    a = abs(v)
    for d, u in ((1e12, "T"), (1e9, "B"), (1e6, "M"), (1e3, "K")):
        if a >= d:
            return f"{'-' if v < 0 else ''}${a / d:.{2 if d >= 1e9 else 1 if d == 1e6 else 0}f}{u}"
    return f"{'-' if v < 0 else ''}${a:,.0f}"


def signed_usd(v):
    return "–" if v is None else ("+" if v > 0 else "−" if v < 0 else "") + usd(abs(v))


def num(v):
    return "–" if v is None else f"{v:+,}" if isinstance(v, int) and v != 0 else f"{v:,}"


def title(s):
    s = re.sub(r"\b([a-z])", lambda m: m.group(1).upper(), (s or "").lower())
    return re.sub(r"\b(Llc|Lp|Llp|Inc|Co|Ag|Plc|Na|Usa|Us|Etf|Ii|Iii)\b", lambda m: m.group(1).upper(), s)


def md_name(s):
    return title(s).replace("|", "/")


# ----------------------------------------------------------------------------- data
class Site:
    def __init__(self, base):
        self.base = base.rstrip("/")
        self.s = requests.Session()
        self._etf = {}
        self.index = self.get("data/index.json")
        self.etfs = {e["t"]: e for e in self.index["etfs"]}
        self._filers = None

    def get(self, path):
        r = self.s.get(f"{self.base}/{path}", timeout=60)
        r.raise_for_status()
        return r.json()

    def etf(self, t):
        if t not in self._etf:
            self._etf[t] = self.get(f"data/etf/{t.replace('/', '_')}.json")
        return self._etf[t]

    def filers(self):
        if self._filers is None:
            self._filers = {f[0]: f[3] for f in self.get("data/filers.json")}
        return self._filers

    def tk(self, t):
        e = self.etfs.get(t)
        return "no-ticker fund" if e and e.get("nt") else t

    def link(self, h):
        return f"{self.base}/{h}"


# ----------------------------------------------------------------------------- compare
def compare_report(site: Site, spec: dict) -> str:
    ts = [t for t in spec["t"] if t in site.etfs]
    P = site.index["periods"]
    j = len(P) - 1
    files = [site.etf(t) for t in ts]
    tot = [sum(d["totals"][i]["value"] for d in files) for i in range(len(P))]
    lines = [f"| Fund | 13F holders | Δ holders | New / exited | Value held | Share of group | Δ share | Net 13F buying |", "|---|---|---|---|---|---|---|---|"]
    holders = {}
    for k, d in enumerate(files):
        for cik, name, sh in d["holders"]:
            holders.setdefault(cik, {"name": name, "sh": [None] * len(ts)})["sh"][k] = sh
    new_rows, exit_rows, flows = [], [], [0.0] * len(ts)
    for k, d in enumerate(files):
        T, Tp = d["totals"][j], d["totals"][j - 1] if j > 0 else None
        nw = ex = 0
        buy = 0.0
        pxj = d["px"][j] or 0
        for cik, h in holders.items():
            sh = h["sh"][k]
            if not sh:
                continue
            a, b = sh[j - 1] if j > 0 else None, sh[j]
            if b and b > 0 and not (a and a > 0) and j > 0:
                nw += 1
                new_rows.append((b * pxj, h["name"], ts[k]))
            if a and a > 0 and b == 0:
                ex += 1
                exit_rows.append((a * pxj, h["name"], ts[k]))
            if a is not None and b is not None:
                buy += (b - a) * pxj
        flows[k] = buy
        share = T["value"] / tot[j] * 100 if tot[j] else 0
        pshare = Tp["value"] / tot[j - 1] * 100 if Tp and tot[j - 1] else None
        lines.append(f"| **{site.tk(ts[k])}** {d['name']} | {T['holders']:,} | {num(T['holders'] - Tp['holders']) if Tp else '–'} | +{nw} / −{ex} | "
                     f"{usd(T['value'])} | {share:.1f}% | {'–' if pshare is None else f'{share - pshare:+.1f} pp'} | {signed_usd(buy) if j > 0 else '–'} |")
    out = [f"### Head to head · {P[j]} vs {P[j - 1] if j > 0 else '—'}", "", *lines, ""]
    if new_rows:
        out += ["**Biggest new holders**", ""] + [f"- {md_name(n)} → {site.tk(t)} ({usd(v)})" for v, n, t in sorted(new_rows, reverse=True)[:6]] + [""]
    if exit_rows:
        out += ["**Biggest exits**", ""] + [f"- {md_name(n)} sold out of {site.tk(t)} ({usd(v)})" for v, n, t in sorted(exit_rows, reverse=True)[:6]] + [""]
    g = [(r, site.tk(t)) for t, d in zip(ts, files) for r in d.get("g13", []) if not r.get("below") and r.get("role") != "issuer"]
    if g:
        out += ["**5%+ holders (Schedule 13G)**", ""] + [f"- {md_name(r['f'])}: {r['pct']:.1f}% of {t} (filed {r['d']})" for r, t in sorted(g, key=lambda x: -(x[0]['pct'] or 0))[:8]] + [""]
    return "\n".join(out)


# ----------------------------------------------------------------------------- prospects (mirrors the site's scoring)
def score_prospects(site: Site, spec: dict, j: int):
    P = site.index["periods"]
    nP, latest = len(P), j == len(P) - 1
    mine = spec.get("mine") if spec.get("mine") in site.etfs else ""
    ts = [t for t in spec["t"] if t in site.etfs and t != mine]
    W = {"size": 45, "mom": 25, "focus": 20, "breadth": 10, **(spec.get("w") or {})}
    hide_mm = spec.get("mm", True)
    files = [site.etf(t) for t in ts]
    own = site.etf(mine) if mine else None
    wallet = site.filers() if latest else {}
    M = {}

    def rec(cik, name):
        return M.setdefault(cik, {"cik": cik, "name": name, "comp": [[None] * nP for _ in ts], "own": [None] * nP})

    for k, d in enumerate(files):
        for cik, name, sh in d["holders"]:
            rec(cik, name)["comp"][k] = sh
    if own:
        for cik, name, sh in own["holders"]:
            rec(cik, name)["own"] = sh
    g13 = {}
    for d, t in [*zip(files, ts), *([(own, mine)] if own else [])]:
        for r in d.get("g13", []):
            if not r.get("below"):
                g13.setdefault(r.get("cik") or r["f"], []).append({**r, "tk": t})
    if latest:
        for key, lst in g13.items():
            if key in M:
                continue
            r0 = rec(key, lst[0]["f"])
            r0["only13g"] = True
            for g in lst:
                if g["tk"] in ts and g.get("sh"):
                    r0["comp"][ts.index(g["tk"])][j] = g["sh"]
                elif g["tk"] == mine and g.get("sh"):
                    r0["own"][j] = g["sh"]
    rows = []
    for r in M.values():
        vals = [(r["comp"][k][j] or 0) * (files[k]["px"][j] or 0) for k in range(len(ts))]
        comp_v = sum(vals)
        own_v = (r["own"][j] or 0) * (own["px"][j] or 0) if own else 0
        if comp_v <= 0 and not (own and own_v > 0):
            continue
        buy, prev_v = 0.0, 0.0
        if j > 0:
            for k in range(len(ts)):
                a, b = r["comp"][k][j - 1], r["comp"][k][j]
                if a is not None and b is not None:
                    buy += (b - a) * (files[k]["px"][j] or 0)
                prev_v += (a or 0) * (files[k]["px"][j] or 0)
        own_buy = (r["own"][j] - r["own"][j - 1]) * (own["px"][j] or 0) if own and j > 0 and r["own"][j] is not None and r["own"][j - 1] is not None else 0
        held = sum(1 for v in vals if v > 0)
        ever_own = any((v or 0) > 0 for v in r["own"][:j]) if own else False
        if own:
            seg = "loyal" if comp_v <= 0 else ("expand" if own_v < comp_v else "loyal") if own_v > 0 else "winback" if ever_own else "conquest"
        else:
            seg = "buying" if j > 0 and buy > max(1e5, 0.05 * comp_v) else "selling" if j > 0 and buy < -max(1e5, 0.05 * max(comp_v, prev_v)) else "holding"
        gl = g13.get(r["cik"], [])
        if any(g.get("role") == "issuer" for g in gl):
            seg = "seed"
        w = wallet.get(r["cik"]) if latest else None
        rows.append({"cik": r["cik"], "name": r["name"], "vals": vals, "comp": comp_v, "own": own_v, "buy": buy if j > 0 else None,
                     "own_buy": own_buy, "held": held, "seg": seg, "focus": (comp_v + own_v) / w * 100 if w else None,
                     "mm": bool(MM_RX.search(r["name"] or "")), "g13": gl, "only13g": r.get("only13g", False), "own_sh": r["own"]})
    pool = sorted(x["comp"] for x in rows if x["comp"] > 0 and not (hide_mm and x["mm"]))
    wsum = sum(W.values()) or 1
    for x in rows:
        size = min(1, bisect_left(pool, x["comp"]) / (len(pool) - 1)) if x["comp"] > 0 and len(pool) > 1 else (1 if x["comp"] > 0 else 0)
        mom = 0.5 if x["buy"] is None else 0.5 + 0.5 * max(-1, min(1, x["buy"] / max(x["comp"], 1)))
        focus = 0.5 if x["focus"] is None else min(1, x["focus"] / 10)
        breadth = (x["held"] - 1) / (len(ts) - 1) if len(ts) > 1 else 1
        sc = (W["size"] * size + W["mom"] * mom + W["focus"] * focus + W["breadth"] * breadth) / wsum
        if x["seg"] == "expand":
            sc *= 0.75 + 0.25 * (x["comp"] / (x["comp"] + x["own"]))
        if x["seg"] == "loyal":
            sc *= 0.5
        if x["seg"] == "selling":
            sc *= 0.7
        if x["seg"] == "seed":
            sc = 0
        x["score"] = round(max(0, min(1, sc)) * 100)
    base = [x for x in rows if not (hide_mm and x["mm"])]
    top = sorted([x for x in base if x["seg"] in OPP], key=lambda x: (-x["score"], -x["comp"]))[:10]
    return ts, mine, files, own, base, top


def prospects_report(site: Site, spec: dict) -> str:
    P = site.index["periods"]
    j = len(P) - 1
    ts, mine, files, own, base, top = score_prospects(site, spec, j)
    prev_top = {x["cik"] for x in score_prospects(site, spec, j - 1)[5]} if j > 0 else set()

    def why(x):
        bits = []
        tops = sorted([(v, k) for k, v in enumerate(x["vals"]) if v > 0], reverse=True)[:2]
        if tops:
            bits.append(" + ".join(f"{usd(v)} in {site.tk(ts[k])}" for v, k in tops))
        if x["buy"] is not None and abs(x["buy"]) >= 5e4:
            bits.append(f"{'added' if x['buy'] > 0 else 'cut'} {usd(abs(x['buy']))} last quarter")
        if x["focus"] is not None and x["focus"] >= 0.5:
            bits.append(f"{x['focus']:.1f}% of its ETF holdings in this theme")
        if x["g13"]:
            bits.append(", ".join(f"owns {g['pct']:.1f}% of {site.tk(g['tk'])} (13G)" for g in x["g13"]))
        if mine:
            bits.append({"conquest": f"has never held {mine}", "winback": f"sold out of {mine}"}.get(x["seg"], f"holds {usd(x['own'])} of {mine}" if x["own"] > 0 else ""))
        return " · ".join(b for b in bits if b)

    hdr = f"### Top 10 prospects · {P[j]}" + (f" (★ new since {P[j - 1]})" if j > 0 else "")
    out = [hdr, "", "| # | Manager | Segment | Score | Why |", "|---|---|---|---|---|"]
    for i, x in enumerate(top, 1):
        star = " ★" if j > 0 and x["cik"] not in prev_top else ""
        out.append(f"| {i} | {md_name(x['name'])}{star}{' (13G only)' if x['only13g'] else ''} | {SEG[x['seg']]} | {x['score']} | {why(x)} |")
    counts = {}
    for x in base:
        counts[x["seg"]] = counts.get(x["seg"], 0) + 1
    out += ["", "Segments: " + " · ".join(f"{SEG[k]} {v:,}" for k, v in sorted(counts.items(), key=lambda kv: -kv[1])), ""]
    if own and j > 0:
        pxj = own["px"][j] or 0
        lost = []
        gained = []
        for x in base:
            a, b = (x["own_sh"][j - 1] if j > 0 else None), x["own_sh"][j]
            if a and a > 0 and b is not None and b < a:
                lost.append(((a - b) * pxj, x["name"], "sold out" if b == 0 else f"cut {100 * (a - b) / a:.0f}%"))
            if b and b > 0 and not (a and a > 0) and a is not None:
                gained.append((b * pxj, x["name"]))
        if lost:
            out += [f"**Churn watch: biggest reductions in {mine}**", ""] + [f"- {md_name(n)}: {what} ({usd(v)})" for v, n, what in sorted(lost, reverse=True)[:6]] + [""]
        if gained:
            out += [f"**New holders of {mine}**", ""] + [f"- {md_name(n)} ({usd(v)})" for v, n in sorted(gained, reverse=True)[:6]] + [""]
    return "\n".join(out)


# ----------------------------------------------------------------------------- book (My funds dashboard)
def book_report(site: Site, spec: dict) -> str:
    P = site.index["periods"]
    j = len(P) - 1
    funds = [f for f in spec.get("funds", []) if f.get("mine") in site.etfs]
    out = [f"### Your funds · {P[j]} vs {P[j - 1] if j > 0 else '—'}", "",
           "| Fund | 13F holders | Δ holders | Value held | Net 13F buying | Share of set | Δ share | Opportunities | Top prospect |",
           "|---|---|---|---|---|---|---|---|---|"]
    best, churn, wins = {}, [], []
    tot_v = tot_buy = 0.0
    for f in funds:
        comps = [t for t in f.get("t", []) if t in site.etfs and t != f["mine"]]
        if not comps:
            continue
        own = site.etf(f["mine"])
        cf = [site.etf(t) for t in comps]
        T, Tp = own["totals"][j], own["totals"][j - 1] if j > 0 else None
        set_v = lambda i: own["totals"][i]["value"] + sum(d["totals"][i]["value"] for d in cf)  # noqa: E731
        share = own["totals"][j]["value"] / set_v(j) * 100 if set_v(j) else 0
        pshare = own["totals"][j - 1]["value"] / set_v(j - 1) * 100 if j > 0 and set_v(j - 1) else None
        buy, px = 0.0, own["px"][j] or 0
        for cik, name, sh in own["holders"]:
            a, b = (sh[j - 1] if j > 0 else None), sh[j]
            if a is not None and b is not None:
                buy += (b - a) * px
            if a and a > 0 and b is not None and b < a:
                churn.append(((a - b) * px, name, f["mine"], "sold out" if b == 0 else f"cut {100 * (a - b) / a:.0f}%"))
            if b and b > 0 and a == 0:
                wins.append((b * px, name, f["mine"]))
        tot_v += T["value"]
        tot_buy += buy
        _, _, _, _, base, top = score_prospects(site, {"type": "prospects", "mine": f["mine"], "t": comps, "w": spec.get("w")}, j)
        opp = [x for x in base if x["seg"] in OPP]
        for x in opp:
            if x["cik"] not in best or x["score"] > best[x["cik"]][0]["score"]:
                best[x["cik"]] = (x, f["mine"])
        t0 = top[0] if top else None
        out.append(f"| **{site.tk(f['mine'])}** vs {', '.join(site.tk(t) for t in comps[:4])}{'…' if len(comps) > 4 else ''} | {T['holders']:,} | "
                   f"{num(T['holders'] - Tp['holders']) if Tp else '–'} | {usd(T['value'])} | {signed_usd(buy) if j > 0 else '–'} | {share:.1f}% | "
                   f"{'–' if pshare is None else f'{share - pshare:+.1f} pp'} | {len(opp):,} | {md_name(t0['name']) + f' ({t0["score"]})' if t0 else '–'} |")
    out += ["", f"**Total:** {usd(tot_v)} held by 13F filers · net 13F buying {signed_usd(tot_buy) if j > 0 else '–'}", ""]
    if best:
        out += ["**Top prospects across your book** (each manager under the fund it scores highest for)", "",
                "| # | Manager | Pitch | Segment | Score |", "|---|---|---|---|---|"]
        for i, (x, fund) in enumerate(sorted(best.values(), key=lambda v: (-v[0]["score"], -v[0]["comp"]))[:12], 1):
            out.append(f"| {i} | {md_name(x['name'])} | {site.tk(fund)} | {SEG[x['seg']]} | {x['score']} |")
        out.append("")
    if churn:
        out += ["**Churn watch**", ""] + [f"- {md_name(n)}: {what} of {site.tk(t)} ({usd(v)})" for v, n, t, what in sorted(churn, reverse=True)[:8]] + [""]
    if wins:
        out += ["**New holders of your funds**", ""] + [f"- {md_name(n)} → {site.tk(t)} ({usd(v)})" for v, n, t in sorted(wins, reverse=True)[:8]] + [""]
    return "\n".join(out)


# ----------------------------------------------------------------------------- GitHub
class GH:
    def __init__(self, repo):
        self.repo = repo
        self.s = requests.Session()
        self.s.headers.update({"Authorization": f"Bearer {os.environ['GH_TOKEN']}", "Accept": "application/vnd.github+json"})

    def api(self, method, path, **kw):
        r = self.s.request(method, f"https://api.github.com/repos/{self.repo}/{path}", timeout=60, **kw)
        r.raise_for_status()
        return r.json() if r.text else None

    def paged(self, path):
        out, page = [], 1
        while True:
            chunk = self.api("GET", f"{path}{'&' if '?' in path else '?'}per_page=100&page={page}")
            out += chunk
            if len(chunk) < 100:
                return out
            page += 1


def parse_spec(body: str):
    m = re.search(r"```json\s*(\{.*?\})\s*```", body or "", re.S)
    if not m:
        return None
    try:
        spec = json.loads(m.group(1))
    except json.JSONDecodeError:
        return None
    if spec.get("type") == "book":
        return spec if spec.get("funds") else None
    return spec if spec.get("type") in ("compare", "prospects") and spec.get("t") else None


def report(site: Site, spec: dict, kind: str) -> str:
    P = site.index["periods"]
    body = {"compare": compare_report, "prospects": prospects_report, "book": book_report}[spec["type"]](site, spec)
    h = "#/book" if spec["type"] == "book" else ("#/compare?t=" + ",".join(spec["t"])) if spec["type"] == "compare" else \
        ("#/prospects?" + (f"mine={spec['mine']}&" if spec.get("mine") else "") + "t=" + ",".join(spec["t"]))
    lead = {"snapshot": f"✅ **Alert is on.** Here's the current snapshot (13F data through **{P[-1]}**). You'll get a new report here each time a new quarter is published.",
            "quarter": f"📬 **New 13F quarter: {P[-1]}.** Here's what changed for **{spec.get('name', 'this screen')}**."}[kind]
    return f"{lead}\n\n{body}\n[Open this screen on the site]({site.link(h)}) · 13F data lags quarter end by up to 45 days.\n\n<!-- etf13f-report:{P[-1]} -->"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--site", required=True)
    ap.add_argument("--repo")
    ap.add_argument("--issue", type=int)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--dry")
    a = ap.parse_args()
    site = Site(a.site)
    latest = site.index["periods"][-1]
    if a.dry:
        print(report(site, json.loads(a.dry), "quarter"))
        return
    gh = GH(a.repo)
    try:
        gh.api("POST", "labels", json={"name": "alert", "color": "fbca04", "description": "Quarterly ETF 13F alert"})
    except requests.HTTPError:
        pass  # already exists
    issues = [i for i in gh.paged("issues?state=open") if "pull_request" not in i and MARK in (i.get("body") or "")]
    if a.issue:
        issues = [i for i in issues if i["number"] == a.issue]
    print(f"{len(issues)} open alert issue(s); latest quarter {latest}", file=sys.stderr)
    for iss in issues:
        spec = parse_spec(iss["body"])
        if not spec:
            continue
        comments = gh.paged(f"issues/{iss['number']}/comments")
        done = {m for c in comments for m in re.findall(r"etf13f-report:(\d{4}Q\d)", c.get("body") or "")}
        if latest in done and not a.force:
            continue
        kind = "quarter" if done else "snapshot"
        try:
            text = report(site, spec, kind)
        except Exception as e:  # noqa: BLE001
            text = f"⚠️ Couldn't build this report: `{e}`. Check that the funds in the screen still exist on the site.\n\n<!-- etf13f-report:{latest} -->"
        gh.api("POST", f"issues/{iss['number']}/comments", json={"body": text})
        print(f"  #{iss['number']} {spec.get('name')}: posted {kind} report", file=sys.stderr)


if __name__ == "__main__":
    main()

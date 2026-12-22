# ETF 13F Holders

**Live site:** https://cmaccas.github.io/etf-13f-holders/

Search any US-listed ETF and see which institutions hold it according to SEC Form 13F
filings, along with how those holdings changed from quarter to quarter. You can also click
any manager to see every ETF it holds.

- **Data:** [SEC Form 13F data sets](https://www.sec.gov/dera/data/form-13f), the bulk,
  flattened version of every 13F-HR filing, published quarterly.
- **ETF identification:** [OpenFIGI](https://www.openfigi.com/api) (free, from Bloomberg)
  maps each CUSIP to a ticker and instrument type.
- **Site:** a static page on GitHub Pages (`site/`) with no backend.
- **Updates:** a GitHub Action checks SEC for new data sets, rebuilds and redeploys.

## How it works

13F filings are filed by **institutional managers** and list holdings by CUSIP, with no ticker
and nothing marking a security as an ETF. For each SEC data set, `scripts/pipeline.py fetch`:

1. **Pass 1** collects every distinct CUSIP (about 27,000 per quarter) and looks up the new
   ones in OpenFIGI, restricted to US listings. Results are cached in `figi_cache.csv`, so
   each CUSIP is looked up only once.
2. A CUSIP is treated as an **ETF** if OpenFIGI labels it `ETP`. That covers ETFs, including
   commodity and bitcoin trusts such as GLD and IBIT, and leveraged/inverse funds. ETNs are
   excluded by name, and closed-end funds and mutual funds are excluded by type.
3. **Missing from OpenFIGI:** some US ETFs (notably many Dimensional funds) aren't in OpenFIGI's
   CUSIP index. These are recognised from the issuer and class text filers report (e.g.
   "DIMENSIONAL ETF TRUST", or "ETF" in the class), and a ticker is looked up with OpenFIGI's
   name search. A ticker is accepted only on an exact name match or a single candidate whose
   name starts with the query. Searches run on a time budget and are cached; funds without a
   ticker yet appear on the site by CUSIP, marked "no ticker".
4. **Pass 2** keeps only the ETF rows. Matching uses the first 8 characters of the CUSIP (the
   9th is a check digit), so typos in the check digit still match.

`scripts/pipeline.py build` then:

- Resolves **amendments** for each manager and quarter: the latest 13F-HR or restatement is
  the base, plus any later new-holdings amendments.
- Sums each manager's shares in each ETF, excluding options rows and principal (PRN) amounts.
- Sets **one price per ETF per quarter**: the median of reported value ÷ shares across filers.
  Values on the site are shares × that price, which keeps the data small and corrects filers
  who reported VALUE in the wrong units.
- Writes `site/data/index.json`, one file per ETF (`etf/<TICKER>.json`) and one file per manager
  (`filer/<CIK>.json`).

Issuer and asset class are inferred from fund names (`scripts/classify.py`) and are approximate.

### Compare page (`#/compare`)

Build a group of up to 8 ETFs, a fund plus its competitors. You can add funds by search,
from name-based competitor suggestions, or from presets (S&P 500, spot bitcoin, gold and so
on). The group is encoded in the URL (`#/compare?t=IVV,SPY,VOO&n=S%26P%20500`), so links are
shareable, and named groups can be saved in the browser. For the selected quarter the page shows:

- **Head to head:** holders, new and exited holders, value held, share of the group's 13F value,
  and net 13F buying (change in shares × that quarter's price, so market moves are excluded).
- **Share of the group's value** and **holder counts** over time.
- **Holder overlap:** for each fund, the share of its holders that also hold each other fund.
- **Money moving between funds:** for managers who cut one fund and added another in the same
  quarter, each manager's moved amount is split across the funds it added.
- **Manager × fund table** with filters (hold 2+, hold just one, switchers) and CSV export.

### Prospects tab (`#/prospects?mine=GUNR&t=GNR`)

Finds managers who could buy your fund, based on who holds its competitors. Leave "your fund"
empty to size up a **new launch** against comparable funds.

- **Segments.** With your fund set: *Conquest* (holds competitors, never held yours), *Win back*
  (held yours before, now only competitors), *Expand* (holds both, more in competitors) and
  *Loyal*. In launch mode: *Buying*, *Holding* and *Selling* (net change last quarter).
- **Score (0–100).** A weighted mix of *size* (percentile of competitor holdings within the
  group), *momentum* (net buying last quarter relative to the position), *theme focus* (share of
  the manager's ETF holdings in these funds, latest quarter) and *breadth* (how many of the
  funds it holds). Weights are adjustable. Expand prospects score higher the bigger the gap;
  Loyal holders are halved and sellers marked down. Every manager gets a plain-English reason.
- **Top 10 prospects** as cards, plus the full ranked table and CSV. Opportunities are tinted.
- **★ Star firms** to keep them as your own prospects (saved in the browser, highlighted in
  their own color everywhere, CSV export).
- **Market makers and trading desks** (Jane Street, Citadel, Susquehanna and others) hold ETFs as
  inventory and are hidden by default.

### Issuers tab (`#/issuers`, `#/issuer/<slug>`)

Lists every issuer with its funds, 13F holders, value held and share of 13F ETF value. An
issuer's page shows value and holder trends, its funds, and every manager holding any of
them. For each manager you see the value held, net buying (change in shares × that quarter's
price), the number of funds held, and the share of the manager's total ETF holdings that sits
with this issuer. Filters cover new, added, reduced and exited managers. Expanding a manager
loads its own file and shows which of the issuer's funds it holds.

The build writes one compact `issuer/<slug>.json` per issuer (about 2 MB for iShares) plus
`issuers.json`. Issuers come from the fund name (including OpenFIGI's abbreviations such as
"Vngrd" or "Ishrs"). If the name doesn't identify one, the build falls back to the trust name
filers report (e.g. "ISHARES TR"). White-label trusts such as Tidal or ETF Series Solutions
are never used as the issuer, so those funds stay in "Other" (about 1% of value).

### My funds dashboard (`#/book`)

Upload an Excel (.xlsx) or CSV of your ETFs and their competitors, or paste two columns. One
row per pair (*My ETF | Competitor*) and one row per fund with competitors across columns both
work, an optional *Group* column groups your funds, and tickers like "GUNR US Equity", "$gunr"
or "IVV, VOO" in one cell are understood. Unknown tickers are listed. The file is parsed in the
browser by a small built-in .xlsx reader (no external library, nothing uploaded), and the book is
stored in the browser. The dashboard shows:

- **Headline numbers:** your funds' 13F value, managers holding any of them, net 13F buying, and
  your share of the competitive set (your funds vs the unique set of competitors), with trends.
- **A per-fund table, grouped:** holders, value, net buying vs competitors' net buying, share of
  the set and its change, number of opportunities, top prospect and churn, with links into each
  fund's Prospects and Compare views.
- **Book-wide lists:** top prospects (each manager once, under the fund it scores highest for,
  using the same scoring as the Prospects tab), a churn watch and new holders.
- **🔔 One alert for the whole book.** Its quarterly report covers per-fund changes, top prospects,
  churn and wins. Plus CSV export.

### Saved screens and quarterly alerts (`#/saved`)

Compare groups and prospect screens can be saved by name, including prospect weights and the
market-maker filter, which also travel in the URL. Saved screens live in the browser, with
JSON export/import. The **Saved** tab lists them and marks any you haven't opened since a newer
quarter arrived.

**Alerts** run on GitHub in the private repo `cmaccas/etf-13f-alerts`. "🔔 Alert me each
quarter" opens a pre-filled issue there containing the screen as JSON. Once you submit it, that
repo's Action (`scripts/alerts.py` from this repo, reading the public site data) posts a snapshot.
It checks daily, and when a new 13F quarter appears it posts a report: head-to-head changes, new
holders, exits and 5%+ holders for compare groups; the new top 10 (★ = new), churn in your fund
and new holders for prospect screens. GitHub notifies the issue author by email and in its mobile
app. Closing the issue stops the alert. Reports use the same scoring as the site.

### Schedule 13G (5%+ holders)

`scripts/g13.py` collects Schedule 13D/13G filings on ETF trusts. They have been filed as
structured XML since Dec 18 2024. Tickers map to trust CIKs via SEC's ticker files; the
collector scans EDGAR's quarterly master indexes and parses each new filing's XML once. Results
are cached in `13g.json` on the data release, and each run fetches only new filings. The build
keeps each filer's latest 13G per fund (matched by CUSIP) and flags the fund's own
issuer/affiliate as **issuer / seed**. Holders whose latest filing is under 5% are shown as
"fell below 5%". On the site:

- **ETF pages:** a "5%+ holders" panel (% of fund, shares, filed date, link to the filing), and a
  "5%+" badge on matching 13F holders.
- **Manager pages:** the manager's 5%+ positions.
- **Prospects:** 5%+ badges. Issuer/seed holders get their own segment and a score of 0. 13G
  filers that don't match a 13F holder are added as "13G only" candidates.

### Sub-managers

13F filings tag positions to "other included managers" (about 39% of ETF rows). The pipeline
keeps those tags (`OTHERMANAGER` and the `OTHERMANAGER2` names) and, for the latest quarter,
writes each manager's ETF positions split by sub-manager. Manager pages show a "By sub-manager"
table, and expanding a holder on an ETF page shows "Held through …".

### Data notes

- **"Exited" vs "Not filed yet":** a holder is *Exited* only if it filed a 13F for the quarter
  without listing the ETF. If it hasn't filed for the quarter at all (13Fs are due 45 days after
  quarter end), it shows as *Not filed yet*.
- A quarter appears only once at least 60% as many managers have filed for it as for the
  busiest quarter.
- 13F only covers managers with at least $100M in 13(f) securities, so retail and smaller
  holders aren't included.

## Where the data lives

Raw SEC extracts, the manifest and the OpenFIGI cache are stored as assets on the **`data`
GitHub Release**, not in git. Each workflow run downloads them, processes any new SEC data
sets, uploads whatever changed (even if a later step fails), builds the site JSON and deploys
it to Pages. Generated site data exists only in the deployed site.

## Setup

1. **Settings → Pages → Source: GitHub Actions.**
2. **Settings → Secrets and variables → Actions → Secrets:**
   - `SEC_USER_AGENT` = `Your Name your@email.com`. SEC's
     [fair-access policy](https://www.sec.gov/os/webmaster-faq#developers) requires a contact.
   - `OPENFIGI_API_KEY`: free from openfigi.com. Without it, lookups run about 10× slower.
3. **Actions → Update 13F data → Run workflow.**

For more history, run the workflow with an earlier `start` date. Data sets go back to 2013.
After changing the ETF selection rule in `pipeline.py`, bump `RULE` so every data set is
reprocessed.

## Other workflows

- **Explore ETF universe:** maps one data set and reports how OpenFIGI labels securities and
  how many 13F rows each label covers. Useful when tuning the ETF rule.
- **Find a CUSIP:** searches a data set by name.
- **Measure 13D/13G coverage:** one-off count of ETFs with Schedule 13D/13G filings, plus 13F sub-manager usage.

`etfs.csv` and `scripts/etf_pool.csv` now only supply nicer display names for well-known
tickers. The original 55 ETFs were a seeded random sample (seed 13) from the pool.

## Run locally

```bash
pip install -r requirements.txt
export SEC_USER_AGENT="Your Name you@example.com" OPENFIGI_API_KEY=...
python scripts/pipeline.py fetch --start 2026-03-01 --max 1
python scripts/pipeline.py build
cd site && python -m http.server 8000
```

To test offline, use synthetic data at universe scale:
`python tests/scale_sample.py /tmp/s data/raw/figi_cache.csv`, then
`python scripts/pipeline.py fetch --local /tmp/s/*.zip --search-minutes 0` and `build`.

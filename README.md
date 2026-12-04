# ETF 13F Holders

Search an ETF and see which institutions hold it, according to SEC Form 13F filings,
along with how those holdings changed from quarter to quarter.

- **Data:** [SEC Form 13F data sets](https://www.sec.gov/dera/data/form-13f), the bulk,
  flattened version of every 13F-HR filing, published quarterly.
- **Site:** a static page on GitHub Pages (`site/`) with no backend.
- **Updates:** a GitHub Action checks SEC for new data sets, rebuilds the data, commits it
  and redeploys the site.

## How it works

13F filings are filed by **institutional managers** and list the securities they hold by CUSIP.
To find an ETF's holders, the pipeline runs that lookup in reverse:

1. `scripts/pipeline.py fetch` downloads each SEC data-set zip (300–600 MB) and keeps only
   the `INFOTABLE` rows whose CUSIP matches an ETF in `etfs.csv`. It also keeps a light list of
   every 13F-HR filing. Results go to `data/raw/` and stay small (a few MB per year).
2. `scripts/pipeline.py build` merges every data set and resolves amendments for each manager
   and quarter. The base filing is the latest 13F-HR or 13F-HR/A *restatement*; any later
   *new holdings* amendments are added on top. The step then sums each manager's rows for the
   ETF and writes `site/data/index.json` plus one `site/data/etf/<TICKER>.json` per ETF.
3. The site shows the latest quarter by default. You can pick an earlier quarter, filter by
   **New / Added / Reduced / Exited**, expand any holder to see its share count by quarter,
   and download a CSV.

### Data notes

- **"Exited" vs "Not filed yet":** a holder is marked *Exited* only if it filed a 13F for the
  quarter without listing the ETF. If it hasn't filed for the quarter at all (13Fs are due
  45 days after quarter end), it shows as *Not filed yet*.
- Options rows (puts and calls) are excluded. Share counts are `SSHPRNAMT` where the type is `SH`.
- `VALUE` was reported in thousands of dollars before EDGAR release 22.4.1 (January 3, 2023)
  and in dollars after. The pipeline converts both to dollars.
- A quarter appears only once at least 60% as many managers have filed for it as for the
  busiest quarter, so a partly filed quarter isn't shown as if it were complete.
- 13F only covers managers with at least $100M in 13(f) securities, so retail and
  smaller holders are not included.

## Setup (one time)

1. Push this folder to a new GitHub repo, using `main` as the branch.
2. **Settings → Pages → Build and deployment → Source: GitHub Actions.**
3. **Settings → Secrets and variables → Actions → Secrets → New repository secret:**
   `SEC_USER_AGENT` = `Your Name your@email.com`.
   SEC's [fair-access policy](https://www.sec.gov/os/webmaster-faq#developers) requires a
   contact in the User-Agent.
4. **Actions → Update 13F data → Run workflow.** The first run downloads about 9 data sets
   (2024Q2 onward) and takes roughly 20–40 minutes. Your site then goes live at
   `https://<you>.github.io/<repo>/`.

For more history, run the workflow with an earlier `start` date. Data sets go back to 2013.

## Changing the ETF list

`etfs.csv` holds the 55 ETFs (`ticker,name,cusip`). They were picked at random (seed 13) from
the 84-fund pool in `scripts/etf_pool.csv`. To add or swap a fund:

1. Find its CUSIP. If you don't know it, run **Actions → Find a CUSIP** with words from
   its name (for example `SPDR GOLD`). The job summary lists matching CUSIPs and how often each
   is reported.
2. Edit `etfs.csv` and push. The update workflow notices that the CUSIP list changed and
   reprocesses every data set.

After each build, `site/data/validation.json` lists, for every CUSIP, the issuer names filers
actually reported and the row count. A CUSIP with zero rows, or with an unexpected name,
should be corrected.

## Run locally

```bash
pip install -r requirements.txt
export SEC_USER_AGENT="Your Name you@example.com"
python scripts/pipeline.py fetch --start 2025-06-01 --max 2   # downloads 2 data sets
python scripts/pipeline.py build
cd site && python -m http.server 8000                         # open http://localhost:8000
```

To test offline, `python tests/make_sample.py /tmp/sample` writes **synthetic** zips in SEC's
format. Load them with `python scripts/pipeline.py fetch --local /tmp/sample/*.zip`.

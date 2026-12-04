#!/usr/bin/env python3
"""Generate synthetic zips in the SEC Form 13F data-set layout (tab-separated
SUBMISSION / COVERPAGE / INFOTABLE tables) so the pipeline can be tested
offline. Not real data."""
import csv
import io
import random
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
etfs = list(csv.DictReader(open(ROOT / "etfs.csv")))
rng = random.Random(7)
FIRMS = ["Vanguard Group Inc", "BlackRock Inc.", "State Street Corp", "Morgan Stanley", "JPMorgan Chase & Co",
         "Wells Fargo & Company/MN", "LPL Financial LLC", "Raymond James Financial Inc", "Ameriprise Financial Inc",
         "UBS Group AG", "Bank of America Corp /DE/", "Goldman Sachs Group Inc", "Envestnet Asset Management Inc",
         "Edward Jones (Jones Financial Cos)", "Northern Trust Corp", "Charles Schwab Investment Management",
         "Citadel Advisors LLC", "Susquehanna International Group, LLP", "Jane Street Group, LLC",
         "Two Sigma Investments, LP", "Commonwealth Equity Services, LLC", "Cetera Advisors LLC",
         "Fidelity Management & Research", "Geode Capital Management, LLC", "Mariner, LLC", "Creative Planning",
         "Wealth Enhancement Group, LLC", "Captrust Financial Advisors", "Kestra Advisory Services, LLC",
         "Osaic Holdings, Inc."]
FIRMS += [f"{w} {s}" for w in ["Harbor", "Summit", "Cedar", "Beacon", "Granite", "Riverbend", "Oakmont", "Pinnacle",
                               "Lighthouse", "Meridian", "Bluestone", "Copper Ridge", "Evergreen", "Northstar"]
          for s in ["Wealth Partners", "Capital Advisors LLC", "Financial Group", "Asset Management"]]
filers = [(str(1000000 + i * 37), n) for i, n in enumerate(FIRMS)]
base_pos = {(c, e["cusip"]): rng.lognormvariate(10, 2) for c, _ in filers for e in etfs if rng.random() < 0.35}

DATASETS = [("01jun2025-31aug2025", "30-JUN-2025", "AUG"), ("01sep2025-30nov2025", "30-SEP-2025", "NOV"),
            ("01dec2025-28feb2026", "31-DEC-2025", "FEB"), ("01mar2026-31may2026", "31-MAR-2026", "MAY"),
            ("01jun2026-31aug2026", "30-JUN-2026", "AUG"), ("01sep2026-30nov2026", "30-SEP-2026", "NOV")]
PRICE = {e["cusip"]: rng.uniform(25, 600) for e in etfs}


def tsv(rows, cols):
    b = io.StringIO()
    b.write("\t".join(cols) + "\n")
    for r in rows:
        b.write("\t".join("" if r.get(c) is None else str(r.get(c)) for c in cols) + "\n")
    return b.getvalue()


def main(out_dir):
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    acc_n = 0
    for k, (name, period, mon) in enumerate(DATASETS):
        year = name[-4:]
        subs, cov, info = [], [], []
        for cik, firm in filers:
            if k == len(DATASETS) - 1 and cik == filers[5][0]:
                continue  # one filer hasn't filed the latest quarter yet
            acc_n += 1
            acc = f"0000{cik}-{year[2:]}-{acc_n:06d}"
            subs.append({"ACCESSION_NUMBER": acc, "FILING_DATE": f"1{k%9}-{mon}-{year}", "SUBMISSIONTYPE": "13F-HR",
                         "CIK": cik.zfill(10), "PERIODOFREPORT": period})
            cov.append({"ACCESSION_NUMBER": acc, "REPORTCALENDARORQUARTER": period, "ISAMENDMENT": "N",
                        "FILINGMANAGER_NAME": firm.upper()})
            sk = 0
            for e in etfs:
                b = base_pos.get((cik, e["cusip"]))
                if b is None:
                    if rng.random() < 0.01:  # new position
                        base_pos[(cik, e["cusip"])] = rng.lognormvariate(9, 2)
                    continue
                if rng.random() < 0.03:  # exits
                    del base_pos[(cik, e["cusip"])]
                    continue
                base_pos[(cik, e["cusip"])] = b * rng.uniform(0.85, 1.2)
                sh = int(base_pos[(cik, e["cusip"])])
                # split one position across two discretion rows, and use an 8-char CUSIP sometimes
                parts = [sh] if rng.random() < 0.8 else [sh // 2, sh - sh // 2]
                for p in parts:
                    sk += 1
                    info.append({"ACCESSION_NUMBER": acc, "INFOTABLE_SK": sk,
                                 "NAMEOFISSUER": e["name"].upper()[:30], "TITLEOFCLASS": "ETF",
                                 "CUSIP": e["cusip"][:8] if rng.random() < 0.05 else e["cusip"].lower(),
                                 "FIGI": "", "VALUE": int(p * PRICE[e["cusip"]]), "SSHPRNAMT": p,
                                 "SSHPRNAMTTYPE": "SH", "PUTCALL": "", "INVESTMENTDISCRETION": "SOLE",
                                 "OTHERMANAGER": "", "VOTING_AUTH_SOLE": p, "VOTING_AUTH_SHARED": 0, "VOTING_AUTH_NONE": 0})
                if rng.random() < 0.02:  # option row (should be excluded)
                    sk += 1
                    info.append({**info[-1], "INFOTABLE_SK": sk, "PUTCALL": "Put", "SSHPRNAMT": 10000})
            # unrelated stock
            info.append({"ACCESSION_NUMBER": acc, "INFOTABLE_SK": sk + 1, "NAMEOFISSUER": "APPLE INC",
                         "TITLEOFCLASS": "COM", "CUSIP": "037833100", "VALUE": 1000, "SSHPRNAMT": 5,
                         "SSHPRNAMTTYPE": "SH"})
        # a restatement amendment for the first filer: doubles their SPY-like top position
        cik, firm = filers[0]
        acc_n += 1
        acc = f"0000{cik}-{year[2:]}-{acc_n:06d}"
        subs.append({"ACCESSION_NUMBER": acc, "FILING_DATE": f"28-{mon}-{year}", "SUBMISSIONTYPE": "13F-HR/A",
                     "CIK": cik.zfill(10), "PERIODOFREPORT": period})
        cov.append({"ACCESSION_NUMBER": acc, "REPORTCALENDARORQUARTER": period, "ISAMENDMENT": "Y",
                    "AMENDMENTNO": 1, "AMENDMENTTYPE": "RESTATEMENT", "FILINGMANAGER_NAME": firm.upper()})
        orig = [r for r in info if r["ACCESSION_NUMBER"].startswith(f"0000{cik}-") and r["ACCESSION_NUMBER"] != acc
                and r["ACCESSION_NUMBER"] == subs[0]["ACCESSION_NUMBER"]]
        for r in orig:
            info.append({**r, "ACCESSION_NUMBER": acc})
        zp = out / f"{name}_form13f.zip"
        with zipfile.ZipFile(zp, "w", zipfile.ZIP_DEFLATED) as z:
            z.writestr("SUBMISSION.tsv", tsv(subs, ["ACCESSION_NUMBER", "FILING_DATE", "SUBMISSIONTYPE", "CIK", "PERIODOFREPORT"]))
            z.writestr("COVERPAGE.tsv", tsv(cov, ["ACCESSION_NUMBER", "REPORTCALENDARORQUARTER", "ISAMENDMENT", "AMENDMENTNO",
                                               "AMENDMENTTYPE", "CONFDENIEDEXPIRED", "DATEDENIEDEXPIRED", "DATEREPORTED",
                                               "REASONFORNONCONFIDENTIALITY", "FILINGMANAGER_NAME", "FILINGMANAGER_STREET1"]))
            z.writestr("INFOTABLE.tsv", tsv(info, ["ACCESSION_NUMBER", "INFOTABLE_SK", "NAMEOFISSUER", "TITLEOFCLASS", "CUSIP",
                                                "FIGI", "VALUE", "SSHPRNAMT", "SSHPRNAMTTYPE", "PUTCALL", "INVESTMENTDISCRETION",
                                                "OTHERMANAGER", "VOTING_AUTH_SOLE", "VOTING_AUTH_SHARED", "VOTING_AUTH_NONE"]))
        print(zp, len(subs), "filings", len(info), "rows")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "/tmp/sample13f")

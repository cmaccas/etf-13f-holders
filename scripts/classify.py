"""Name-based labels for ETFs: display name, issuer, asset class, leveraged/inverse flag.

OpenFIGI gives an abbreviated upper-case name (e.g. "ISHARES CORE S&P 500 ETF") and no
issuer or asset class, so these are keyword heuristics. They are labelled "approximate"
on the site; names can be overridden in etfs.csv / scripts/etf_pool.csv.
"""
from __future__ import annotations

import re

# (keyword at start of name or anywhere as a word, issuer label) - first match wins
ISSUERS = [
    ("ISHARES", "iShares"), ("BLACKROCK", "iShares"), ("VANGUARD", "Vanguard"),
    ("SPDR", "SPDR"), ("SELECT SECTOR", "SPDR"), ("STATE STREET", "SPDR"),
    ("INVESCO", "Invesco"), ("POWERSHARES", "Invesco"), ("SCHWAB", "Schwab"),
    ("JPMORGAN", "JPMorgan"), ("JPM ", "JPMorgan"), ("J P MORGAN", "JPMorgan"),
    ("FIRST TRUST", "First Trust"), ("FT ", "First Trust"), ("VANECK", "VanEck"),
    ("PROSHARES", "ProShares"), ("DIREXION", "Direxion"), ("WISDOMTREE", "WisdomTree"),
    ("GLOBAL X", "Global X"), ("ARK ", "ARK"), ("DIMENSIONAL", "Dimensional"),
    ("FIDELITY", "Fidelity"), ("PIMCO", "PIMCO"), ("AVANTIS", "Avantis"),
    ("JANUS", "Janus Henderson"), ("GOLDMAN", "Goldman Sachs"), ("CAPITAL GROUP", "Capital Group"),
    ("XTRACKERS", "Xtrackers"), ("FRANKLIN", "Franklin Templeton"), ("AMPLIFY", "Amplify"),
    ("ROUNDHILL", "Roundhill"), ("PACER", "Pacer"), ("NUVEEN", "Nuveen"), ("DEFIANCE", "Defiance"),
    ("YIELDMAX", "YieldMax"), ("GRANITESHARES", "GraniteShares"), ("ABRDN", "abrdn"),
    ("SPROTT", "Sprott"), ("GRAYSCALE", "Grayscale"), ("BITWISE", "Bitwise"), ("COLUMBIA", "Columbia"),
    ("HARTFORD", "Hartford"), ("JOHN HANCOCK", "John Hancock"), ("PRINCIPAL", "Principal"),
    ("AMERICAN CENTURY", "American Century"), ("T ROWE", "T. Rowe Price"), ("T. ROWE", "T. Rowe Price"),
    ("MORGAN STANLEY", "Morgan Stanley"), ("EATON VANCE", "Eaton Vance"), ("NEOS", "NEOS"),
    ("SIMPLIFY", "Simplify"), ("ALPS", "ALPS"), ("KRANESHARES", "KraneShares"), ("UNITED STATES", "USCF"),
    ("TEUCRIUM", "Teucrium"), ("INNOVATOR", "Innovator"), ("MAIN STREET", "Main Street"),
    ("THE TECHNOLOGY SELECT", "SPDR"), ("COMMUNICATION SERVICES SELECT", "SPDR"),
]

FIXED = r"\b(BOND|BD|BDS|TREAS\w*|TRSY|T-?BILLS?|BILLS?|MUNI\w*|MUN|MORTGAGE|MBS|TIPS|FLOAT\w*|LOAN\w*|HIGH YIELD|HY|CREDIT|DURATION|FIXED|INCOME BD|CORP BD|AGG\w*|SECURITIZED|CLO|ULTRA SHORT|SHORT TERM|SHRT TRM|INTERM\w*|GOVT|GOVERNMENT|TREASURY)\b"
COMMOD = r"\b(GOLD|SILVER|PLATINUM|PALLADIUM|OIL|CRUDE|NAT(URAL)? GAS|COMMOD\w*|COPPER|URANIUM|AGRICULTURE|METALS?)\b"
DIGITAL = r"\b(BITCOIN|BTC|ETHER\w*|ETH|CRYPTO\w*|SOLANA|XRP|DIGITAL ASSET\w*)\b"
CURRENCY = r"\b(CURRENCY|EURO TR|YEN|DOLLAR BULL\w*|DOLLAR BEAR\w*|USD BULL\w*)\b"
MIXED = r"\b(ALLOCATION|BALANCED|MULTI-?ASSET|TARGET|60/40|RISK PARITY)\b"
LEVERED = r"(\b[2-4]X\b|\bULTRA(PRO)?\b(?![ -]SHORT)|\bINVERSE\b|\bBEAR\b|\bBULL [23]X\b|-[123]X\b|\b(DAILY|LEVERAGED)\b)"
# words that keep a special casing when title-casing names
CASE = {"ISHARES": "iShares", "SPDR": "SPDR", "ETF": "ETF", "ETFS": "ETFs", "S&P": "S&P", "MSCI": "MSCI", "ESG": "ESG",
        "USD": "USD", "US": "US", "U.S.": "U.S.", "TIPS": "TIPS", "REIT": "REIT", "REITS": "REITs", "FTSE": "FTSE",
        "EAFE": "EAFE", "ACWI": "ACWI", "CRSP": "CRSP", "NASDAQ": "Nasdaq", "QQQ": "QQQ", "ARK": "ARK", "VANECK": "VanEck",
        "PROSHARES": "ProShares", "WISDOMTREE": "WisdomTree", "JPMORGAN": "JPMorgan", "SCHWAB": "Schwab", "DJ": "DJ",
        "II": "II", "III": "III", "IV": "IV", "AI": "AI", "EM": "EM", "MBS": "MBS", "CLO": "CLO", "BDC": "BDC",
        "NYSE": "NYSE", "AAA": "AAA", "BBB": "BBB", "ESG/": "ESG/", "GRANITESHARES": "GraniteShares", "KRANESHARES": "KraneShares",
        "YIELDMAX": "YieldMax", "XTRACKERS": "Xtrackers", "ABRDN": "abrdn", "NEOS": "NEOS", "ALPS": "ALPS", "SPY": "SPY",
        "MSCI/": "MSCI/", "UK": "UK", "EUR": "EUR", "JP": "JP", "IG": "IG", "HY": "HY", "TR": "Tr", "1-3": "1-3"}


def display_name(raw: str) -> str:
    words = re.split(r"(\s+)", raw.strip())
    out = []
    for w in words:
        u = w.upper()
        if w.isspace() or not w:
            out.append(w)
        elif u in CASE:
            out.append(CASE[u])
        elif re.fullmatch(r"[0-9].*", w):
            out.append(u if re.search(r"[0-9]X$", u) else w.lower())
        else:
            out.append("-".join(p[:1].upper() + p[1:].lower() for p in w.split("-")))
    name = "".join(out)
    return re.sub(r"S&p", "S&P", re.sub(r"\bEtf\b", "ETF", name))


def issuer(name: str) -> str:
    u = " " + name.upper() + " "
    for kw, label in ISSUERS:
        if u.startswith(" " + kw) or (" " + kw.strip() + " ") in u:
            return label
    return "Other"


def asset_class(name: str) -> str:
    u = name.upper()
    if re.search(DIGITAL, u):
        return "Digital assets"
    if re.search(COMMOD, u) and not re.search(r"\b(MINERS?|MINING|EQUITY|PRODUCERS?|EXPLORATION|STOCKS?)\b", u):
        return "Commodity"
    if re.search(CURRENCY, u):
        return "Currency"
    if re.search(MIXED, u):
        return "Multi-asset"
    if re.search(FIXED, u):
        return "Fixed income"
    return "Equity"


def leveraged(name: str) -> bool:
    return bool(re.search(LEVERED, name.upper()))

/* ETF 13F Holders — static front end. Data from data/index.json and data/etf/<TICKER>.json */
(() => {
  "use strict";
  const $ = (s, el = document) => el.querySelector(s);
  const app = $("#app"), tip = $("#tip");
  let INDEX = null, FILERS = null;
  const ETF = {};  // ticker (or CUSIP for funds without a ticker) -> index row
  const fileId = t => encodeURIComponent(t.replace(/\//g, "_"));
  const pxOf = (tk, j) => (ETF[tk] && ETF[tk].px[j]) || 0;
  const vals = (tk, sh) => sh.map((v, j) => v == null ? null : v * pxOf(tk, j));
  const shownTk = e => e && e.nt ? "no ticker" : (e ? e.t : "");
  const cache = {};

  // ---------- formatting
  const nf = new Intl.NumberFormat("en-US");
  const fmtN = n => n == null ? "–" : nf.format(Math.round(n));
  const fmtUSD = n => {
    if (n == null) return "–";
    const a = Math.abs(n);
    if (a >= 1e12) return "$" + (n / 1e12).toFixed(2) + "T";
    if (a >= 1e9) return "$" + (n / 1e9).toFixed(2) + "B";
    if (a >= 1e6) return "$" + (n / 1e6).toFixed(1) + "M";
    if (a >= 1e3) return "$" + (n / 1e3).toFixed(0) + "K";
    return "$" + nf.format(n);
  };
  const fmtShort = n => {
    const a = Math.abs(n);
    if (a >= 1e12) return (n / 1e12).toFixed(a >= 1e13 ? 0 : 1).replace(/\.0$/, "") + "T";
    if (a >= 1e9) return (n / 1e9).toFixed(a >= 1e10 ? 0 : 1) + "B";
    if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : 1) + "M";
    if (a >= 1e3) return (n / 1e3).toFixed(a >= 1e4 ? 0 : 1) + "K";
    return String(Math.round(n));
  };
  const pct = (a, b) => (b ? (a - b) / b * 100 : null);
  const fmtPct = p => p == null ? "–" : (p > 0 ? "+" : "") + p.toFixed(1) + "%";
  const cls = v => v > 0 ? "up" : v < 0 ? "down" : "";
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  // title-case first, escape last (escaping first turned "&" into "&Amp;")
  const title = s => esc(String(s ?? "").toLowerCase().replace(/\b([a-z])/g, m => m.toUpperCase())
    .replace(/\b(Llc|Lp|Llp|Inc|Co|Ag|Plc|Na|Usa|Us|Etf|Ii|Iii)\b/g, m => m.toUpperCase()));
  const edgar = cik => `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${cik}&type=13F-HR&dateb=&owner=include&count=40`;

  // ---------- 13G helpers
  const g13Url = r => `https://www.sec.gov/Archives/edgar/data/${r.tcik || r.cik}/${String(r.acc || "").replace(/-/g, "")}/`;
  const fmtPctG = v => v == null ? "–" : (v >= 10 ? v.toFixed(1) : v.toFixed(2)) + "%";
  const g13Role = r => r.role === "issuer" ? `<span class="badge g-issuer" title="The fund's own issuer or an affiliate, typically seed capital">issuer / seed</span>`
    : r.below ? `<span class="badge" title="Latest 13G reports the holder fell below 5%">fell below 5%</span>` : "";

  // ---------- saved screens (compare groups + prospect screens), stored in this browser
  const ALERT_REPO = "cmaccas/etf-13f-alerts";  // private repo whose Action posts quarterly alert reports
  const SCREENS_KEY = "etf13f.screens";
  const screenKey = sc => [sc.type, sc.mine || "", [...(sc.t || [])].sort().join(",")].join("|");
  function loadScreens() {
    let list = [];
    try { list = JSON.parse(localStorage.getItem(SCREENS_KEY) || "[]"); } catch (e) { return []; }
    try {  // one-time migration of compare groups saved before screens existed
      const old = JSON.parse(localStorage.getItem("etf13f.groups") || "[]");
      if (old.length) {
        old.forEach(g => { if (!list.some(x => x.type === "compare" && x.name === g.name)) list.push({ id: "c" + Date.now() + Math.random().toString(36).slice(2, 6), type: "compare", name: g.name, t: g.t, created: Date.now() }); });
        localStorage.setItem(SCREENS_KEY, JSON.stringify(list)); localStorage.removeItem("etf13f.groups");
      }
    } catch (e) { /* ignore */ }
    return list;
  }
  const saveScreens = list => { try { localStorage.setItem(SCREENS_KEY, JSON.stringify(list)); return true; } catch (e) { return false; } };
  function upsertScreen(sc) {
    const list = loadScreens(), k = screenKey(sc);
    const i = list.findIndex(x => x.name === sc.name || screenKey(x) === k);
    const rec = { ...(i >= 0 ? list[i] : { id: (sc.type[0]) + Date.now().toString(36), created: Date.now() }), ...sc, seen: INDEX.periods.at(-1), updated: Date.now() };
    if (i >= 0) list[i] = rec; else list.unshift(rec);
    return saveScreens(list.slice(0, 100)) ? rec : null;
  }
  function markSeen(sc) {  // opening a saved screen clears its "new quarter" badge
    const list = loadScreens(), k = screenKey(sc), latest = INDEX.periods.at(-1);
    let hit = false;
    list.forEach(x => { if (screenKey(x) === k && x.seen !== latest) { x.seen = latest; hit = true; } });
    if (hit) { saveScreens(list); updateNavBadge(); }
  }
  const screenHash = sc => sc.type === "compare" ? cmpHash(sc.t, sc.name) : prosHash(sc.mine, sc.t, sc.w, sc.mm);
  const screenDesc = sc => sc.type === "compare" ? `Compare: ${sc.t.join(", ")}` : sc.mine ? `Prospects for ${sc.mine} vs ${sc.t.join(", ")}` : `Launch prospects vs ${sc.t.join(", ")}`;
  function alertUrl(sc) {
    const site = location.origin + location.pathname;
    const spec = { v: 1, type: sc.type, name: sc.name, t: sc.t, ...(sc.mine ? { mine: sc.mine } : {}), ...(sc.w ? { w: sc.w } : {}), ...(sc.mm != null ? { mm: sc.mm } : {}) };
    const body = `**${sc.name}** · ${screenDesc(sc)}\n\nA report is posted here each time a new quarter of 13F data is published (and a snapshot right after you submit). Close this issue to stop the alert.\n\n[Open this screen on the site](${site}${screenHash(sc)})\n\n\`\`\`json\n${JSON.stringify(spec)}\n\`\`\`\n<!-- etf13f-alert -->`;
    return `https://github.com/${ALERT_REPO}/issues/new?` + new URLSearchParams({ title: `🔔 ${sc.name}`, body, labels: "alert" }).toString();
  }
  function updateNavBadge() {
    const el = document.querySelector('.nav a[href="#/saved"]');
    if (!el || !INDEX) return;
    const n = loadScreens().filter(x => x.seen && x.seen !== INDEX.periods.at(-1)).length;
    el.innerHTML = "Saved" + (n ? ` <span class="nbadge" title="${n} saved screen(s) have a newer quarter">${n}</span>` : "");
  }

  // ---------- tooltip
  function showTip(e, html) { tip.innerHTML = html; tip.hidden = false; moveTip(e); }
  function moveTip(e) {
    const r = tip.getBoundingClientRect();
    let x = e.clientX + 14, y = e.clientY + 14;
    if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 14;
    if (y + r.height > innerHeight - 8) y = e.clientY - r.height - 14;
    tip.style.left = x + "px"; tip.style.top = y + "px";
  }
  const hideTip = () => { tip.hidden = true; };

  // ---------- data
  async function getJSON(url) {
    const r = await fetch(url, { cache: "no-cache" });
    if (!r.ok) throw new Error(url + " " + r.status);
    return r.json();
  }
  const loadETF = t => cache[t] || (cache[t] = getJSON(`data/etf/${fileId(t)}.json`));

  // ---------- charts (single-series bar, one axis, hover tooltip)
  function barChart(labels, values, { fmt = fmtShort, tipFmt = fmtN, sel = -1, onPick } = {}) {
    const W = 520, H = 190, m = { l: 44, r: 8, t: 10, b: 24 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const max = Math.max(1, ...values.map(v => v || 0));
    const nice = niceMax(max), ticks = [0, nice / 2, nice];
    const bw = iw / labels.length, barW = Math.max(6, Math.min(36, bw * 0.55));
    const y = v => m.t + ih - (v / nice) * ih;
    let s = `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img">`;
    for (const t of ticks) s += `<line class="gl" x1="${m.l}" x2="${W - m.r}" y1="${y(t)}" y2="${y(t)}"/><text class="ax" x="${m.l - 6}" y="${y(t) + 4}" text-anchor="end">${fmt(t)}</text>`;
    const every = Math.ceil(labels.length / 8);
    labels.forEach((lab, i) => {
      const v = values[i] || 0, cx = m.l + bw * i + bw / 2, h = Math.max(0, m.t + ih - y(v)), r = Math.min(4, barW / 2, h);
      const x0 = cx - barW / 2, yt = y(v), yb = m.t + ih;
      const path = h > 0 ? `M${x0},${yb}V${yt + r}Q${x0},${yt} ${x0 + r},${yt}H${x0 + barW - r}Q${x0 + barW},${yt} ${x0 + barW},${yt + r}V${yb}Z` : "";
      s += `<g data-i="${i}"><rect class="hit" x="${m.l + bw * i}" y="${m.t}" width="${bw}" height="${ih}"/>${path ? `<path class="bar${i === sel ? " sel" : ""}" d="${path}"/>` : ""}</g>`;
      if (i % every === 0 || i === labels.length - 1) s += `<text class="ax" x="${cx}" y="${H - 6}" text-anchor="middle">${lab}</text>`;
    });
    s += `</svg>`;
    const div = document.createElement("div");
    div.innerHTML = s;
    div.querySelectorAll("g[data-i]").forEach(g => {
      const i = +g.dataset.i;
      g.addEventListener("mousemove", e => showTip(e, `<b>${labels[i]}</b>${tipFmt(values[i])}`));
      g.addEventListener("mouseleave", hideTip);
      if (onPick) g.addEventListener("click", () => onPick(i));
    });
    return div;
  }
  function niceMax(v) {
    const p = Math.pow(10, Math.floor(Math.log10(v))), n = v / p;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10) * p;
  }
  function spark(vals, w = 70, h = 18) {
    const max = Math.max(1, ...vals.map(v => v || 0)), bw = w / vals.length;
    return `<svg class="spark" width="${w}" height="${h}" aria-hidden="true">` + vals.map((v, i) => {
      const bh = v ? Math.max(1, (v / max) * h) : 0;
      return bh ? `<rect x="${i * bw + 1}" y="${h - bh}" width="${Math.max(2, bw - 2)}" height="${bh}" rx="1"/>` : "";
    }).join("") + `</svg>`;
  }

  // ---------- search
  const q = $("#q"), sug = $("#suggest");
  let sugIdx = -1, sugItems = [];
  function matches(text) {
    const t = text.trim().toLowerCase();
    if (!t || !INDEX) return [];
    const etfs = [];
    for (const e of INDEX.etfs) {  // INDEX.etfs is sorted by value, so ties favour bigger funds
      const tk = e.t.toLowerCase(), nm = e.n.toLowerCase();
      const score = (!e.nt && tk === t) ? 0 : (!e.nt && tk.startsWith(t)) ? 1 : nm.includes(t) ? 2 : e.c.toLowerCase().startsWith(t) ? 3 : 9;
      if (score < 9) etfs.push([score, e]);
    }
    etfs.sort((a, b) => a[0] - b[0]);
    const etfHits = etfs.slice(0, 6).map(([, e]) => ({ hash: "#/" + e.t, label: e.nt ? "—" : e.t, text: esc(e.n), sub: e.i }));
    let holders = [];
    if (FILERS && t.length >= 2) {
      // FILERS is sorted by tracked-ETF value, so the first matches are the biggest managers
      for (const [cik, name, n] of FILERS) {
        const nm = name.toLowerCase();
        if (nm.includes(t) || cik === t) holders.push({ hash: "#/holder/" + cik, label: "Holder", text: title(name), sub: n + " ETFs" });
        if (holders.length >= 6) break;
      }
    }
    return etfHits.concat(holders);
  }
  function renderSug() {
    sugItems = matches(q.value);
    if (!sugItems.length) { sug.hidden = true; return; }
    sug.innerHTML = sugItems.map((e, i) => `<li role="option" data-h="${esc(e.hash)}" aria-selected="${i === sugIdx}"><b class="${e.label === "Holder" ? "hl" : ""}">${esc(e.label)}</b><span>${e.text}${e.sub ? ` <span class="muted">· ${e.sub}</span>` : ""}</span></li>`).join("");
    sug.hidden = false;
  }
  q.addEventListener("input", () => { sugIdx = -1; renderSug(); });
  q.addEventListener("keydown", e => {
    if (e.key === "ArrowDown") { sugIdx = Math.min(sugIdx + 1, sugItems.length - 1); renderSug(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { sugIdx = Math.max(sugIdx - 1, 0); renderSug(); e.preventDefault(); }
    else if (e.key === "Enter") { const e2 = sugItems[Math.max(sugIdx, 0)]; if (e2) goHash(e2.hash); }
    else if (e.key === "Escape") { sug.hidden = true; }
  });
  sug.addEventListener("mousedown", e => { const li = e.target.closest("li"); if (li) goHash(li.dataset.h); });
  q.addEventListener("blur", () => setTimeout(() => (sug.hidden = true), 150));
  function goHash(h) { q.value = ""; sug.hidden = true; location.hash = h; }
  const go = t => goHash("#/" + t);

  // ---------- home
  const hs = { sort: { k: "v", dir: -1 }, issuer: "", asset: "", lev: true, q: "", limit: 100 };
  function renderHome() {
    document.title = "ETF 13F Holders";
    const P = INDEX.periods;
    if (!P.length) { app.innerHTML = `<div class="warn">No data yet. Run the <b>Update 13F data</b> GitHub Action to pull filings from the SEC.</div>`; return; }
    const issuers = Object.entries(INDEX.etfs.reduce((m, e) => (m[e.i] = (m[e.i] || 0) + 1, m), {})).sort((a, b) => b[1] - a[1]);
    const assets = Object.entries(INDEX.etfs.reduce((m, e) => (m[e.a] = (m[e.a] || 0) + 1, m), {})).sort((a, b) => b[1] - a[1]);
    app.innerHTML = `
      <h1>Who holds US-listed ETFs?</h1>
      <p class="sub">${fmtN(INDEX.etfs.length)} ETFs held by ${fmtN(FILERS ? FILERS.length : INDEX.filers.at(-1))} 13F filers · latest 13F quarter <b>${P.at(-1)}</b> · history back to ${P[0]}</p>
      <div class="card">
        <div class="toolbar">
          <input id="hq" type="search" placeholder="Filter by ticker or name" value="${esc(hs.q)}">
          <select id="hi" aria-label="Issuer"><option value="">All issuers</option>${issuers.map(([k, n]) => `<option value="${esc(k)}" ${hs.issuer === k ? "selected" : ""}>${esc(k)} (${n})</option>`).join("")}</select>
          <select id="ha" aria-label="Asset class"><option value="">All asset classes</option>${assets.map(([k, n]) => `<option value="${esc(k)}" ${hs.asset === k ? "selected" : ""}>${esc(k)} (${n})</option>`).join("")}</select>
          <label class="chk"><input type="checkbox" id="hl" ${hs.lev ? "checked" : ""}> Include leveraged / inverse</label>
          <span class="muted" id="hcount"></span>
        </div>
        <div id="htable"></div>
        <p class="muted small">Issuer and asset class are inferred from fund names and are approximate.</p>
      </div>`;
    const redraw = () => { hs.limit = 100; drawHomeTable(); };
    const hq = $("#hq");
    hq.addEventListener("input", () => { hs.q = hq.value; redraw(); });
    $("#hi").addEventListener("change", e => { hs.issuer = e.target.value; redraw(); });
    $("#ha").addEventListener("change", e => { hs.asset = e.target.value; redraw(); });
    $("#hl").addEventListener("change", e => { hs.lev = e.target.checked; redraw(); });
    drawHomeTable();
  }
  function drawHomeTable() {
    const P = INDEX.periods, prev = P.at(-2), q = hs.q.trim().toLowerCase();
    let rows = INDEX.etfs.filter(e => (!hs.issuer || e.i === hs.issuer) && (!hs.asset || e.a === hs.asset) && (hs.lev || !e.l)
      && (!q || e.t.toLowerCase().includes(q) || e.n.toLowerCase().includes(q)));
    rows = rows.map(e => ({ e, t: e.t, n: e.n, h: e.h, v: e.v, dh: e.ph != null ? e.h - e.ph : null, dv: pct(e.v, e.pv) }));
    const { k, dir } = hs.sort;
    rows.sort((a, b) => { const x = a[k], y = b[k]; return (typeof x === "string" ? x.localeCompare(y) : (x ?? -1e18) - (y ?? -1e18)) * dir; });
    $("#hcount").textContent = `${fmtN(rows.length)} ETFs`;
    const shown = rows.slice(0, hs.limit), arrow = key => key === k ? (dir > 0 ? " ↑" : " ↓") : "";
    $("#htable").innerHTML = `<table><thead><tr>
      <th class="l" data-k="t">Ticker${arrow("t")}</th><th class="l" data-k="n">Name${arrow("n")}</th><th class="l">Issuer</th><th class="l">Asset class</th>
      <th data-k="h">13F holders${arrow("h")}</th><th data-k="dh">Δ holders${prev ? " vs " + prev : ""}${arrow("dh")}</th>
      <th data-k="v">Value held${arrow("v")}</th><th data-k="dv">Δ value${arrow("dv")}</th><th>Holders trend</th>
    </tr></thead><tbody>${shown.map(({ e, dh, dv }) => `<tr class="row" data-t="${esc(e.t)}">
      <td class="l"><a href="#/${esc(e.t)}"><b>${e.nt ? '<span class="muted">no ticker</span>' : esc(e.t)}</b></a></td><td class="l">${esc(e.n)}${e.l ? ' <span class="badge">lev/inv</span>' : ""}</td>
      <td class="l">${issuerLink(e.i)}</td><td class="l">${esc(e.a)}</td>
      <td>${fmtN(e.h)}</td><td class="${cls(dh)}">${dh == null ? "–" : (dh > 0 ? "+" : "") + fmtN(dh)}</td>
      <td>${fmtUSD(e.v)}</td><td class="${cls(dv)}">${fmtPct(dv)}</td><td>${spark(e.tr || [])}</td></tr>`).join("") || `<tr><td class="l" colspan="9">No ETFs match.</td></tr>`}</tbody></table>
      ${rows.length > shown.length ? `<div class="more"><button id="hmore">Show more (${fmtN(rows.length - shown.length)} remaining)</button></div>` : ""}`;
    $("#htable").querySelectorAll("th[data-k]").forEach(th => th.addEventListener("click", () => {
      const key = th.dataset.k; hs.sort = { k: key, dir: hs.sort.k === key ? -hs.sort.dir : (key === "t" || key === "n" ? 1 : -1) }; drawHomeTable();
    }));
    $("#htable").querySelectorAll("tr.row").forEach(tr => tr.addEventListener("click", e => { if (!e.target.closest("a")) go(tr.dataset.t); }));
    $("#hmore")?.addEventListener("click", () => { hs.limit += 200; drawHomeTable(); });
  }

  // ---------- ETF page
  const state = { sel: null, filter: "all", sort: { k: "shares", dir: -1 }, find: "", limit: 100, open: new Set() };
  async function renderETF(ticker) {
    const meta = ETF[ticker];
    if (!meta) { app.innerHTML = `<p>Unknown ETF “${esc(ticker)}”. <a href="#/">Back to list</a></p>`; return; }
    document.title = `${meta.nt ? meta.n : ticker} 13F holders`;
    app.innerHTML = `<p class="muted">Loading ${esc(ticker)}…</p>`;
    let d;
    try { d = await loadETF(ticker); } catch (e) { app.innerHTML = `<div class="warn">No data file for ${esc(ticker)} yet.</div>`; return; }
    if (state.ticker !== ticker) Object.assign(state, { ticker, sel: d.periods.length - 1, filter: "all", find: "", limit: 100, open: new Set() });
    drawETF(d);
  }

  function classify(sh, i) {
    const cur = sh[i], prev = i > 0 ? sh[i - 1] : undefined;
    if (cur > 0) {
      if (i === 0 || !(prev > 0)) return i === 0 ? "hold" : "new";
      return cur > prev ? "add" : cur < prev ? "red" : "same";
    }
    if (prev > 0) return cur === 0 ? "exit" : "nf";
    return null;
  }
  const LABEL = { new: "New", add: "Added", red: "Reduced", same: "Unchanged", hold: "", exit: "Exited", nf: "Not filed yet" };

  function drawETF(d) {
    const i = state.sel, P = d.periods, T = d.totals[i] || { holders: 0, shares: 0, value: 0 }, Tp = d.totals[i - 1];
    const rows = d.holders.map(([cik, name, sh]) => {
      const st = classify(sh, i), val = sh.map((v, j) => v == null ? null : v * (d.px[j] || 0));
      return st && { cik, name, sh, val, st, shares: sh[i] || 0, value: val[i] || 0, prev: i > 0 ? sh[i - 1] : null,
        chg: i > 0 && (sh[i - 1] != null) && sh[i] != null ? (sh[i] || 0) - (sh[i - 1] || 0) : null };
    }).filter(Boolean);
    rows.forEach(r => { r.pctOf = T.shares ? r.shares / T.shares * 100 : 0; r.chgPct = r.prev > 0 && r.chg != null ? r.chg / r.prev * 100 : null; });
    const counts = { all: 0, new: 0, add: 0, red: 0, exit: 0, nf: 0 };
    rows.forEach(r => { if (r.shares > 0) counts.all++; if (counts[r.st] != null) counts[r.st]++; });
    const F = state.filter, needle = state.find.toLowerCase();
    let view = rows.filter(r => (F === "all" ? r.shares > 0 : r.st === F) && (!needle || r.name.toLowerCase().includes(needle) || r.cik.includes(needle)));
    const { k, dir } = state.sort;
    view.sort((a, b) => { const x = a[k], y = b[k]; return (typeof x === "string" ? x.localeCompare(y) : (x ?? -1e18) - (y ?? -1e18)) * dir; });
    const shown = view.slice(0, state.limit);
    const dHold = Tp ? T.holders - Tp.holders : null, dSh = Tp ? pct(T.shares, Tp.shares) : null, dVal = Tp ? pct(T.value, Tp.value) : null;
    const arrow = key => key === k ? (dir > 0 ? " ↑" : " ↓") : "";
    const filedNote = d.filers[i] < 0.95 * Math.max(...d.filers) ? `<div class="warn">${P[i]} looks incomplete (${fmtN(d.filers[i])} filers vs. ${fmtN(Math.max(...d.filers))} in the busiest quarter). Late filers will appear after the next update.</div>` : "";

    app.innerHTML = `
      <p class="muted"><a href="#/">All ETFs</a></p>
      <h1>${esc(d.name)}<span class="tk">${d.noticker ? "no ticker" : esc(d.ticker)}</span>
        <a class="btn cmpbtn" href="#/compare?t=${encodeURIComponent(d.ticker)}">Compare with competitors →</a>
        <a class="btn cmpbtn" href="#/prospects?mine=${encodeURIComponent(d.ticker)}">Find prospects →</a></h1>
      <p class="sub">${issuerLink(d.issuer)} · ${esc(d.asset)}${d.lev ? " · leveraged/inverse" : ""} · CUSIP ${d.cusips.join(", ")} · 13F quarter ending ${d.period_ends[i]} ·
        <label>Quarter <select id="psel">${P.map((p, j) => `<option value="${j}" ${j === i ? "selected" : ""}>${p}${j === P.length - 1 ? " (latest)" : ""}</option>`).join("")}</select></label></p>
      ${filedNote}
      <div class="tiles">
        <div class="tile"><div class="k">13F holders</div><div class="v">${fmtN(T.holders)}</div><div class="d ${cls(dHold)}">${dHold == null ? "&nbsp;" : (dHold > 0 ? "+" : "") + fmtN(dHold) + " vs " + P[i - 1]}</div></div>
        <div class="tile"><div class="k">Shares held by 13F filers</div><div class="v">${fmtShort(T.shares)}</div><div class="d ${cls(dSh)}">${dSh == null ? "&nbsp;" : fmtPct(dSh) + " vs " + P[i - 1]}</div></div>
        <div class="tile"><div class="k">Value held</div><div class="v">${fmtUSD(T.value)}</div><div class="d ${cls(dVal)}">${dVal == null ? "&nbsp;" : fmtPct(dVal) + " vs " + P[i - 1]}</div></div>
        <div class="tile"><div class="k">New / exited holders</div><div class="v"><span class="up">+${counts.new}</span> / <span class="down">−${counts.exit}</span></div><div class="d">${counts.add} added · ${counts.red} reduced</div></div>
      </div>
      <div class="charts">
        <div class="card chart"><h2>Number of 13F holders</h2><div id="c1"></div></div>
        <div class="card chart"><h2>Shares held by 13F filers</h2><div id="c2"></div></div>
      </div>
      ${g13Panel(d)}
      <div class="card">
        <div class="toolbar">
          <div class="seg" role="group" aria-label="Filter holders">
            ${[["all", "All holders"], ["new", "New"], ["add", "Added"], ["red", "Reduced"], ["exit", "Exited"], ["nf", "Not filed yet"]]
              .filter(([key]) => key === "all" || i > 0)
              .map(([key, lab]) => `<button data-f="${key}" aria-pressed="${F === key}">${lab}<span class="n">${counts[key]}</span></button>`).join("")}
          </div>
          <input id="hfind" type="search" placeholder="Filter holders by name or CIK" value="${esc(state.find)}">
          <button class="btn" id="csv">Download CSV</button>
        </div>
        <table><thead><tr>
          <th class="l" data-k="name">Holder${arrow("name")}</th>
          <th data-k="shares">Shares${arrow("shares")}</th><th data-k="value">Value${arrow("value")}</th>
          <th data-k="pctOf">% of 13F shares${arrow("pctOf")}</th>
          ${i > 0 ? `<th data-k="chg">Δ shares vs ${P[i - 1]}${arrow("chg")}</th><th data-k="chgPct">Δ %${arrow("chgPct")}</th>` : ""}
          <th>History</th><th class="l">Status</th>
        </tr></thead><tbody>
        ${shown.map(r => holderRow(r, d, i)).join("") || `<tr><td class="l" colspan="8">No holders match.</td></tr>`}
        </tbody></table>
        ${view.length > shown.length ? `<div class="more"><button id="more">Show more (${fmtN(view.length - shown.length)} remaining)</button></div>` : ""}
      </div>`;

    $("#c1").append(barChart(P, d.totals.map(t => t.holders), { sel: i, tipFmt: v => fmtN(v) + " holders", onPick: j => { state.sel = j; drawETF(d); } }));
    $("#c2").append(barChart(P, d.totals.map(t => t.shares), { sel: i, tipFmt: v => fmtN(v) + " shares", onPick: j => { state.sel = j; drawETF(d); } }));
    $("#psel").addEventListener("change", e => { state.sel = +e.target.value; state.limit = 100; drawETF(d); });
    app.querySelectorAll("[data-f]").forEach(b => b.addEventListener("click", () => { state.filter = b.dataset.f; state.limit = 100; drawETF(d); }));
    app.querySelectorAll("th[data-k]").forEach(th => th.addEventListener("click", () => {
      const key = th.dataset.k; state.sort = { k: key, dir: state.sort.k === key ? -state.sort.dir : (key === "name" ? 1 : -1) }; drawETF(d);
    }));
    const hf = $("#hfind");
    hf.addEventListener("input", () => { state.find = hf.value; drawETF(d); const n = $("#hfind"); n.focus(); n.setSelectionRange(n.value.length, n.value.length); });
    $("#more")?.addEventListener("click", () => { state.limit += 200; drawETF(d); });
    $("#csv").addEventListener("click", () => downloadCSV(d, view, i));
    app.querySelectorAll("tr.row").forEach(tr => tr.addEventListener("click", e => {
      if (e.target.closest("a")) return;
      const c = tr.dataset.cik; state.open.has(c) ? state.open.delete(c) : state.open.add(c); drawETF(d);
    }));
    app.querySelectorAll(".also").forEach(fillAlso);
  }

  function g13Panel(d) {
    const g = d.g13 || [];
    if (!g.length) return "";
    const in13f = new Set(d.holders.map(h => h[0])), last = d.px.length - 1, px = d.px[last] || 0;
    return `<div class="card"><h2>5%+ holders · Schedule 13G</h2>
      <p class="muted small">Owners of 5% or more of the fund, from their latest Schedule 13G (structured filings since Dec 2024). Percentages are of the fund's shares outstanding as reported on the filing date.</p>
      <table><thead><tr><th class="l">Holder</th><th>% of fund</th><th>Shares</th><th>Value now</th><th class="l">Filed</th><th class="l"></th><th class="l">Filing</th></tr></thead><tbody>
      ${g.map(r => `<tr class="${r.below ? "dim" : ""}"><td class="l">${in13f.has(r.cik) ? `<a href="#/holder/${r.cik}">${title(r.f)}</a>` : title(r.f)}${r.p && r.p.length ? `<div class="muted small">with ${r.p.map(title).join(", ")}</div>` : ""}${!in13f.has(r.cik) && r.role !== "issuer" ? ' <span class="badge" title="Not matched to any of this fund\'s 13F holders">13G only</span>' : ""}</td>
        <td><b>${fmtPctG(r.pct)}</b></td><td>${r.sh ? fmtN(r.sh) : "–"}</td><td>${r.sh && px ? fmtUSD(r.sh * px) : "–"}</td><td class="l">${esc(r.d)}</td><td class="l">${g13Role(r)}</td>
        <td class="l"><a href="${g13Url(r)}" target="_blank" rel="noopener">${esc((r.form || "").replace("SCHEDULE ", ""))} ↗</a></td></tr>`).join("")}
      </tbody></table></div>`;
  }

  // ---------- "also holds" panel inside an expanded holder row
  const filerCache = {};
  const loadFiler = cik => filerCache[cik] || (filerCache[cik] = getJSON(`data/filer/${cik}.json`));
  async function fillAlso(el) {
    const cik = el.dataset.cik, i = +el.dataset.i, self = el.dataset.self;
    let f;
    try { f = await loadFiler(cik); } catch (e) { el.innerHTML = `<p class="muted">Couldn't load this manager's other holdings.</p>`; return; }
    const P = f.periods, held = f.positions.filter(p => (p[1][i] || 0) > 0).map(([tk, sh]) => [tk, sh, vals(tk, sh)]);
    const total = held.reduce((a, p) => a + p[2][i], 0), others = held.filter(p => p[0] !== self);
    const top = others.slice().sort((a, b) => b[2][i] - a[2][i]).slice(0, 12);
    const split = f.subs && f.subs[self];
    const splitHtml = split && i === P.length - 1 ? (() => { const tot = split.reduce((a, x) => a + x[1], 0);
      return `<p class="small"><b>Held through:</b> ${split.map(([nm, v]) => `${title(nm)} <span class="muted">${tot ? (v / tot * 100).toFixed(0) : 0}%</span>`).join(" · ")}</p>`; })() : "";
    el.innerHTML = `${splitHtml}<h2>Other ETFs this manager holds · ${P[i]}</h2>
      <p class="muted">${fmtN(others.length)} other ETFs · ${fmtUSD(total)} across all ${fmtN(held.length)} ETFs it holds</p>
      ${top.length ? `<table><thead><tr><th class="l">ETF</th><th>Shares</th><th>Value</th>${i > 0 ? "<th>Δ shares</th>" : ""}</tr></thead><tbody>
      ${top.map(([tk, sh, val]) => { const dl = i > 0 && sh[i - 1] != null ? sh[i] - sh[i - 1] : null;
        return `<tr><td class="l"><a href="#/${esc(tk)}"><b>${esc(shownTk(ETF[tk]))}</b></a> <span class="muted">${esc(etfName(tk))}</span></td><td>${fmtN(sh[i])}</td><td>${fmtUSD(val[i])}</td>${i > 0 ? `<td class="${cls(dl)}">${dl == null ? "–" : sh[i - 1] === 0 ? "new" : (dl > 0 ? "+" : "") + fmtN(dl)}</td>` : ""}</tr>`; }).join("")}
      </tbody></table>` : ""}
      <p><a href="#/holder/${cik}">See all of this manager's ETF holdings and history →</a> · <a href="${edgar(cik)}" target="_blank" rel="noopener">13F filings on EDGAR ↗</a></p>`;
  }
  const etfName = tk => (ETF[tk] || {}).n || "";

  function holderExtras(f) {
    let out = "";
    const g = (f.g13 || []).slice().sort((a, b) => (a.below || 0) - (b.below || 0) || (b.pct || 0) - (a.pct || 0));
    if (g.length) out += `<div class="card"><h2>5%+ positions · Schedule 13G</h2>
      <p class="muted small">ETFs where this manager reported owning 5% or more of the fund on its latest Schedule 13G.</p>
      <div class="sugg">${g.map(r => `<a class="pill ${r.below ? "dim" : ""}" href="#/${esc(r.t)}"><b>${esc(shownTk(ETF[r.t]))}</b> ${fmtPctG(r.pct)} <span class="muted">${esc(r.d)}${r.below ? " · below 5%" : ""}</span></a>`).join("")}</div></div>`;
    if (f.subs) {
      const last = f.periods.length - 1, agg = {};
      Object.entries(f.subs).forEach(([tk, parts]) => parts.forEach(([nm, sh]) => {
        const a = agg[nm] || (agg[nm] = { v: 0, n: 0 }); a.v += sh * pxOf(tk, last); a.n++;
      }));
      const rows = Object.entries(agg).sort((a, b) => b[1].v - a[1].v), tot = rows.reduce((a, [, x]) => a + x.v, 0);
      out += `<div class="card"><h2>By sub-manager · ${f.periods[last]}</h2>
        <p class="muted small">This 13F tags ETF positions to the "other included managers" it reports for. Positions without a tag are shown as the filer itself.</p>
        <table><thead><tr><th class="l">Sub-manager</th><th>ETF value</th><th>Share</th><th>ETF positions</th></tr></thead><tbody>
        ${rows.map(([nm, x]) => `<tr><td class="l">${title(nm)}</td><td>${fmtUSD(x.v)}</td><td>${tot ? (x.v / tot * 100).toFixed(1) + "%" : "–"}</td><td>${fmtN(x.n)}</td></tr>`).join("")}
        </tbody></table></div>`;
    }
    return out;
  }

  // ---------- holder page
  const hstate = { cik: null, sel: 0, filter: "all", sort: { k: "value", dir: -1 }, limit: 100 };
  async function renderHolder(cik) {
    app.innerHTML = `<p class="muted">Loading…</p>`;
    let f;
    try { f = await loadFiler(cik); } catch (e) { app.innerHTML = `<div class="warn">No tracked-ETF holdings found for CIK ${esc(cik)}. <a href="#/">Back</a></div>`; return; }
    if (hstate.cik !== cik) Object.assign(hstate, { cik, sel: f.periods.length - 1, filter: "all", limit: 100 });
    document.title = `${title(f.name).replace(/<[^>]+>/g, "")} · ETF holdings`;
    drawHolder(f);
  }
  function drawHolder(f) {
    const P = f.periods, i = hstate.sel, filed = f.filed[i];
    const pos = f.positions.map(([tk, sh]) => [tk, sh, vals(tk, sh)]);
    const rows = pos.map(([tk, sh, val]) => ({ tk, name: etfName(tk), sh, val, st: classify(sh, i),
      shares: sh[i] || 0, value: val[i] || 0, chg: i > 0 && sh[i - 1] != null && sh[i] != null ? sh[i] - sh[i - 1] : null })).filter(r => r.st);
    const totals = P.map((_, j) => pos.reduce((a, p) => a + ((p[1][j] || 0) > 0 ? p[2][j] : 0), 0));
    const counts = P.map((_, j) => pos.filter(p => (p[1][j] || 0) > 0).length);
    const tot = totals[i];
    rows.forEach(r => { r.pct = tot ? r.value / tot * 100 : 0; r.chgPct = r.chg != null && r.sh[i - 1] > 0 ? r.chg / r.sh[i - 1] * 100 : null; });
    const c = { all: 0, new: 0, add: 0, red: 0, exit: 0 };
    rows.forEach(r => { if (r.shares > 0) c.all++; if (c[r.st] != null) c[r.st]++; });
    const F = hstate.filter;
    const view = rows.filter(r => F === "all" ? r.shares > 0 : r.st === F);
    const shownRows = () => view.slice(0, hstate.limit);
    const { k, dir } = hstate.sort;
    view.sort((a, b) => { const x = a[k], y = b[k]; return (typeof x === "string" ? x.localeCompare(y) : (x ?? -1e18) - (y ?? -1e18)) * dir; });
    const arrow = key => key === k ? (dir > 0 ? " ↑" : " ↓") : "";
    const dCount = i > 0 ? counts[i] - counts[i - 1] : null, dTot = i > 0 ? pct(totals[i], totals[i - 1]) : null;
    app.innerHTML = `
      <p class="muted"><a href="#/">All ETFs</a></p>
      <h1>${title(f.name)}</h1>
      <p class="sub">13F filer · CIK ${f.cik} · <a href="${edgar(f.cik)}" target="_blank" rel="noopener">filings on EDGAR ↗</a> ·
        <label>Quarter <select id="hpsel">${P.map((p, j) => `<option value="${j}" ${j === i ? "selected" : ""}>${p}${j === P.length - 1 ? " (latest)" : ""}</option>`).join("")}</select></label></p>
      ${filed ? "" : `<div class="warn">No 13F from this manager for ${P[i]} yet.</div>`}
      <div class="tiles">
        <div class="tile"><div class="k">ETFs held</div><div class="v">${fmtN(counts[i])}</div><div class="d ${cls(dCount)}">${dCount == null ? "&nbsp;" : (dCount > 0 ? "+" : "") + dCount + " vs " + P[i - 1]}</div></div>
        <div class="tile"><div class="k">Value in ETFs</div><div class="v">${fmtUSD(tot)}</div><div class="d ${cls(dTot)}">${dTot == null ? "&nbsp;" : fmtPct(dTot) + " vs " + P[i - 1]}</div></div>
        <div class="tile"><div class="k">New / exited ETFs</div><div class="v"><span class="up">+${c.new}</span> / <span class="down">−${c.exit}</span></div><div class="d">${c.add} added · ${c.red} reduced</div></div>
      </div>
      <div class="charts">
        <div class="card chart"><h2>Value in ETFs</h2><div id="hc1"></div></div>
        <div class="card chart"><h2>Number of ETFs held</h2><div id="hc2"></div></div>
      </div>
      ${holderExtras(f)}
      <div class="card">
        <div class="toolbar"><div class="seg" role="group" aria-label="Filter ETFs">
          ${[["all", "All held"], ["new", "New"], ["add", "Added"], ["red", "Reduced"], ["exit", "Exited"]].filter(([key]) => key === "all" || i > 0)
            .map(([key, lab]) => `<button data-hf="${key}" aria-pressed="${F === key}">${lab}<span class="n">${c[key]}</span></button>`).join("")}
        </div></div>
        <table><thead><tr>
          <th class="l" data-hk="tk">ETF${arrow("tk")}</th><th class="l" data-hk="name">Name${arrow("name")}</th>
          <th data-hk="shares">Shares${arrow("shares")}</th><th data-hk="value">Value${arrow("value")}</th><th data-hk="pct">% of ETF value${arrow("pct")}</th>
          ${i > 0 ? `<th data-hk="chg">Δ shares vs ${P[i - 1]}${arrow("chg")}</th><th data-hk="chgPct">Δ %${arrow("chgPct")}</th>` : ""}
          <th>History</th><th class="l">Status</th></tr></thead><tbody>
          ${shownRows().map(r => `<tr class="row" data-t="${esc(r.tk)}"><td class="l"><a href="#/${esc(r.tk)}"><b>${esc(shownTk(ETF[r.tk]))}</b></a></td><td class="l">${esc(r.name)}</td>
            <td>${fmtN(r.shares)}</td><td>${fmtUSD(r.value)}</td><td>${r.shares ? r.pct.toFixed(1) + "%" : "–"}</td>
            ${i > 0 ? `<td class="${cls(r.chg)}">${r.chg == null ? "–" : (r.chg > 0 ? "+" : "") + fmtN(r.chg)}</td><td class="${cls(r.chgPct)}">${r.st === "new" ? "new" : fmtPct(r.chgPct)}</td>` : ""}
            <td>${spark(r.sh.slice(0, i + 1))}</td><td class="l">${LABEL[r.st] ? `<span class="badge ${r.st}">${LABEL[r.st]}</span>` : ""}</td></tr>`).join("")
            || `<tr><td class="l" colspan="9">Nothing here.</td></tr>`}
        </tbody></table>
        ${view.length > hstate.limit ? `<div class="more"><button id="hpmore">Show more (${fmtN(view.length - hstate.limit)} remaining)</button></div>` : ""}
      </div>`;
    $("#hpmore")?.addEventListener("click", () => { hstate.limit += 200; drawHolder(f); });
    const pick = j => { hstate.sel = j; drawHolder(f); };
    $("#hc1").append(barChart(P, totals, { sel: i, fmt: v => (v ? "$" + fmtShort(v) : "0"), tipFmt: fmtUSD, onPick: pick }));
    $("#hc2").append(barChart(P, counts, { sel: i, tipFmt: v => v + " ETFs", onPick: pick }));
    $("#hpsel").addEventListener("change", e => pick(+e.target.value));
    app.querySelectorAll("[data-hf]").forEach(b => b.addEventListener("click", () => { hstate.filter = b.dataset.hf; hstate.limit = 100; drawHolder(f); }));
    app.querySelectorAll("th[data-hk]").forEach(th => th.addEventListener("click", () => {
      const key = th.dataset.hk; hstate.sort = { k: key, dir: hstate.sort.k === key ? -hstate.sort.dir : (key === "tk" || key === "name" ? 1 : -1) }; drawHolder(f);
    }));
    app.querySelectorAll("tr.row").forEach(tr => tr.addEventListener("click", e => { if (!e.target.closest("a")) go(tr.dataset.t); }));
  }

  function holderRow(r, d, i) {
    const P = d.periods, open = state.open.has(r.cik);
    const g = (d.g13 || []).find(x => x.cik === r.cik && !x.below);
    let s = `<tr class="row" data-cik="${r.cik}">
      <td class="l">${open ? "▾" : "▸"} <a href="#/holder/${r.cik}">${title(r.name)}</a>${g ? ` <span class="badge g5" title="Schedule 13G: ${fmtPctG(g.pct)} of the fund as of ${esc(g.d)}">5%+ · ${fmtPctG(g.pct)}</span>` : ""}</td>
      <td>${fmtN(r.shares)}</td><td>${fmtUSD(r.value)}</td><td>${r.shares ? r.pctOf.toFixed(2) + "%" : "–"}</td>
      ${i > 0 ? `<td class="${cls(r.chg)}">${r.chg == null ? "–" : (r.chg > 0 ? "+" : "") + fmtN(r.chg)}</td><td class="${cls(r.chgPct)}">${r.st === "new" ? "new" : fmtPct(r.chgPct)}</td>` : ""}
      <td>${spark(r.sh.slice(0, i + 1))}</td>
      <td class="l">${LABEL[r.st] ? `<span class="badge ${r.st}">${LABEL[r.st]}</span>` : ""}</td></tr>`;
    if (open) {
      s += `<tr class="detail"><td colspan="${i > 0 ? 8 : 6}"><div class="hist">
        <table><thead><tr><th class="l">Quarter</th><th>Shares</th><th>Value</th><th>Δ shares</th></tr></thead><tbody>
        ${P.map((p, j) => {
          const v = r.sh[j], pv = j > 0 ? r.sh[j - 1] : null, dl = v != null && pv != null ? v - pv : null;
          return `<tr><td class="l">${p}</td><td>${v == null ? '<span class="muted">no 13F filed</span>' : fmtN(v)}</td><td>${v == null ? "" : fmtUSD(r.val[j])}</td><td class="${cls(dl)}">${dl == null || j === 0 ? "" : (dl > 0 ? "+" : "") + fmtN(dl)}</td></tr>`;
        }).reverse().join("")}
        </tbody></table>
        <div class="also" data-cik="${r.cik}" data-i="${i}" data-self="${d.ticker}"><p class="muted">Loading other ETFs…</p></div>
      </div></td></tr>`;
    }
    return s;
  }

  function downloadCSV(d, view, i) {
    const P = d.periods;
    const head = ["cik", "holder", "status", ...P.map(p => p + "_shares"), ...P.map(p => p + "_value")];
    const lines = [head.join(",")].concat(view.map(r => [r.cik, `"${r.name.replace(/"/g, '""')}"`, LABEL[r.st] || "Holder",
      ...r.sh.map(v => v ?? ""), ...r.val.map(v => v ?? "")].join(",")));
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
    a.download = `${d.ticker.replace(/\W/g, "_")}_13F_holders_${P[i]}.csv`; a.click();
  }

  // ---------- issuers
  let ISSUERS = null;
  const loadIssuers = () => ISSUERS ? Promise.resolve(ISSUERS) : getJSON("data/issuers.json").then(x => (ISSUERS = x));
  const issuerSlug = name => String(name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "other";
  const issuerLink = name => `<a href="#/issuer/${issuerSlug(name)}">${esc(name)}</a>`;
  const isort = { k: "v", dir: -1 };

  async function renderIssuers() {
    document.title = "ETF issuers · 13F holders";
    app.innerHTML = `<p class="muted">Loading issuers…</p>`;
    let ix;
    try { ix = await loadIssuers(); } catch (e) { app.innerHTML = `<div class="warn">Issuer data isn't built yet.</div>`; return; }
    const P = INDEX.periods, j = P.length - 1;
    const all = P.map((_, i) => ix.reduce((a, x) => a + x.v[i], 0));
    const rows = ix.map(x => ({ x, name: x.name, funds: x.held, h: x.h[j], v: x.v[j], share: all[j] ? x.v[j] / all[j] * 100 : 0,
      dv: j > 0 ? pct(x.v[j], x.v[j - 1]) : null, dsh: j > 0 && all[j - 1] ? x.v[j] / all[j] * 100 - x.v[j - 1] / all[j - 1] * 100 : null,
      dh: j > 0 ? x.h[j] - x.h[j - 1] : null }));
    const { k, dir } = isort;
    rows.sort((a, b) => { const p = a[k], q = b[k]; return (typeof p === "string" ? p.localeCompare(q) : (p ?? -1e18) - (q ?? -1e18)) * dir; });
    const arrow = key => key === k ? (dir > 0 ? " ↑" : " ↓") : "";
    app.innerHTML = `
      <h1>ETF issuers</h1>
      <p class="sub">${fmtN(ix.length)} issuers · 13F filers held ${fmtUSD(all[j])} of US-listed ETFs in ${P[j]}. Click an issuer to see who holds its funds.</p>
      <div class="card"><table><thead><tr>
        <th class="l" data-ik="name">Issuer${arrow("name")}</th><th data-ik="funds">Funds held${arrow("funds")}</th>
        <th data-ik="h">13F holders${arrow("h")}</th><th data-ik="dh">Δ holders${arrow("dh")}</th>
        <th data-ik="v">Value held${arrow("v")}</th><th data-ik="dv">Δ value${arrow("dv")}</th>
        <th data-ik="share">Share of 13F ETF value${arrow("share")}</th><th data-ik="dsh">Δ share${arrow("dsh")}</th><th>Holders trend</th>
      </tr></thead><tbody>
      ${rows.map(r => `<tr class="row" data-s="${r.x.slug}"><td class="l"><a href="#/issuer/${r.x.slug}"><b>${esc(r.name)}</b></a></td>
        <td>${fmtN(r.funds)}</td><td>${fmtN(r.h)}</td><td class="${cls(r.dh)}">${r.dh == null ? "–" : (r.dh > 0 ? "+" : "") + fmtN(r.dh)}</td>
        <td>${fmtUSD(r.v)}</td><td class="${cls(r.dv)}">${fmtPct(r.dv)}</td><td>${r.share.toFixed(r.share < 1 ? 2 : 1)}%</td>
        <td class="${cls(r.dsh)}">${r.dsh == null ? "–" : (r.dsh > 0 ? "+" : "") + r.dsh.toFixed(2) + " pp"}</td><td>${spark(r.x.h)}</td></tr>`).join("")}
      </tbody></table>
      <p class="muted small">Issuers are inferred from fund and trust names and are approximate. "Other" mostly holds funds on white-label trusts (e.g. Tidal, ETF Series Solutions) whose sponsor isn't in the name.</p></div>`;
    app.querySelectorAll("th[data-ik]").forEach(th => th.addEventListener("click", () => {
      const key = th.dataset.ik; isort.k === key ? (isort.dir = -isort.dir) : Object.assign(isort, { k: key, dir: key === "name" ? 1 : -1 }); renderIssuers();
    }));
    app.querySelectorAll("tr.row").forEach(tr => tr.addEventListener("click", e => { if (!e.target.closest("a")) location.hash = "#/issuer/" + tr.dataset.s; }));
  }

  const ist = { slug: null, sel: 0, view: "all", sort: { k: "v", dir: -1 }, q: "", limit: 100, flimit: 25, open: new Set() };
  async function renderIssuer(slug) {
    app.innerHTML = `<p class="muted">Loading…</p>`;
    let d;
    try { d = await getJSON(`data/issuer/${encodeURIComponent(slug)}.json`); }
    catch (e) { app.innerHTML = `<div class="warn">Unknown issuer. <a href="#/issuers">All issuers</a></div>`; return; }
    if (ist.slug !== slug) Object.assign(ist, { slug, sel: d.periods.length - 1, view: "all", q: "", limit: 100, flimit: 25, open: new Set(), sort: { k: "v", dir: -1 } });
    document.title = `${d.issuer} ETFs · 13F holders`;
    drawIssuer(d);
  }

  function drawIssuer(d) {
    const P = d.periods, j = ist.sel, nP = P.length;
    const vT = P.map((_, i) => d.funds.reduce((a, f) => a + f.v[i], 0));
    const hT = P.map((_, i) => d.managers.filter(m => (m[2][i] || 0) > 0).length);
    const fundsHeld = P.map((_, i) => d.funds.filter(f => f.h[i] > 0).length);
    const st = m => {  // status of a manager with this issuer, quarter j vs j-1
      const a = j > 0 ? m[2][j - 1] : undefined, b = m[2][j];
      if (b > 0) return j === 0 ? "hold" : !(a > 0) ? (a === 0 ? "new" : "hold") : m[4][j] > Math.max(1e5, 0.02 * b) ? "add" : m[4][j] < -Math.max(1e5, 0.02 * b) ? "red" : "same";
      if (a > 0) return b === 0 ? "exit" : "nf";
      return null;
    };
    const rows = d.managers.map(m => ({ cik: m[0], name: m[1], vv: m[2], nn: m[3], bb: m[4], ww: m[5], top: m[6], st: st(m),
      v: m[2][j] || 0, n: m[3][j], b: j > 0 ? m[4][j] : null, w: m[5][j] ? (m[2][j] || 0) / m[5][j] * 100 : null })).filter(r => r.st);
    const net = j > 0 ? rows.reduce((a, r) => a + (r.b || 0), 0) : null;
    const c = { all: 0, new: 0, add: 0, red: 0, exit: 0, nf: 0 };
    rows.forEach(r => { if (r.v > 0) c.all++; if (c[r.st] != null) c[r.st]++; });
    const q = ist.q.toLowerCase(), F = ist.view;
    let view = rows.filter(r => (F === "all" ? r.v > 0 : r.st === F) && (!q || r.name.toLowerCase().includes(q) || r.cik.includes(q)));
    const { k, dir } = ist.sort;
    view.sort((a, b) => { const x = a[k], y = b[k]; return (typeof x === "string" ? x.localeCompare(y) : (x ?? -1e18) - (y ?? -1e18)) * dir; });
    const shown = view.slice(0, ist.limit), arrow = key => key === k ? (dir > 0 ? " ↑" : " ↓") : "";
    const funds = d.funds.filter(f => f.h[j] > 0 || (j > 0 && f.h[j - 1] > 0)).sort((a, b) => b.v[j] - a.v[j]);
    const dV = j > 0 ? pct(vT[j], vT[j - 1]) : null, dH = j > 0 ? hT[j] - hT[j - 1] : null;
    const money = v => v == null ? "–" : (v > 0 ? "+" : v < 0 ? "−" : "") + fmtUSD(Math.abs(v));

    app.innerHTML = `
      <p class="muted"><a href="#/issuers">All issuers</a></p>
      <h1>${esc(d.issuer)}</h1>
      <p class="sub">${fmtN(d.funds.length)} funds in the data · <label>Quarter <select id="ipsel">${P.map((p, i) => `<option value="${i}" ${i === j ? "selected" : ""}>${p}${i === nP - 1 ? " (latest)" : ""}</option>`).join("")}</select></label>
        ${d.slug === "other" ? " · funds whose issuer couldn't be identified from their names" : ""}</p>
      <div class="tiles">
        <div class="tile"><div class="k">Funds held by 13F filers</div><div class="v">${fmtN(fundsHeld[j])}</div><div class="d">${j > 0 ? (fundsHeld[j] - fundsHeld[j - 1] >= 0 ? "+" : "") + (fundsHeld[j] - fundsHeld[j - 1]) + " vs " + P[j - 1] : "&nbsp;"}</div></div>
        <div class="tile"><div class="k">13F holders (any fund)</div><div class="v">${fmtN(hT[j])}</div><div class="d ${cls(dH)}">${dH == null ? "&nbsp;" : (dH > 0 ? "+" : "") + fmtN(dH) + " vs " + P[j - 1]}</div></div>
        <div class="tile"><div class="k">Value held</div><div class="v">${fmtUSD(vT[j])}</div><div class="d ${cls(dV)}">${dV == null ? "&nbsp;" : fmtPct(dV) + " vs " + P[j - 1]}</div></div>
        <div class="tile"><div class="k" title="Change in shares held × this quarter's price, so market moves are excluded">Net 13F buying</div><div class="v ${cls(net)}">${money(net)}</div><div class="d">${j > 0 ? `<span class="up">+${c.new}</span> new · <span class="down">−${c.exit}</span> exited managers` : "&nbsp;"}</div></div>
      </div>
      <div class="charts">
        <div class="card chart"><h2>Value held by 13F filers</h2><div id="ic1"></div></div>
        <div class="card chart"><h2>Managers holding any ${esc(d.issuer)} fund</h2><div id="ic2"></div></div>
      </div>
      <div class="card"><h2>Funds · ${P[j]}</h2>
        <table><thead><tr><th class="l">Fund</th><th class="l">Asset class</th><th>13F holders</th><th>Δ holders</th><th>Value held</th><th>Δ value</th><th>Share of ${esc(d.issuer)}</th><th>Holders trend</th></tr></thead><tbody>
        ${funds.slice(0, ist.flimit).map(f => { const dh = j > 0 ? f.h[j] - f.h[j - 1] : null, dv = j > 0 ? pct(f.v[j], f.v[j - 1]) : null;
          return `<tr class="row" data-t="${esc(f.t)}"><td class="l"><a href="#/${esc(f.t)}"><b>${f.nt ? '<span class="muted">no ticker</span>' : esc(f.t)}</b></a> <span class="muted">${esc(f.n)}</span>${f.l ? ' <span class="badge">lev/inv</span>' : ""}</td>
            <td class="l">${esc(f.a)}</td><td>${fmtN(f.h[j])}</td><td class="${cls(dh)}">${dh == null ? "–" : (dh > 0 ? "+" : "") + fmtN(dh)}</td>
            <td>${fmtUSD(f.v[j])}</td><td class="${cls(dv)}">${fmtPct(dv)}</td><td>${vT[j] ? (f.v[j] / vT[j] * 100).toFixed(1) + "%" : "–"}</td><td>${spark(f.h.slice(0, j + 1))}</td></tr>`; }).join("")}
        </tbody></table>
        ${funds.length > ist.flimit ? `<div class="more"><button id="fmore">Show more funds (${fmtN(funds.length - ist.flimit)} remaining)</button></div>` : ""}
      </div>
      <div class="card"><h2>Who holds ${esc(d.issuer)} funds · ${P[j]}</h2>
        <div class="toolbar">
          <div class="seg" role="group" aria-label="Filter managers">
            ${[["all", "All holders"], ["new", "New"], ["add", "Added"], ["red", "Reduced"], ["exit", "Exited"], ["nf", "Not filed yet"]].filter(([v]) => v === "all" || j > 0)
              .map(([v, lab]) => `<button data-iv="${v}" aria-pressed="${F === v}">${lab}<span class="n">${fmtN(c[v])}</span></button>`).join("")}
          </div>
          <input id="iq" type="search" placeholder="Filter managers by name or CIK" value="${esc(ist.q)}">
          <button class="btn" id="icsv">Download CSV</button>
        </div>
        <table><thead><tr><th class="l" data-sk="name">Manager${arrow("name")}</th><th data-sk="v">Value in ${esc(d.issuer)} funds${arrow("v")}</th>
          ${j > 0 ? `<th data-sk="b" title="Change in shares × this quarter's price">Net buying${arrow("b")}</th>` : ""}<th data-sk="n">Funds${arrow("n")}</th>
          <th data-sk="w" title="Share of this manager's total ETF holdings that is in ${esc(d.issuer)} funds">Share of its ETFs${arrow("w")}</th><th class="l">Largest positions (latest)</th><th class="l">Status</th></tr></thead><tbody>
        ${shown.map(r => { const open = ist.open.has(r.cik);
          return `<tr class="row" data-cik="${r.cik}"><td class="l">${open ? "▾" : "▸"} <a href="#/holder/${r.cik}">${title(r.name)}</a></td>
            <td>${r.v > 0 ? fmtUSD(r.v) : "–"}</td>${j > 0 ? `<td class="${cls(r.b)}">${money(r.b)}</td>` : ""}<td>${r.n || "–"}</td>
            <td>${r.w == null ? "–" : r.w.toFixed(r.w < 1 ? 2 : 0) + "%"}</td>
            <td class="l">${r.top.map(t => `<a class="tkchip" href="#/${esc(t)}">${esc(shownTk(ETF[t]))}</a>`).join(" ")}</td>
            <td class="l">${LABEL[r.st] ? `<span class="badge ${r.st}">${LABEL[r.st]}</span>` : ""}</td></tr>
            ${open ? `<tr class="detail"><td colspan="${j > 0 ? 7 : 6}"><div class="iss-detail" data-cik="${r.cik}"><p class="muted">Loading…</p></div></td></tr>` : ""}`; }).join("")
          || `<tr><td class="l" colspan="7">No managers match.</td></tr>`}
        </tbody></table>
        ${view.length > shown.length ? `<div class="more"><button id="imore">Show more (${fmtN(view.length - shown.length)} remaining)</button></div>` : ""}
        <p class="muted small">Click a manager to see which ${esc(d.issuer)} funds it holds.</p>
      </div>`;

    const pick = i => { ist.sel = i; ist.limit = 100; drawIssuer(d); };
    $("#ic1").append(barChart(P, vT, { sel: j, fmt: v => (v ? "$" + fmtShort(v) : "0"), tipFmt: fmtUSD, onPick: pick }));
    $("#ic2").append(barChart(P, hT, { sel: j, tipFmt: v => fmtN(v) + " managers", onPick: pick }));
    $("#ipsel").addEventListener("change", e => pick(+e.target.value));
    $("#fmore")?.addEventListener("click", () => { ist.flimit += 50; drawIssuer(d); });
    $("#imore")?.addEventListener("click", () => { ist.limit += 200; drawIssuer(d); });
    app.querySelectorAll("[data-iv]").forEach(b => b.addEventListener("click", () => { ist.view = b.dataset.iv; ist.limit = 100; drawIssuer(d); }));
    app.querySelectorAll("th[data-sk]").forEach(th => th.addEventListener("click", () => {
      const key = th.dataset.sk; ist.sort = { k: key, dir: ist.sort.k === key ? -ist.sort.dir : (key === "name" ? 1 : -1) }; drawIssuer(d);
    }));
    const iq = $("#iq");
    iq.addEventListener("input", () => { ist.q = iq.value; ist.limit = 100; drawIssuer(d); const n = $("#iq"); n.focus(); n.setSelectionRange(n.value.length, n.value.length); });
    app.querySelectorAll("tr.row[data-t]").forEach(tr => tr.addEventListener("click", e => { if (!e.target.closest("a")) go(tr.dataset.t); }));
    app.querySelectorAll("tr.row[data-cik]").forEach(tr => tr.addEventListener("click", e => {
      if (e.target.closest("a")) return;
      const cc = tr.dataset.cik; ist.open.has(cc) ? ist.open.delete(cc) : ist.open.add(cc); drawIssuer(d);
    }));
    app.querySelectorAll(".iss-detail").forEach(el => fillIssuerDetail(el, d, j));
    $("#icsv").addEventListener("click", () => {
      const head = ["cik", "manager", "status", ...P.map(p => `${p}_value`), ...P.map(p => `${p}_funds`), ...P.map(p => `${p}_net_buying`)];
      const lines = [head.join(",")].concat(view.map(r => [r.cik, `"${r.name.replace(/"/g, '""')}"`, LABEL[r.st] || "Holder", ...r.vv.map(v => v ?? ""), ...r.nn, ...r.bb].join(",")));
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
      a.download = `${d.slug}_13F_holders_${P[j]}.csv`; a.click();
    });
  }

  async function fillIssuerDetail(el, d, j) {
    // fund-level detail comes from the manager's own file, filtered to this issuer's funds
    const mine = new Set(d.funds.map(f => f.t)), P = d.periods;
    let f;
    try { f = await loadFiler(el.dataset.cik); } catch (e) { el.innerHTML = `<p class="muted">Couldn't load this manager's holdings.</p>`; return; }
    const pos = f.positions.filter(([tk, sh]) => mine.has(tk) && ((sh[j] || 0) > 0 || (j > 0 && (sh[j - 1] || 0) > 0)))
      .map(([tk, sh]) => ({ tk, sh, v: (sh[j] || 0) * pxOf(tk, j), d: j > 0 && sh[j] != null && sh[j - 1] != null ? (sh[j] - sh[j - 1]) * pxOf(tk, j) : null, st: classify(sh, j) }))
      .sort((a, b) => b.v - a.v);
    const others = f.positions.filter(([tk, sh]) => !mine.has(tk) && (sh[j] || 0) > 0).length;
    el.innerHTML = `<table><thead><tr><th class="l">${esc(d.issuer)} fund</th><th>Shares</th><th>Value</th>${j > 0 ? `<th>Change vs ${P[j - 1]}</th>` : ""}<th>History</th><th class="l">Status</th></tr></thead><tbody>
      ${pos.map(p => `<tr><td class="l"><a href="#/${esc(p.tk)}"><b>${esc(shownTk(ETF[p.tk]))}</b></a> <span class="muted">${esc(etfName(p.tk))}</span></td>
        <td>${fmtN(p.sh[j] || 0)}</td><td>${fmtUSD(p.v)}</td>${j > 0 ? `<td class="${cls(p.d)}">${p.d == null ? "–" : (p.d > 0 ? "+" : p.d < 0 ? "−" : "") + fmtUSD(Math.abs(p.d))}</td>` : ""}
        <td>${spark(p.sh.slice(0, j + 1))}</td><td class="l">${LABEL[p.st] ? `<span class="badge ${p.st}">${LABEL[p.st]}</span>` : ""}</td></tr>`).join("")}
      </tbody></table>
      <p class="muted small">Also holds ${fmtN(others)} ETFs from other issuers · <a href="#/holder/${el.dataset.cik}">full ETF holdings →</a></p>`;
  }

  // ---------- compare: custom groups of ETFs and competitors
  const MAXG = 8;  // eight categorical slots, fixed order (CVD-validated palette)
  const PRESETS = [
    ["S&P 500", ["IVV", "SPY", "VOO", "SPYM", "SPLG", "RSP"]],  // SPLG was renamed SPYM in 2025
    ["Total US market", ["VTI", "ITOT", "SCHB", "SPTM"]],
    ["Nasdaq-100", ["QQQ", "QQQM"]],
    ["Spot bitcoin", ["IBIT", "FBTC", "GBTC", "ARKB", "BITB", "BTC", "HODL"]],
    ["Gold", ["GLD", "IAU", "GLDM", "SGOL", "AAAU"]],
    ["US aggregate bond", ["AGG", "BND", "SCHZ", "SPAB"]],
    ["Developed ex-US", ["VEA", "IEFA", "EFA", "SCHF", "SPDW"]],
    ["Emerging markets", ["VWO", "IEMG", "EEM", "SCHE", "SPEM"]],
    ["Dividend", ["SCHD", "VYM", "DVY", "HDV", "DGRO"]],
    ["T-bills / short Treasuries", ["SGOV", "BIL", "SHV", "USFR", "TFLO"]],
  ];
  const cmp = { key: "", sel: 0, view: "all", sort: { k: "total", dir: -1 }, q: "", limit: 100 };
  const color = k => `var(--s${k + 1})`;
  const swatch = k => `<span class="sw" style="background:${color(k)}"></span>`;
  const cmpHash = (ts, name) => "#/compare?t=" + ts.map(encodeURIComponent).join(",") + (name ? "&n=" + encodeURIComponent(name) : "");

  // generic words and brand names say nothing about what a fund holds
  const STOP = new Set(["ETF", "ETFS", "TRUST", "TR", "FUND", "FD", "SHARES", "SHS", "INDEX", "THE", "OF", "AND", "US", "U", "S",
    "SELECT", "SECTOR", "SPDR", "SS", "STATE", "STREET", "ISHARES", "ISHRS", "VANGUARD", "VNGRD", "INVESCO", "SCHWAB",
    "FIDELITY", "PROSHARES", "DIREXION", "WISDOMTREE", "VANECK", "FIRST", "PORTFOLIO", "PRT", "ETF-USD", "USD"]);
  const words = e => new Set(e.n.toUpperCase().replace(/[^A-Z0-9&+ ]/g, " ").split(/\s+/)
    .filter(w => w && !STOP.has(w) && w.toLowerCase() !== e.i.toLowerCase() && !w.startsWith(e.i.toUpperCase().slice(0, 5))));
  function competitors(ts) {
    // name-token overlap within the same asset class and leverage flag, weighted toward widely held funds
    const base = ts.map(t => ETF[t]).filter(Boolean);
    if (!base.length) return [];
    const bw = base.map(words);
    return INDEX.etfs.filter(e => !ts.includes(e.t) && e.h > 0 && base.some(b => b.a === e.a && b.l === e.l)).map(e => {
      const w = words(e);
      const sim = Math.max(...bw.map(b => { let n = 0; w.forEach(x => b.has(x) && n++); return n / Math.max(1, Math.min(w.size, b.size)); }));
      return [sim * Math.log10(10 + e.h), sim, e];
    }).filter(x => x[1] >= 0.5).sort((a, b) => b[0] - a[0]).slice(0, 8).map(x => x[2]);
  }

  async function renderCompare(params) {
    const ts = [...new Set((params.get("t") || "").split(",").map(s => decodeURIComponent(s).trim().toUpperCase()).filter(t => ETF[t]))].slice(0, MAXG);
    const name = params.get("n") || "";
    document.title = (name || "Compare ETFs") + " · 13F holders";
    const groups = loadScreens().filter(x => x.type === "compare");
    if (ts.length >= 2) markSeen({ type: "compare", t: ts });
    const presets = PRESETS.map(([n, list]) => [n, list.filter(t => ETF[t])]).filter(([, l]) => l.length >= 2);
    const sugg = competitors(ts);
    app.innerHTML = `
      <p class="muted"><a href="#/">All ETFs</a></p>
      <h1>${name ? esc(name) : "Compare ETFs"}</h1>
      <p class="sub">Put a fund next to its competitors and see who holds what, according to 13F filings. Up to ${MAXG} funds. The link in your address bar reproduces this comparison.</p>
      <div class="card">
        <div class="chips">${ts.map((t, k) => `<span class="chip">${swatch(k)}<a href="#/${esc(t)}"><b>${esc(shownTk(ETF[t]))}</b></a> <span class="muted">${esc(ETF[t].n)}</span><button data-rm="${esc(t)}" aria-label="Remove ${esc(t)}">×</button></span>`).join("")}
          ${ts.length < MAXG ? `<span class="addwrap"><input id="cadd" type="search" placeholder="${ts.length ? "Add a competitor…" : "Add an ETF by ticker or name…"}" autocomplete="off"><ul id="csug" class="dd" hidden></ul></span>` : `<span class="muted">Group is full (${MAXG} max)</span>`}
        </div>
        ${sugg.length && ts.length < MAXG ? `<div class="sugg"><span class="muted">Suggested competitors:</span> ${sugg.map(e => `<button class="pill" data-add="${esc(e.t)}">+ ${esc(shownTk(e))} <span class="muted">${esc(e.n)}</span></button>`).join("")}</div>` : ""}
        <div class="grp">
          ${ts.length >= 2 ? `<input id="gname" placeholder="Name this group" value="${esc(name)}"><button class="btn" id="gsave">Save group</button><button class="btn" id="galert" title="Get a report on GitHub each quarter">🔔 Alert me each quarter</button>` : ""}
          ${ts.length ? `<button class="btn" id="gclear">Clear</button>` : ""}
          ${ts.length >= 2 ? `<label class="muted">Find prospects for <select id="gpros"><option value="">choose your fund…</option>${ts.map(t => `<option value="${esc(t)}">${esc(shownTk(ETF[t]))}</option>`).join("")}<option value="__launch">a new fund like these</option></select></label>` : ""}
          <span id="gmsg" class="muted"></span>
        </div>
        ${groups.length ? `<div class="sugg"><span class="muted">Your saved groups:</span> ${groups.map(g => `<span class="pill"><a href="${cmpHash(g.t, g.name)}">${esc(g.name)}</a> <span class="muted">${g.t.length}</span><button data-del="${g.id}" aria-label="Delete ${esc(g.name)}">×</button></span>`).join("")} <a class="small" href="#/saved">All saved screens →</a></div>` : ""}
        ${presets.length ? `<div class="sugg"><span class="muted">Start from a preset:</span> ${presets.map(([n, l]) => `<a class="pill" href="${cmpHash(l, n)}">${esc(n)} <span class="muted">${l.length}</span></a>`).join("")}</div>` : ""}
      </div>
      <div id="cres">${ts.length < 2 ? `<p class="muted">Add at least two ETFs to compare.</p>` : `<p class="muted">Loading ${ts.length} funds…</p>`}</div>`;

    const setTs = (list, nm = name) => { location.hash = cmpHash(list, nm); };
    app.querySelectorAll("[data-rm]").forEach(b => b.addEventListener("click", () => setTs(ts.filter(t => t !== b.dataset.rm))));
    app.querySelectorAll("[data-add]").forEach(b => b.addEventListener("click", () => setTs([...ts, b.dataset.add])));
    $("#gclear")?.addEventListener("click", () => setTs([], ""));
    $("#gpros")?.addEventListener("change", e => {
      const v = e.target.value; if (!v) return;
      location.hash = v === "__launch" ? prosHash("", ts) : prosHash(v, ts.filter(t => t !== v));
    });
    $("#gsave")?.addEventListener("click", () => {
      const nm = $("#gname").value.trim() || ts.join(" vs ");
      $("#gmsg").textContent = upsertScreen({ type: "compare", name: nm, t: ts }) ? "Saved in this browser (see Saved)." : "Couldn't save here (browser storage is off); bookmark the link instead.";
      history.replaceState(null, "", cmpHash(ts, nm)); updateNavBadge();
    });
    $("#galert")?.addEventListener("click", () => {
      const nm = $("#gname").value.trim() || ts.join(" vs ");
      upsertScreen({ type: "compare", name: nm, t: ts }); updateNavBadge();
      window.open(alertUrl({ type: "compare", name: nm, t: ts }), "_blank", "noopener");
      $("#gmsg").textContent = "Saved. Submit the GitHub issue that just opened to switch the alert on.";
    });
    app.querySelectorAll("[data-del]").forEach(b => b.addEventListener("click", e => {
      e.preventDefault(); saveScreens(loadScreens().filter(x => x.id !== b.dataset.del)); updateNavBadge(); renderCompare(params);
    }));
    const inp = $("#cadd"), dd = $("#csug");
    if (inp) {
      let items = [], idx = 0;
      const draw = () => {
        const q = inp.value.trim().toLowerCase();
        items = !q ? [] : INDEX.etfs.filter(e => !ts.includes(e.t) && ((!e.nt && e.t.toLowerCase().startsWith(q)) || e.n.toLowerCase().includes(q) || e.c.toLowerCase().startsWith(q)))
          .sort((a, b) => ((b.t.toLowerCase() === q) - (a.t.toLowerCase() === q)) || ((b.t.toLowerCase().startsWith(q)) - (a.t.toLowerCase().startsWith(q))) || b.v - a.v).slice(0, 8);
        idx = 0;
        dd.innerHTML = items.map((e, i) => `<li data-t="${esc(e.t)}" aria-selected="${i === idx}"><b>${esc(shownTk(e))}</b><span>${esc(e.n)} <span class="muted">· ${fmtN(e.h)} holders</span></span></li>`).join("");
        dd.hidden = !items.length;
      };
      inp.addEventListener("input", draw);
      inp.addEventListener("keydown", e => {
        if (e.key === "Enter" && items[idx]) setTs([...ts, items[idx].t]);
        else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          idx = Math.max(0, Math.min(items.length - 1, idx + (e.key === "ArrowDown" ? 1 : -1)));
          dd.querySelectorAll("li").forEach((li, i) => li.setAttribute("aria-selected", i === idx)); e.preventDefault();
        }
      });
      dd.addEventListener("mousedown", e => { const li = e.target.closest("li"); if (li) setTs([...ts, li.dataset.t]); });
      inp.addEventListener("blur", () => setTimeout(() => (dd.hidden = true), 150));
      if (!ts.length) inp.focus();
    }
    if (ts.length < 2) return;

    let files;
    try { files = await Promise.all(ts.map(loadETF)); }
    catch (e) { $("#cres").innerHTML = `<div class="warn">Couldn't load data for one of these funds.</div>`; return; }
    const key = ts.join(",");
    if (cmp.key !== key) Object.assign(cmp, { key, sel: INDEX.periods.length - 1, view: "all", q: "", limit: 100, sort: { k: "total", dir: -1 } });
    drawCompare(ts, files);
  }

  function lineChart(labels, series, { fmt = fmtShort, tipFmt = fmtN, sel = -1, onPick, max } = {}) {
    // one shared axis; 2px lines, 8px markers, crosshair snaps to the quarter; legend lives outside
    const W = 520, H = 210, m = { l: 46, r: 12, t: 12, b: 24 };
    const iw = W - m.l - m.r, ih = H - m.t - m.b;
    const top = max ?? niceMax(Math.max(1e-9, ...series.flatMap(s => s.values.map(v => v || 0))));
    const x = i => m.l + (labels.length === 1 ? iw / 2 : (iw * i) / (labels.length - 1));
    const y = v => m.t + ih - (v / top) * ih;
    let s = `<svg viewBox="0 0 ${W} ${H}" role="img">`;
    for (const t of [0, top / 2, top]) s += `<line class="gl" x1="${m.l}" x2="${W - m.r}" y1="${y(t)}" y2="${y(t)}"/><text class="ax" x="${m.l - 6}" y="${y(t) + 4}" text-anchor="end">${fmt(t)}</text>`;
    const every = Math.ceil(labels.length / 8);
    labels.forEach((lab, i) => { if (i % every === 0 || i === labels.length - 1) s += `<text class="ax" x="${x(i)}" y="${H - 6}" text-anchor="middle">${lab}</text>`; });
    if (sel >= 0) s += `<line class="selline" x1="${x(sel)}" x2="${x(sel)}" y1="${m.t}" y2="${m.t + ih}"/>`;
    series.forEach(se => {
      const pts = se.values.map((v, i) => v == null ? null : [x(i), y(v)]);
      let d = "", pen = false;
      pts.forEach(p => { if (!p) { pen = false; return; } d += (pen ? "L" : "M") + p[0].toFixed(1) + "," + p[1].toFixed(1); pen = true; });
      s += `<path d="${d}" fill="none" stroke="${se.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
      pts.forEach(p => { if (p) s += `<circle cx="${p[0]}" cy="${p[1]}" r="4" fill="${se.color}" stroke="var(--surface)" stroke-width="2"/>`; });
    });
    s += `<line class="xhair" x1="0" x2="0" y1="${m.t}" y2="${m.t + ih}" visibility="hidden"/><rect class="hit" x="${m.l - 10}" y="${m.t}" width="${iw + 20}" height="${ih}"/></svg>`;
    const div = document.createElement("div");
    div.className = "chart";
    div.innerHTML = s;
    const svg = div.querySelector("svg"), xh = div.querySelector(".xhair"), hit = div.querySelector(".hit");
    const idxAt = e => { const r = svg.getBoundingClientRect(), px = (e.clientX - r.left) * W / r.width; return Math.max(0, Math.min(labels.length - 1, Math.round((px - m.l) / (labels.length > 1 ? iw / (labels.length - 1) : 1)))); };
    hit.addEventListener("mousemove", e => {
      const i = idxAt(e); xh.setAttribute("x1", x(i)); xh.setAttribute("x2", x(i)); xh.setAttribute("visibility", "visible");
      const rows = series.map(se => [se, se.values[i]]).sort((a, b) => (b[1] ?? -1) - (a[1] ?? -1));
      showTip(e, `<b>${labels[i]}</b>` + rows.map(([se, v]) => `<div class="trow"><span class="lk" style="background:${se.color}"></span><span class="tv">${tipFmt(v)}</span><span class="muted">${esc(se.name)}</span></div>`).join(""));
    });
    hit.addEventListener("mouseleave", () => { xh.setAttribute("visibility", "hidden"); hideTip(); });
    if (onPick) hit.addEventListener("click", e => onPick(idxAt(e)));
    return div;
  }

  function drawCompare(ts, files) {
    const P = INDEX.periods, nP = P.length, j = cmp.sel, K = ts.length;
    // holder union: cik -> {name, sh: [K][nP]}
    const H = new Map();
    files.forEach((d, k) => d.holders.forEach(([cik, name, sh]) => {
      let h = H.get(cik);
      if (!h) H.set(cik, h = { cik, name, sh: ts.map(() => Array(nP).fill(null)) });
      h.sh[k] = sh;
    }));
    const px = files.map(d => d.px);
    const val = (k, sh, i) => (sh[i] || 0) * (px[k][i] || 0);
    const totV = P.map((_, i) => files.reduce((a, d) => a + d.totals[i].value, 0));
    const share = files.map((d, k) => P.map((_, i) => totV[i] ? d.totals[i].value / totV[i] * 100 : null));

    // per-fund summary for quarter j
    const summ = files.map((d, k) => {
      let nw = 0, ex = 0, flow = 0;
      if (j > 0) H.forEach(h => {
        const a = h.sh[k][j - 1], b = h.sh[k][j];
        if (b > 0 && !(a > 0)) nw++;
        if (a > 0 && b === 0) ex++;
        if (a != null && b != null) flow += ((b || 0) - (a || 0)) * (px[k][j] || 0);  // at this quarter's price: no market move
      });
      const T = d.totals[j], Tp = j > 0 ? d.totals[j - 1] : null;
      return { k, t: ts[k], e: ETF[ts[k]], h: T.holders, dh: Tp ? T.holders - Tp.holders : null, v: T.value, sh: share[k][j],
               dsh: j > 0 && share[k][j - 1] != null ? share[k][j] - share[k][j - 1] : null, nw, ex, flow: j > 0 ? flow : null };
    });

    // holders at j (and switchers between j-1 and j)
    const rows = [];
    H.forEach(h => {
      const v = ts.map((_, k) => val(k, h.sh[k], j));
      const dv = ts.map((_, k) => j > 0 && h.sh[k][j] != null && h.sh[k][j - 1] != null ? ((h.sh[k][j] || 0) - (h.sh[k][j - 1] || 0)) * (px[k][j] || 0) : 0);
      const n = v.filter(x => x > 0).length;
      const out = dv.map((x, k) => [k, x]).filter(([, x]) => x < 0), inn = dv.map((x, k) => [k, x]).filter(([, x]) => x > 0);
      const sw = out.length > 0 && inn.length > 0;
      if (n === 0 && !out.length) return;
      rows.push({ cik: h.cik, name: h.name, sh: h.sh, v, dv, n, total: v.reduce((a, b) => a + b, 0), sw, out, inn,
                  moved: sw ? Math.min(-out.reduce((a, [, x]) => a + x, 0), inn.reduce((a, [, x]) => a + x, 0)) : 0 });
    });
    // overlap at j
    const sets = ts.map((_, k) => new Set(rows.filter(r => r.v[k] > 0).map(r => r.cik)));
    // net shifts between funds among switchers: split each holder's outflow across its inflows
    const shift = ts.map(() => ts.map(() => 0));
    rows.filter(r => r.sw).forEach(r => {
      const tin = r.inn.reduce((a, [, x]) => a + x, 0), tout = -r.out.reduce((a, [, x]) => a + x, 0), moved = Math.min(tin, tout);
      r.out.forEach(([a, xo]) => r.inn.forEach(([b, xi]) => { shift[a][b] += moved * (-xo / tout) * (xi / tin); }));
    });
    const counts = { all: rows.filter(r => r.n > 0).length, multi: rows.filter(r => r.n >= 2).length, single: rows.filter(r => r.n === 1).length, sw: rows.filter(r => r.sw).length };
    const q = cmp.q.toLowerCase();
    let view = rows.filter(r => (cmp.view === "all" ? r.n > 0 : cmp.view === "multi" ? r.n >= 2 : cmp.view === "single" ? r.n === 1 : r.sw)
      && (!q || r.name.toLowerCase().includes(q) || r.cik.includes(q)));
    const { k: sk, dir } = cmp.sort;
    const keyOf = r => sk === "name" ? r.name : sk === "total" ? r.total : sk === "n" ? r.n : sk === "moved" ? r.moved : r.v[+sk.slice(1)];
    view.sort((a, b) => { const x = keyOf(a), y = keyOf(b); return (typeof x === "string" ? x.localeCompare(y) : x - y) * dir; });
    const shown = view.slice(0, cmp.limit), arrow = key => key === sk ? (dir > 0 ? " ↑" : " ↓") : "";
    const pp = v => v == null ? "–" : (v > 0 ? "+" : "") + v.toFixed(1) + " pp";
    const tk = k => esc(shownTk(ETF[ts[k]]));
    const legend = `<div class="legend">${ts.map((t, k) => `<span><span class="lk" style="background:${color(k)}"></span>${tk(k)}</span>`).join("")}</div>`;

    $("#cres").innerHTML = `
      <div class="toolbar"><label>Quarter <select id="cpsel">${P.map((p, i) => `<option value="${i}" ${i === j ? "selected" : ""}>${p}${i === nP - 1 ? " (latest)" : ""}</option>`).join("")}</select></label>
        <span class="muted">${fmtN(H.size)} managers have held at least one of these funds since ${P[0]}</span></div>
      <div class="card"><h2>Head to head · ${P[j]}</h2>
        <table><thead><tr><th class="l">Fund</th><th class="l">Issuer</th><th>13F holders</th><th>Δ holders</th><th>New / exited</th><th>Value held</th>
          <th>Share of group</th><th>Δ share</th>${j > 0 ? `<th title="Change in shares held by 13F filers × this quarter's price, so market moves are excluded">Net 13F buying</th>` : ""}</tr></thead><tbody>
        ${summ.map(s => `<tr><td class="l">${swatch(s.k)}<a href="#/${esc(s.t)}"><b>${tk(s.k)}</b></a> <span class="muted">${esc(s.e.n)}</span></td><td class="l">${esc(s.e.i)}</td>
          <td>${fmtN(s.h)}</td><td class="${cls(s.dh)}">${s.dh == null ? "–" : (s.dh > 0 ? "+" : "") + fmtN(s.dh)}</td>
          <td>${j > 0 ? `<span class="up">+${fmtN(s.nw)}</span> / <span class="down">−${fmtN(s.ex)}</span>` : "–"}</td>
          <td>${fmtUSD(s.v)}</td><td>${s.sh == null ? "–" : s.sh.toFixed(1) + "%"}</td><td class="${cls(s.dsh)}">${pp(s.dsh)}</td>
          ${j > 0 ? `<td class="${cls(s.flow)}">${s.flow == null ? "–" : (s.flow > 0 ? "+" : s.flow < 0 ? "−" : "") + fmtUSD(Math.abs(s.flow))}</td>` : ""}</tr>`).join("")}
        </tbody></table></div>
      <div class="charts">
        <div class="card"><h2>Share of the group's 13F value</h2>${legend}<div id="cc1"></div></div>
        <div class="card"><h2>Number of 13F holders</h2>${legend}<div id="cc2"></div></div>
      </div>
      <div class="charts">
        <div class="card"><h2>Holder overlap · ${P[j]}</h2>
          <p class="muted small">Share of each row fund's holders that also hold the column fund.</p>
          <table class="matrix"><thead><tr><th></th>${ts.map((t, k) => `<th>${swatch(k)}${tk(k)}</th>`).join("")}</tr></thead><tbody>
          ${ts.map((t, a) => `<tr><th class="l">${swatch(a)}${tk(a)}</th>${ts.map((u, b) => {
            if (a === b) return `<td class="diag">${fmtN(sets[a].size)}</td>`;
            let n = 0; sets[a].forEach(c => sets[b].has(c) && n++);
            const p = sets[a].size ? n / sets[a].size * 100 : 0;
            return `<td style="background:color-mix(in srgb, var(--s1) ${Math.round(p * 0.55)}%, transparent)" title="${fmtN(n)} of ${fmtN(sets[a].size)} ${esc(shownTk(ETF[t]))} holders also hold ${esc(shownTk(ETF[u]))}">${p.toFixed(0)}%</td>`;
          }).join("")}</tr>`).join("")}</tbody></table>
          <p class="muted small">${fmtN(counts.multi)} managers hold 2 or more of these funds; ${fmtN(counts.single)} hold just one.</p></div>
        <div class="card"><h2>Money moving between these funds${j > 0 ? ` · ${P[j - 1]} → ${P[j]}` : ""}</h2>
          ${j === 0 ? `<p class="muted">Pick a later quarter to see switching.</p>` : `
          <p class="muted small">From ${fmtN(counts.sw)} managers who cut one of these funds and added another in the same quarter, at ${P[j]} prices. Rows: from · columns: to.</p>
          <table class="matrix"><thead><tr><th class="l">From \\ to</th>${ts.map((t, k) => `<th>${swatch(k)}${tk(k)}</th>`).join("")}</tr></thead><tbody>
          ${ts.map((t, a) => `<tr><th class="l">${swatch(a)}${tk(a)}</th>${ts.map((u, b) => a === b ? `<td class="diag">·</td>` : `<td>${shift[a][b] >= 5e5 ? fmtUSD(shift[a][b]) : "–"}</td>`).join("")}</tr>`).join("")}
          </tbody></table>
          <p class="muted small">Net: ${ts.map((t, k) => { const net = shift.reduce((a, r) => a + r[k], 0) - shift[k].reduce((a, x) => a + x, 0); return `${tk(k)} <span class="${cls(net)}">${net >= 0 ? "+" : "−"}${fmtUSD(Math.abs(net))}</span>`; }).join(" · ")}</p>`}
        </div>
      </div>
      <div class="card">
        <div class="toolbar">
          <div class="seg" role="group" aria-label="Filter managers">
            ${[["all", "All holders"], ["multi", "Hold 2+"], ["single", "Hold just one"], ["sw", "Switchers"]].filter(([v]) => v !== "sw" || j > 0)
              .map(([v, lab]) => `<button data-cv="${v}" aria-pressed="${cmp.view === v}">${lab}<span class="n">${fmtN(counts[v])}</span></button>`).join("")}
          </div>
          <input id="cq" type="search" placeholder="Filter managers by name or CIK" value="${esc(cmp.q)}">
          <button class="btn" id="ccsv">Download CSV</button>
        </div>
        <table><thead><tr><th class="l" data-ck="name">Manager${arrow("name")}</th>
          ${ts.map((t, k) => `<th data-ck="v${k}">${swatch(k)}${tk(k)}${arrow("v" + k)}</th>`).join("")}
          <th data-ck="total">Total${arrow("total")}</th><th data-ck="n">Funds${arrow("n")}</th>${cmp.view === "sw" ? `<th data-ck="moved">Switched${arrow("moved")}</th>` : ""}</tr></thead><tbody>
          ${shown.map(r => `<tr><td class="l"><a href="#/holder/${r.cik}">${title(r.name)}</a></td>
            ${ts.map((t, k) => { const v = r.v[k], d = r.dv[k], big = Math.abs(d) >= Math.max(1e5, 0.02 * Math.max(v, Math.abs(d)));
              return `<td>${v > 0 ? fmtUSD(v) : (r.sh[k][j] === 0 && r.sh[k][j - 1] > 0 ? '<span class="down">exited</span>' : '<span class="muted">–</span>')}${j > 0 && big && v > 0 ? ` <span class="${cls(d)} delta">${d > 0 ? "▲" : "▼"}</span>` : ""}</td>`; }).join("")}
            <td><b>${fmtUSD(r.total)}</b></td><td>${r.n}</td>${cmp.view === "sw" ? `<td>${fmtUSD(r.moved)}</td>` : ""}</tr>`).join("") || `<tr><td class="l" colspan="${K + 4}">No managers match.</td></tr>`}
        </tbody></table>
        ${view.length > shown.length ? `<div class="more"><button id="cmore">Show more (${fmtN(view.length - shown.length)} remaining)</button></div>` : ""}
        <p class="muted small">▲▼ = position in that fund rose or fell versus ${j > 0 ? P[j - 1] : "the prior quarter"} (by ≥2% or $100K). Values are shares × the fund's quarter-end price.</p>
      </div>`;

    const pick = i => { cmp.sel = i; cmp.limit = 100; drawCompare(ts, files); };
    $("#cc1").append(lineChart(P, ts.map((t, k) => ({ name: shownTk(ETF[t]), color: color(k), values: share[k] })),
      { sel: j, fmt: v => v.toFixed(0) + "%", tipFmt: v => v == null ? "–" : v.toFixed(1) + "%", onPick: pick }));
    $("#cc2").append(lineChart(P, ts.map((t, k) => ({ name: shownTk(ETF[t]), color: color(k), values: files[k].totals.map(x => x.holders) })),
      { sel: j, tipFmt: v => fmtN(v) + " holders", onPick: pick }));
    $("#cpsel").addEventListener("change", e => pick(+e.target.value));
    $("#cres").querySelectorAll("[data-cv]").forEach(b => b.addEventListener("click", () => {
      cmp.view = b.dataset.cv; cmp.limit = 100; if (cmp.view === "sw") cmp.sort = { k: "moved", dir: -1 }; else if (cmp.sort.k === "moved") cmp.sort = { k: "total", dir: -1 }; drawCompare(ts, files);
    }));
    $("#cres").querySelectorAll("th[data-ck]").forEach(th => th.addEventListener("click", () => {
      const key = th.dataset.ck; cmp.sort = { k: key, dir: cmp.sort.k === key ? -cmp.sort.dir : (key === "name" ? 1 : -1) }; drawCompare(ts, files);
    }));
    const cq = $("#cq");
    cq.addEventListener("input", () => { cmp.q = cq.value; cmp.limit = 100; drawCompare(ts, files); const n = $("#cq"); n.focus(); n.setSelectionRange(n.value.length, n.value.length); });
    $("#cmore")?.addEventListener("click", () => { cmp.limit += 200; drawCompare(ts, files); });
    $("#ccsv").addEventListener("click", () => {
      const head = ["cik", "manager", ...ts.map(t => `${t}_value_${P[j]}`), ...(j > 0 ? ts.map(t => `${t}_change_${P[j - 1]}_to_${P[j]}`) : []), "total", "funds_held"];
      const lines = [head.join(",")].concat(view.map(r => [r.cik, `"${r.name.replace(/"/g, '""')}"`, ...r.v.map(Math.round), ...(j > 0 ? r.dv.map(Math.round) : []), Math.round(r.total), r.n].join(",")));
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
      a.download = `compare_${ts.join("_").replace(/\W/g, "_")}_${P[j]}.csv`; a.click();
    });
  }

  // ---------- prospects: who could buy my fund (or a fund I'm launching)?
  // Trading desks / market makers hold ETFs as inventory, not as allocators: hidden by default.
  const MM_RX = /\b(JANE STREET|CITADEL|SUSQUEHANNA|VIRTU|FLOW TRADERS|OPTIVER|IMC[- ]|HUDSON RIVER|WOLVERINE|GROUP ONE|BELVEDERE|SIMPLEX|AKUNA|PEAK6|GTS SECURITIES|XR SECURITIES|DRW|JUMP TRADING|TOWER RESEARCH|VIRTU|CTC|OLD MISSION|CUBIST|SG AMERICAS|BNP PARIBAS ARBITRAGE|GOLDMAN SACHS & CO|MORGAN STANLEY & CO|BARCLAYS CAPITAL|UBS SECURITIES|BOFA SECURITIES|CITIGROUP GLOBAL MARKETS|RBC CAPITAL MARKETS|SCOTIA CAPITAL|CANTOR|CLEAR STREET|GOLDENTREE|MARQUETTE|TWO SIGMA SECURITIES|MAVEN SECURITIES|QUANTLAB|HRT)\b/i;
  const STAR_KEY = "etf13f.stars";
  const loadStars = () => { try { return JSON.parse(localStorage.getItem(STAR_KEY) || "{}"); } catch (e) { return {}; } };
  const saveStars = s => { try { localStorage.setItem(STAR_KEY, JSON.stringify(s)); return true; } catch (e) { return false; } };
  const SEG = {
    conquest: ["Conquest", "Holds competitors, has never held your fund"],
    winback: ["Win back", "Held your fund before, now only holds competitors"],
    expand: ["Expand", "Holds both, but more in competitors"],
    loyal: ["Loyal", "Holds more of your fund than of competitors"],
    buying: ["Buying", "Added to these funds last quarter"],
    holding: ["Holding", "Holds these funds, little change last quarter"],
    selling: ["Selling", "Cut these funds last quarter"],
    seed: ["Issuer / seed", "The fund's own issuer or an affiliate (Schedule 13G), typically seed capital: not a buyer"],
  };
  const OPP = new Set(["conquest", "winback", "expand", "buying"]);
  const pst = { key: "", sel: 0, seg: "opp", q: "", limit: 50, hideMM: true, w: { size: 45, mom: 25, focus: 20, breadth: 10 } };
  const prosHash = (mine, ts, w, mm) => "#/prospects?" + (mine ? "mine=" + encodeURIComponent(mine) + "&" : "") + "t=" + ts.map(encodeURIComponent).join(",")
    + (w ? "&w=" + [w.size, w.mom, w.focus, w.breadth].join(",") : "") + (mm != null ? "&mm=" + (mm ? 1 : 0) : "");

  async function renderProspects(params) {
    const mineRaw = (params.get("mine") || "").trim().toUpperCase();
    const mine = ETF[mineRaw] ? mineRaw : "";
    const ts = [...new Set((params.get("t") || "").split(",").map(s => s.trim().toUpperCase()).filter(t => ETF[t] && t !== mine))].slice(0, MAXG);
    document.title = (mine ? `Prospects for ${mine}` : "Prospect finder") + " · 13F holders";
    const wq = (params.get("w") || "").split(",").map(Number);
    if (wq.length === 4 && wq.every(n => n >= 0 && n <= 100)) pst.w = { size: wq[0], mom: wq[1], focus: wq[2], breadth: wq[3] };
    if (params.get("mm") != null) pst.hideMM = params.get("mm") !== "0";
    const saved = loadScreens().find(x => x.type === "prospects" && screenKey(x) === screenKey({ type: "prospects", mine, t: ts }));
    if (ts.length) markSeen({ type: "prospects", mine, t: ts });
    const sugg = competitors(mine ? [mine, ...ts] : ts);
    const stars = loadStars(), starList = Object.entries(stars);
    app.innerHTML = `
      <h1>Prospect finder</h1>
      <p class="sub">Find managers who could buy your fund, based on who already holds its competitors. If you're launching a new fund, leave "your fund" empty and add the funds yours would compete with.</p>
      <div class="card">
        <div class="pgrid">
          <div><div class="lbl">Your fund <span class="muted">(optional)</span></div>
            <div class="chips">${mine ? `<span class="chip mine"><span class="sw" style="background:var(--text)"></span><a href="#/${esc(mine)}"><b>${esc(shownTk(ETF[mine]))}</b></a> <span class="muted">${esc(ETF[mine].n)}</span><button data-unmine aria-label="Remove your fund">×</button></span>`
              : `<span class="addwrap"><input id="pmine" type="search" placeholder="Your ETF (leave empty for a new launch)" autocomplete="off"><ul id="pmsug" class="dd" hidden></ul></span>`}</div></div>
          <div><div class="lbl">Competitors / comparable funds</div>
            <div class="chips">${ts.map((t, k) => `<span class="chip">${swatch(k)}<a href="#/${esc(t)}"><b>${esc(shownTk(ETF[t]))}</b></a> <span class="muted">${esc(ETF[t].n)}</span><button data-prm="${esc(t)}" aria-label="Remove ${esc(t)}">×</button></span>`).join("")}
              ${ts.length < MAXG ? `<span class="addwrap"><input id="padd" type="search" placeholder="Add a competitor…" autocomplete="off"><ul id="pasug" class="dd" hidden></ul></span>` : ""}</div></div>
        </div>
        ${sugg.length && ts.length < MAXG ? `<div class="sugg"><span class="muted">Suggested:</span> ${sugg.map(e => `<button class="pill" data-padd="${esc(e.t)}">+ ${esc(shownTk(e))} <span class="muted">${esc(e.n)}</span></button>`).join("")}</div>` : ""}
        ${ts.length ? `<div class="grp"><input id="psname" placeholder="Name this screen" value="${esc(saved ? saved.name : (mine ? mine + " prospects" : "Launch: " + ts.slice(0, 3).join(", ")))}">
          <button class="btn" id="pssave">${saved ? "Update saved screen" : "Save screen"}</button><button class="btn" id="psalert" title="Get a report on GitHub each quarter">🔔 Alert me each quarter</button>
          <span id="psmsg" class="muted"></span><a class="small" href="${cmpHash(mine ? [mine, ...ts] : ts)}">Compare these funds side by side →</a></div>` : ""}
      </div>
      ${starList.length ? `<div class="card starred"><h2>★ My prospects <span class="muted">(${starList.length}, saved in this browser)</span></h2>
        <div class="sugg">${starList.sort((a, b) => (b[1].ts || 0) - (a[1].ts || 0)).map(([cik, s]) => `<span class="pill star"><a href="#/holder/${cik}">${title(s.name)}</a><button data-unstar="${cik}" aria-label="Unstar">×</button></span>`).join("")}</div>
        <p class="small"><a href="#" id="starcsv">Download my prospects (CSV)</a></p></div>` : ""}
      <div id="pres">${ts.length ? `<p class="muted">Loading ${ts.length + (mine ? 1 : 0)} funds…</p>` : `<p class="muted">Add at least one competitor or comparable fund to find prospects.</p>`}</div>`;

    const setP = (m, list) => { location.hash = prosHash(m, list); };
    const curScreen = () => ({ type: "prospects", name: ($("#psname").value.trim() || (mine ? mine + " prospects" : "Launch prospects")), mine, t: ts, w: { ...pst.w }, mm: pst.hideMM });
    $("#pssave")?.addEventListener("click", () => { $("#psmsg").textContent = upsertScreen(curScreen()) ? "Saved in this browser (see Saved)." : "Couldn't save: browser storage is off."; updateNavBadge(); });
    $("#psalert")?.addEventListener("click", () => {
      const sc = curScreen(); upsertScreen(sc); updateNavBadge();
      window.open(alertUrl(sc), "_blank", "noopener");
      $("#psmsg").textContent = "Saved. Submit the GitHub issue that just opened to switch the alert on.";
    });
    app.querySelector("[data-unmine]")?.addEventListener("click", () => setP("", ts));
    app.querySelectorAll("[data-prm]").forEach(b => b.addEventListener("click", () => setP(mine, ts.filter(t => t !== b.dataset.prm))));
    app.querySelectorAll("[data-padd]").forEach(b => b.addEventListener("click", () => setP(mine, [...ts, b.dataset.padd])));
    app.querySelectorAll("[data-unstar]").forEach(b => b.addEventListener("click", () => { const s = loadStars(); delete s[b.dataset.unstar]; saveStars(s); renderProspects(params); }));
    $("#starcsv")?.addEventListener("click", e => {
      e.preventDefault();
      const s = loadStars(), lines = ["cik,manager,starred_on,context"].concat(Object.entries(s).map(([cik, x]) =>
        [cik, `"${(x.name || "").replace(/"/g, '""')}"`, x.ts ? new Date(x.ts).toISOString().slice(0, 10) : "", `"${(x.ctx || "").replace(/"/g, '""')}"`].join(",")));
      const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" })); a.download = "my_prospects.csv"; a.click();
    });
    const ac = (inp, dd, onPick, exclude) => {
      if (!inp) return;
      let items = [], idx = 0;
      inp.addEventListener("input", () => {
        const q = inp.value.trim().toLowerCase();
        items = !q ? [] : INDEX.etfs.filter(e => !exclude.includes(e.t) && ((!e.nt && e.t.toLowerCase().startsWith(q)) || e.n.toLowerCase().includes(q)))
          .sort((a, b) => ((b.t.toLowerCase() === q) - (a.t.toLowerCase() === q)) || (b.t.toLowerCase().startsWith(q) - a.t.toLowerCase().startsWith(q)) || b.v - a.v).slice(0, 8);
        idx = 0;
        dd.innerHTML = items.map((e, i) => `<li data-t="${esc(e.t)}" aria-selected="${i === idx}"><b>${esc(shownTk(e))}</b><span>${esc(e.n)} <span class="muted">· ${fmtN(e.h)} holders</span></span></li>`).join("");
        dd.hidden = !items.length;
      });
      inp.addEventListener("keydown", e => {
        if (e.key === "Enter" && items[idx]) onPick(items[idx].t);
        else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          idx = Math.max(0, Math.min(items.length - 1, idx + (e.key === "ArrowDown" ? 1 : -1)));
          dd.querySelectorAll("li").forEach((li, i) => li.setAttribute("aria-selected", i === idx)); e.preventDefault();
        }
      });
      dd.addEventListener("mousedown", e => { const li = e.target.closest("li"); if (li) onPick(li.dataset.t); });
      inp.addEventListener("blur", () => setTimeout(() => (dd.hidden = true), 150));
    };
    ac($("#pmine"), $("#pmsug"), t => setP(t, ts.filter(x => x !== t)), ts);
    ac($("#padd"), $("#pasug"), t => setP(mine, [...ts, t]), mine ? [mine, ...ts] : ts);
    if (!ts.length) { (mine ? $("#padd") : $("#pmine"))?.focus(); return; }

    let files, own = null;
    try {
      [files, own] = await Promise.all([Promise.all(ts.map(loadETF)), mine ? loadETF(mine) : Promise.resolve(null)]);
      if (!FILERS) FILERS = await getJSON("data/filers.json");
    } catch (e) { $("#pres").innerHTML = `<div class="warn">Couldn't load data for one of these funds.</div>`; return; }
    const key = mine + "|" + ts.join(",");
    if (pst.key !== key) Object.assign(pst, { key, sel: INDEX.periods.length - 1, seg: "opp", q: "", limit: 50 });
    drawProspects(mine, ts, files, own);
  }

  function drawProspects(mine, ts, files, own) {
    const P = INDEX.periods, nP = P.length, j = pst.sel, latest = j === nP - 1;
    const wallet = new Map(FILERS.map(f => [f[0], f[3]]));  // total ETF value, latest quarter
    const M = new Map();
    const rec = (cik, name) => { let r = M.get(cik); if (!r) M.set(cik, r = { cik, name, comp: ts.map(() => Array(nP).fill(null)), own: Array(nP).fill(null) }); return r; };
    files.forEach((d, k) => d.holders.forEach(([cik, name, sh]) => { rec(cik, name).comp[k] = sh; }));
    if (own) own.holders.forEach(([cik, name, sh]) => { rec(cik, name).own = sh; });
    const px = files.map(d => d.px), opx = own ? own.px : null;
    // Schedule 13G: who owns 5%+ of which fund in this group; issuer/seed holders are not prospects
    const g13 = new Map();
    [...files.map((d, k) => [d, ts[k]]), ...(own ? [[own, mine]] : [])].forEach(([d, tk]) => (d.g13 || []).filter(r => !r.below).forEach(r => {
      const key = r.cik || r.f; (g13.get(key) || g13.set(key, []).get(key)).push({ ...r, tk });
    }));
    if (latest) g13.forEach((list, key) => {  // 5%+ holders that don't file 13F: add them as candidates
      if (M.has(key)) return;
      const r0 = rec(key, list[0].f); r0.only13g = true;
      list.forEach(g => { const k = ts.indexOf(g.tk); if (k >= 0 && g.sh) { r0.comp[k] = Array(nP).fill(null); r0.comp[k][j] = g.sh; } else if (g.tk === mine && g.sh) { r0.own = Array(nP).fill(null); r0.own[j] = g.sh; } });
    });
    const rows = [];
    M.forEach(r => {
      const vals = ts.map((_, k) => (r.comp[k][j] || 0) * (px[k][j] || 0));
      const compV = vals.reduce((a, b) => a + b, 0);
      const ownV = own ? (r.own[j] || 0) * (opx[j] || 0) : 0;
      if (compV <= 0 && !(own && ownV > 0)) return;
      let buy = 0, prevV = 0;
      if (j > 0) ts.forEach((_, k) => {
        const a = r.comp[k][j - 1], b = r.comp[k][j];
        if (a != null && b != null) buy += (b - a) * (px[k][j] || 0);
        prevV += (a || 0) * (px[k][j] || 0);
      });
      const ownBuy = own && j > 0 && r.own[j] != null && r.own[j - 1] != null ? (r.own[j] - r.own[j - 1]) * (opx[j] || 0) : 0;
      const held = vals.filter(v => v > 0).length;
      const everOwn = own ? r.own.slice(0, j).some(v => v > 0) : false;
      let seg;
      if (own) seg = compV <= 0 ? "loyal" : ownV > 0 ? (ownV < compV ? "expand" : "loyal") : everOwn ? "winback" : "conquest";
      else seg = j > 0 && buy > Math.max(1e5, 0.05 * compV) ? "buying" : j > 0 && buy < -Math.max(1e5, 0.05 * Math.max(compV, prevV)) ? "selling" : "holding";
      const gl = g13.get(r.cik) || [];
      if (gl.some(g => g.role === "issuer")) seg = "seed";
      const w = latest ? wallet.get(r.cik) : null;
      rows.push({ g13: gl, only13g: !!r.only13g, cik: r.cik, name: r.name, vals, compV, ownV, buy: j > 0 ? buy : null, ownBuy, held, seg, opp: OPP.has(seg),
                  focus: w ? (compV + ownV) / w * 100 : null, mm: MM_RX.test(r.name), r });
    });
    // score: each part scaled 0..1 across the candidate pool, then weighted
    const pool = rows.filter(x => x.compV > 0 && !(pst.hideMM && x.mm));
    // size = percentile rank of competitor holdings within this pool (spreads scores across 0..100)
    const sorted = pool.map(x => x.compV).sort((a, b) => a - b);
    const pctRank = v => { let lo = 0, hi = sorted.length; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] < v) lo = m + 1; else hi = m; } return sorted.length > 1 ? lo / (sorted.length - 1) : 1; };
    const W = pst.w, wsum = W.size + W.mom + W.focus + W.breadth || 1;
    rows.forEach(x => {
      const size = x.compV > 0 ? Math.min(1, pctRank(x.compV)) : 0;
      const mom = x.buy == null ? 0.5 : 0.5 + 0.5 * Math.max(-1, Math.min(1, x.buy / Math.max(x.compV, 1)));
      const focus = x.focus == null ? 0.5 : Math.min(1, x.focus / 10);  // 10%+ of ETF assets in this theme = full marks
      const breadth = ts.length > 1 ? (x.held - 1) / (ts.length - 1) : 1;
      let sc = (W.size * size + W.mom * mom + W.focus * focus + W.breadth * breadth) / wsum;
      if (x.seg === "expand") sc *= 0.75 + 0.25 * (x.compV / (x.compV + x.ownV));  // bigger gap, bigger opportunity
      if (x.seg === "loyal") sc *= 0.5;
      if (x.seg === "selling") sc *= 0.7;
      if (x.seg === "seed") sc = 0;
      x.score = Math.round(Math.max(0, Math.min(1, sc)) * 100);
      x.parts = { size, mom, focus, breadth };
    });
    const tk = k => esc(shownTk(ETF[ts[k]]));
    const why = x => {
      const bits = [];
      const top = x.vals.map((v, k) => [v, k]).filter(([v]) => v > 0).sort((a, b) => b[0] - a[0]).slice(0, 2);
      if (top.length) bits.push(top.map(([v, k]) => `${fmtUSD(v)} in ${tk(k)}`).join(" + "));
      if (x.buy != null && Math.abs(x.buy) >= 5e4) bits.push(`<span class="${cls(x.buy)}">${x.buy > 0 ? "added" : "cut"} ${fmtUSD(Math.abs(x.buy))} last quarter</span>`);
      if (x.focus != null && x.focus >= 0.5) bits.push(`${x.focus.toFixed(x.focus < 10 ? 1 : 0)}% of its ETF holdings in this theme`);
      if (x.g13.length) bits.push(x.g13.map(g => `owns ${fmtPctG(g.pct)} of ${esc(shownTk(ETF[g.tk]))} (13G)`).join(", "));
      if (own) bits.push(x.seg === "seed" ? "" : x.seg === "conquest" ? `has never held ${esc(mine)}` : x.seg === "winback" ? `sold out of ${esc(mine)}` : x.ownV > 0 ? `holds ${fmtUSD(x.ownV)} of ${esc(mine)}` : "");
      return bits.filter(Boolean).join(" · ");
    };
    const stars = loadStars();
    const base = rows.filter(x => !(pst.hideMM && x.mm));
    const counts = { opp: base.filter(x => x.opp).length, all: base.length, star: base.filter(x => stars[x.cik]).length };
    Object.keys(SEG).forEach(s => counts[s] = base.filter(x => x.seg === s).length);
    const q = pst.q.toLowerCase();
    let view = base.filter(x => (pst.seg === "all" ? true : pst.seg === "opp" ? x.opp : pst.seg === "star" ? stars[x.cik] : x.seg === pst.seg)
      && (!q || x.name.toLowerCase().includes(q) || x.cik.includes(q)));
    view.sort((a, b) => b.score - a.score || b.compV - a.compV);
    const top10 = base.filter(x => x.opp).sort((a, b) => b.score - a.score || b.compV - a.compV).slice(0, 10);
    const segs = (own ? ["conquest", "winback", "expand", "loyal"] : ["buying", "holding", "selling"]).concat(base.some(x => x.seg === "seed") ? ["seed"] : []);
    const mkts = files.reduce((a, d) => a + d.totals[j].value, 0);
    const card = (x, i) => `<div class="pcard ${stars[x.cik] ? "is-star" : ""}" data-cik="${x.cik}">
        <div class="ptop"><span class="rank">${i + 1}</span>${x.only13g ? `<b>${title(x.name)}</b>` : `<a href="#/holder/${x.cik}"><b>${title(x.name)}</b></a>`}
          <button class="starbtn" data-star="${x.cik}" aria-pressed="${!!stars[x.cik]}" title="${stars[x.cik] ? "Remove from" : "Add to"} my prospects">${stars[x.cik] ? "★" : "☆"}</button></div>
        <div class="pmeta"><span class="seg seg-${x.seg}" title="${SEG[x.seg][1]}">${SEG[x.seg][0]}</span><span class="score" title="Size ${Math.round(x.parts.size * 100)} · momentum ${Math.round(x.parts.mom * 100)} · focus ${Math.round(x.parts.focus * 100)} · breadth ${Math.round(x.parts.breadth * 100)}">Score <b>${x.score}</b></span></div>
        <div class="pwhy">${why(x)}</div></div>`;

    $("#pres").innerHTML = `
      <div class="toolbar"><label>Quarter <select id="ppsel">${P.map((p, i) => `<option value="${i}" ${i === j ? "selected" : ""}>${p}${i === nP - 1 ? " (latest)" : ""}</option>`).join("")}</select></label>
        <label class="chk"><input type="checkbox" id="pmm" ${pst.hideMM ? "checked" : ""}> Hide market makers and trading desks</label>
        <span class="muted">${fmtN(base.length)} managers hold these funds · ${fmtUSD(mkts)} in competitors${own ? ` · ${fmtUSD(own.totals[j].value)} in ${esc(mine)}` : ""}</span></div>
      <details class="card weights"><summary>Scoring weights <span class="muted">· size ${W.size} · momentum ${W.mom} · theme focus ${W.focus} · breadth ${W.breadth}</span></summary>
        <div class="wgrid">
          ${[["size", "Size", "How much they hold in these funds (percentile within this group)"], ["mom", "Momentum", "Net buying last quarter, relative to the position"],
             ["focus", "Theme focus", "Share of the manager's ETF holdings in these funds (latest quarter only)"], ["breadth", "Breadth", "How many of the funds they hold"]]
            .map(([k, lab, tip]) => `<label title="${tip}">${lab} <input type="range" min="0" max="100" step="5" value="${W[k]}" data-w="${k}"><span>${W[k]}</span></label>`).join("")}
        </div>
        <p class="muted small">Scores are relative to this group of funds. ${own ? "Expand prospects score higher the bigger their competitor position is versus yours; Loyal holders are halved." : "Managers who sold last quarter are marked down."}</p>
      </details>
      <div class="card"><h2>Top 10 prospects · ${P[j]}</h2>
        ${top10.length ? `<div class="pcards">${top10.map(card).join("")}</div>` : `<p class="muted">No opportunity managers found for this setup.</p>`}
      </div>
      <div class="card">
        <div class="toolbar">
          <div class="seg-f" role="group" aria-label="Filter">
            ${[["opp", "★ Opportunities"], ...segs.map(s => [s, SEG[s][0]]), ["all", "All"], ["star", "My prospects"]]
              .map(([v, lab]) => `<button data-ps="${v}" aria-pressed="${pst.seg === v}">${lab}<span class="n">${fmtN(counts[v] || 0)}</span></button>`).join("")}
          </div>
          <input id="pq" type="search" placeholder="Filter managers" value="${esc(pst.q)}">
          <button class="btn" id="pcsv">Download CSV</button>
        </div>
        <table class="ptable"><thead><tr><th></th><th class="l">#</th><th class="l">Manager</th><th>Score</th><th class="l">Segment</th>
          ${ts.map((t, k) => `<th>${swatch(k)}${tk(k)}</th>`).join("")}${own ? `<th>${esc(shownTk(ETF[mine]))}</th>` : ""}
          ${j > 0 ? `<th title="Net buying in the competitor funds, at this quarter's prices">Δ competitors</th>` : ""}<th title="Share of its ETF holdings in these funds">Focus</th></tr></thead><tbody>
          ${view.slice(0, pst.limit).map((x, i) => `<tr class="${stars[x.cik] ? "is-star" : x.opp ? "is-opp" : ""}">
            <td><button class="starbtn" data-star="${x.cik}" aria-pressed="${!!stars[x.cik]}" title="${stars[x.cik] ? "Remove from" : "Add to"} my prospects">${stars[x.cik] ? "★" : "☆"}</button></td>
            <td class="l muted">${i + 1}</td><td class="l">${x.only13g ? title(x.name) : `<a href="#/holder/${x.cik}">${title(x.name)}</a>`}${x.mm ? ' <span class="badge">trading desk</span>' : ""}${x.g13.length && x.seg !== "seed" ? ' <span class="badge g5">5%+ holder</span>' : ""}${x.only13g && x.seg !== "seed" ? ' <span class="badge" title="Found through Schedule 13G; not matched to a 13F filer">13G only</span>' : ""}<div class="pwhy small">${why(x)}</div></td>
            <td><b>${x.score}</b></td><td class="l"><span class="seg seg-${x.seg}" title="${SEG[x.seg][1]}">${SEG[x.seg][0]}</span></td>
            ${x.vals.map(v => `<td>${v > 0 ? fmtUSD(v) : '<span class="muted">–</span>'}</td>`).join("")}${own ? `<td>${x.ownV > 0 ? fmtUSD(x.ownV) : '<span class="muted">–</span>'}</td>` : ""}
            ${j > 0 ? `<td class="${cls(x.buy)}">${x.buy == null || Math.abs(x.buy) < 1 ? "–" : (x.buy > 0 ? "+" : "−") + fmtUSD(Math.abs(x.buy))}</td>` : ""}
            <td>${x.focus == null ? "–" : x.focus.toFixed(x.focus < 10 ? 1 : 0) + "%"}</td></tr>`).join("") || `<tr><td class="l" colspan="${ts.length + 7}">No managers match.</td></tr>`}
        </tbody></table>
        ${view.length > pst.limit ? `<div class="more"><button id="pmore">Show more (${fmtN(view.length - pst.limit)} remaining)</button></div>` : ""}
        <p class="muted small">Tinted rows are opportunities; ★ rows are firms you've starred. Focus uses each manager's total ETF holdings in the latest quarter.</p>
      </div>`;

    const redraw = () => drawProspects(mine, ts, files, own);
    $("#ppsel").addEventListener("change", e => { pst.sel = +e.target.value; pst.limit = 50; redraw(); });
    const syncUrl = () => history.replaceState(null, "", prosHash(mine, ts, pst.w, pst.hideMM));
    $("#pmm").addEventListener("change", e => { pst.hideMM = e.target.checked; syncUrl(); redraw(); });
    $("#pres").querySelectorAll("[data-w]").forEach(r => r.addEventListener("change", () => { pst.w[r.dataset.w] = +r.value; syncUrl(); redraw(); $("#pres details").open = true; }));
    $("#pres").querySelectorAll("[data-w]").forEach(r => r.addEventListener("input", () => { r.nextElementSibling.textContent = r.value; }));
    $("#pres").querySelectorAll("[data-ps]").forEach(b => b.addEventListener("click", () => { pst.seg = b.dataset.ps; pst.limit = 50; redraw(); }));
    $("#pmore")?.addEventListener("click", () => { pst.limit += 100; redraw(); });
    const pq = $("#pq");
    pq.addEventListener("input", () => { pst.q = pq.value; pst.limit = 50; redraw(); const n = $("#pq"); n.focus(); n.setSelectionRange(n.value.length, n.value.length); });
    $("#pres").querySelectorAll("[data-star]").forEach(b => b.addEventListener("click", () => {
      const s = loadStars(), cik = b.dataset.star, x = rows.find(r => r.cik === cik);
      if (s[cik]) delete s[cik]; else s[cik] = { name: x ? x.name : cik, ts: Date.now(), ctx: (mine ? mine + " vs " : "") + ts.join(",") };
      if (!saveStars(s)) console.warn("Could not save: browser storage is off.");
      renderProspectsKeepScroll();
    }));
    $("#pcsv").addEventListener("click", () => {
      const head = ["rank", "cik", "manager", "score", "segment", ...ts.map(t => `${t}_value`), ...(own ? [`${mine}_value`] : []), "net_buying_competitors", "focus_pct", "starred"];
      const lines = [head.join(",")].concat(view.map((x, i) => [i + 1, x.cik, `"${x.name.replace(/"/g, '""')}"`, x.score, SEG[x.seg][0], ...x.vals.map(Math.round),
        ...(own ? [Math.round(x.ownV)] : []), x.buy == null ? "" : Math.round(x.buy), x.focus == null ? "" : x.focus.toFixed(2), stars[x.cik] ? "yes" : ""].join(",")));
      const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([lines.join("\n")], { type: "text/csv" }));
      a.download = `prospects_${(mine || "launch")}_vs_${ts.join("_")}_${P[j]}.csv`.replace(/[^\w.-]/g, "_"); a.click();
    });
  }
  function renderProspectsKeepScroll() {
    const y = window.scrollY;
    renderProspects(new URLSearchParams(location.hash.split("?")[1] || "")).then(() => window.scrollTo(0, y));
  }

  // ---------- saved screens page
  function renderSaved() {
    document.title = "Saved screens · 13F holders";
    const list = loadScreens(), latest = INDEX.periods.at(-1), stars = Object.keys(loadStars()).length;
    const row = sc => `<tr><td class="l"><a href="${screenHash(sc)}"><b>${esc(sc.name)}</b></a><div class="muted small">${esc(screenDesc(sc))}</div></td>
      <td class="l">${sc.type === "compare" ? "Compare" : sc.mine ? "Prospects" : "Launch prospects"}</td>
      <td class="l">${sc.seen && sc.seen !== latest ? `<span class="nbadge">New: ${esc(latest)}</span> <span class="muted small">last opened on ${esc(sc.seen)} data</span>` : `<span class="muted">Up to date (${esc(latest)})</span>`}</td>
      <td class="l nowrap"><a class="btn" href="${screenHash(sc)}">Open</a> <a class="btn" href="${alertUrl(sc)}" target="_blank" rel="noopener" title="Opens a pre-filled GitHub issue in your private alerts repo">🔔 Alert</a> <button class="btn" data-sdel="${esc(sc.id)}">Delete</button></td></tr>`;
    app.innerHTML = `
      <h1>Saved screens</h1>
      <p class="sub">Compare groups and prospect screens you've saved in this browser. When a new quarter of 13F data arrives, screens you haven't opened since are marked <span class="nbadge">New</span>.</p>
      <div class="card">
        ${list.length ? `<table><thead><tr><th class="l">Screen</th><th class="l">Type</th><th class="l">Data</th><th class="l"></th></tr></thead><tbody>${list.map(row).join("")}</tbody></table>`
          : `<p class="muted">Nothing saved yet. Use "Save group" on <a href="#/compare">Compare</a> or "Save screen" on <a href="#/prospects">Prospects</a>.</p>`}
        <div class="grp"><button class="btn" id="sexp">Export screens (JSON)</button><label class="btn">Import… <input type="file" id="simp" accept="application/json" hidden></label>
          <span class="muted small" id="smsg">Screens live in this browser only; export them to move to another browser or computer.</span></div>
      </div>
      <div class="card"><h2>🔔 Quarterly alerts</h2>
        <p>Alerts run on GitHub, in your private repo <a href="https://github.com/${ALERT_REPO}/issues?q=is%3Aissue+label%3Aalert" target="_blank" rel="noopener">${ALERT_REPO}</a>.
        "Alert" opens a pre-filled issue: submit it, and a GitHub Action posts a snapshot right away, then a report every time a new quarter of 13F data is published.
        GitHub notifies you by email and in its mobile app. Close the issue to stop an alert.</p>
        <p class="muted small">Reports cover changes in holders, value and flows (compare), and new top prospects, exits from your fund and 5%+ holders (prospects).</p>
      </div>
      ${stars ? `<div class="card"><h2>★ Starred prospects</h2><p>${fmtN(stars)} firms starred. They're listed on the <a href="#/prospects">Prospects</a> page.</p></div>` : ""}`;
    app.querySelectorAll("[data-sdel]").forEach(b => b.addEventListener("click", () => { saveScreens(loadScreens().filter(x => x.id !== b.dataset.sdel)); updateNavBadge(); renderSaved(); }));
    $("#sexp").addEventListener("click", () => {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([JSON.stringify({ screens: loadScreens(), stars: loadStars() }, null, 1)], { type: "application/json" }));
      a.download = "etf13f_saved_screens.json"; a.click();
    });
    $("#simp").addEventListener("change", async e => {
      try {
        const data = JSON.parse(await e.target.files[0].text());
        const cur = loadScreens(), keys = new Set(cur.map(screenKey));
        (data.screens || []).forEach(sc => { if (sc && sc.type && sc.t && !keys.has(screenKey(sc))) cur.push(sc); });
        saveScreens(cur);
        if (data.stars) saveStars({ ...loadStars(), ...data.stars });
        updateNavBadge(); renderSaved();
      } catch (err) { $("#smsg").textContent = "That file couldn't be read."; }
    });
  }

  // ---------- router
  async function route() {
    hideTip();
    const raw = location.hash.replace(/^#\/?/, "");
    const h = /^(compare|prospects)\b/i.test(raw) ? raw : decodeURIComponent(raw);
    const m = h.match(/^holder\/(\d+)/i);
    const mi = h.match(/^issuer\/([a-z0-9-]+)/i);
    if (m) await renderHolder(m[1]);
    else if (mi) await renderIssuer(mi[1].toLowerCase());
    else if (/^issuers\b/i.test(h)) await renderIssuers();
    else if (/^compare\b/i.test(h)) await renderCompare(new URLSearchParams(h.split("?")[1] || ""));
    else if (/^prospects\b/i.test(h)) await renderProspects(new URLSearchParams(h.split("?")[1] || ""));
    else if (/^saved\b/i.test(h)) renderSaved();
    else if (h) await renderETF(h.toUpperCase()); else renderHome();
    window.scrollTo(0, 0);
  }
  (async () => {
    try { INDEX = await getJSON("data/index.json"); }
    catch (e) { app.innerHTML = `<div class="warn">Couldn't load data/index.json.</div>`; return; }
    INDEX.etfs.forEach(e => { ETF[e.t] = e; });
    updateNavBadge();
    if (INDEX.generated) $("#gen").textContent = ` Data updated ${INDEX.generated.slice(0, 10)}.`;
    getJSON("data/filers.json").then(x => { FILERS = x; if (!location.hash.replace(/^#\/?/, "")) renderHome(); }).catch(() => {});
    addEventListener("hashchange", route);
    route();
  })();
})();

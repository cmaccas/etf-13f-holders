/* ETF 13F Holders — static front end. Data from data/index.json and data/etf/<TICKER>.json */
(() => {
  "use strict";
  const $ = (s, el = document) => el.querySelector(s);
  const app = $("#app"), tip = $("#tip");
  let INDEX = null, FILERS = null;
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
    if (a >= 1e9) return (n / 1e9).toFixed(a >= 1e10 ? 0 : 1) + "B";
    if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : 1) + "M";
    if (a >= 1e3) return (n / 1e3).toFixed(a >= 1e4 ? 0 : 1) + "K";
    return String(Math.round(n));
  };
  const pct = (a, b) => (b ? (a - b) / b * 100 : null);
  const fmtPct = p => p == null ? "–" : (p > 0 ? "+" : "") + p.toFixed(1) + "%";
  const cls = v => v > 0 ? "up" : v < 0 ? "down" : "";
  const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const title = s => esc(s).toLowerCase().replace(/\b([a-z])/g, m => m.toUpperCase())
    .replace(/\b(Llc|Lp|Llp|Inc|Co|Ag|Plc|Na|Usa|Us|Etf|Ii|Iii)\b/g, m => m.toUpperCase());
  const edgar = cik => `https://www.sec.gov/cgi-bin/browse-edgar?action=getcompany&CIK=${cik}&type=13F-HR&dateb=&owner=include&count=40`;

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
  const loadETF = t => cache[t] || (cache[t] = getJSON(`data/etf/${encodeURIComponent(t)}.json`));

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
    const etfs = INDEX.etfs.map(e => {
      const tk = e.ticker.toLowerCase(), nm = e.name.toLowerCase();
      const score = tk === t ? 0 : tk.startsWith(t) ? 1 : nm.includes(t) ? 2 : e.cusip.toLowerCase().startsWith(t) ? 3 : 9;
      return [score, e];
    }).filter(x => x[0] < 9).sort((a, b) => a[0] - b[0] || a[1].ticker.localeCompare(b[1].ticker)).slice(0, 6)
      .map(x => ({ hash: "#/" + x[1].ticker, label: x[1].ticker, text: x[1].name }));
    let holders = [];
    if (FILERS && t.length >= 2) {
      // FILERS is sorted by tracked-ETF value, so the first matches are the biggest managers
      for (const [cik, name, n] of FILERS) {
        const nm = name.toLowerCase();
        if (nm.includes(t) || cik === t) holders.push({ hash: "#/holder/" + cik, label: "Holder", text: title(name), sub: n + " ETFs" });
        if (holders.length >= 6) break;
      }
    }
    return etfs.concat(holders);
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
  let homeSort = { k: "value", dir: -1 };
  function renderHome() {
    document.title = "ETF 13F Holders";
    const P = INDEX.periods, last = P[P.length - 1], prev = P[P.length - 2];
    if (!P.length) {
      app.innerHTML = `<div class="warn">No data yet. Run the <b>Update 13F data</b> GitHub Action (Actions tab → Run workflow) to pull filings from the SEC.</div>` + homeTable();
      return;
    }
    app.innerHTML = `
      <h1>Who holds these ETFs?</h1>
      <p class="sub">${INDEX.etfs.length} ETFs · latest 13F quarter <b>${last}</b> · ${fmtN(INDEX.filers.at(-1))} 13F filers that quarter · history back to ${P[0]}</p>
      <div class="card">${homeTable(prev)}</div>`;
    app.querySelectorAll("th[data-k]").forEach(th => th.addEventListener("click", () => {
      const k = th.dataset.k; homeSort = { k, dir: homeSort.k === k ? -homeSort.dir : (k === "ticker" || k === "name" ? 1 : -1) }; renderHome();
    }));
    app.querySelectorAll("tr.row").forEach(tr => tr.addEventListener("click", () => go(tr.dataset.t)));
  }
  function homeTable(prev) {
    const rows = INDEX.etfs.map(e => ({ ...e, dh: e.prev_holders != null ? e.holders - e.prev_holders : null, dv: pct(e.value, e.prev_value) }));
    const { k, dir } = homeSort;
    rows.sort((a, b) => { const x = a[k], y = b[k]; return (typeof x === "string" ? x.localeCompare(y) : (x ?? -1e18) - (y ?? -1e18)) * dir; });
    const arrow = key => key === k ? (dir > 0 ? " ↑" : " ↓") : "";
    return `<table><thead><tr>
      <th class="l" data-k="ticker">Ticker${arrow("ticker")}</th><th class="l" data-k="name">Name${arrow("name")}</th>
      <th data-k="holders">13F holders${arrow("holders")}</th><th data-k="dh">Δ holders${prev ? " vs " + prev : ""}${arrow("dh")}</th>
      <th data-k="value">Reported value${arrow("value")}</th><th data-k="dv">Δ value${arrow("dv")}</th><th>Holders trend</th>
    </tr></thead><tbody>${rows.map(e => `<tr class="row" data-t="${e.ticker}">
      <td class="l"><a href="#/${e.ticker}"><b>${e.ticker}</b></a></td><td class="l">${esc(e.name)}</td>
      <td>${fmtN(e.holders)}</td><td class="${cls(e.dh)}">${e.dh == null ? "–" : (e.dh > 0 ? "+" : "") + fmtN(e.dh)}</td>
      <td>${fmtUSD(e.value)}</td><td class="${cls(e.dv)}">${fmtPct(e.dv)}</td><td>${spark(e.trend || [])}</td></tr>`).join("")}</tbody></table>`;
  }

  // ---------- ETF page
  const state = { sel: null, filter: "all", sort: { k: "shares", dir: -1 }, find: "", limit: 100, open: new Set() };
  async function renderETF(ticker) {
    const meta = INDEX.etfs.find(e => e.ticker === ticker);
    if (!meta) { app.innerHTML = `<p>Unknown ETF “${esc(ticker)}”. <a href="#/">Back to list</a></p>`; return; }
    document.title = `${ticker} 13F holders`;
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
    const rows = d.holders.map(([cik, name, sh, val]) => {
      const st = classify(sh, i);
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
      <h1>${esc(d.name)}<span class="tk">${d.ticker}</span></h1>
      <p class="sub">CUSIP ${d.cusip} · 13F quarter ending ${d.period_ends[i]} ·
        <label>Quarter <select id="psel">${P.map((p, j) => `<option value="${j}" ${j === i ? "selected" : ""}>${p}${j === P.length - 1 ? " (latest)" : ""}</option>`).join("")}</select></label></p>
      ${filedNote}
      <div class="tiles">
        <div class="tile"><div class="k">13F holders</div><div class="v">${fmtN(T.holders)}</div><div class="d ${cls(dHold)}">${dHold == null ? "&nbsp;" : (dHold > 0 ? "+" : "") + fmtN(dHold) + " vs " + P[i - 1]}</div></div>
        <div class="tile"><div class="k">Shares held by 13F filers</div><div class="v">${fmtShort(T.shares)}</div><div class="d ${cls(dSh)}">${dSh == null ? "&nbsp;" : fmtPct(dSh) + " vs " + P[i - 1]}</div></div>
        <div class="tile"><div class="k">Reported value</div><div class="v">${fmtUSD(T.value)}</div><div class="d ${cls(dVal)}">${dVal == null ? "&nbsp;" : fmtPct(dVal) + " vs " + P[i - 1]}</div></div>
        <div class="tile"><div class="k">New / exited holders</div><div class="v"><span class="up">+${counts.new}</span> / <span class="down">−${counts.exit}</span></div><div class="d">${counts.add} added · ${counts.red} reduced</div></div>
      </div>
      <div class="charts">
        <div class="card chart"><h2>Number of 13F holders</h2><div id="c1"></div></div>
        <div class="card chart"><h2>Shares held by 13F filers</h2><div id="c2"></div></div>
      </div>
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

  // ---------- "also holds" panel inside an expanded holder row
  const filerCache = {};
  const loadFiler = cik => filerCache[cik] || (filerCache[cik] = getJSON(`data/filer/${cik}.json`));
  async function fillAlso(el) {
    const cik = el.dataset.cik, i = +el.dataset.i, self = el.dataset.self;
    let f;
    try { f = await loadFiler(cik); } catch (e) { el.innerHTML = `<p class="muted">Couldn't load this manager's other holdings.</p>`; return; }
    const P = f.periods, held = f.positions.filter(p => (p[1][i] || 0) > 0);
    const total = held.reduce((a, p) => a + p[2][i], 0), others = held.filter(p => p[0] !== self);
    const top = others.slice().sort((a, b) => b[2][i] - a[2][i]).slice(0, 12);
    el.innerHTML = `<h2>Other tracked ETFs this manager holds · ${P[i]}</h2>
      <p class="muted">${others.length} of the other ${INDEX.etfs.length - 1} ETFs we track · ${fmtUSD(total)} across all ${held.length}</p>
      ${top.length ? `<table><thead><tr><th class="l">ETF</th><th>Shares</th><th>Value</th>${i > 0 ? "<th>Δ shares</th>" : ""}</tr></thead><tbody>
      ${top.map(([tk, sh, val]) => { const dl = i > 0 && sh[i - 1] != null ? sh[i] - sh[i - 1] : null;
        return `<tr><td class="l"><a href="#/${tk}"><b>${tk}</b></a> <span class="muted">${esc(etfName(tk))}</span></td><td>${fmtN(sh[i])}</td><td>${fmtUSD(val[i])}</td>${i > 0 ? `<td class="${cls(dl)}">${dl == null ? "–" : sh[i - 1] === 0 ? "new" : (dl > 0 ? "+" : "") + fmtN(dl)}</td>` : ""}</tr>`; }).join("")}
      </tbody></table>` : ""}
      <p><a href="#/holder/${cik}">See all of this manager's ETF holdings and history →</a> · <a href="${edgar(cik)}" target="_blank" rel="noopener">13F filings on EDGAR ↗</a></p>`;
  }
  const etfName = tk => (INDEX.etfs.find(e => e.ticker === tk) || {}).name || "";

  // ---------- holder page
  const hstate = { cik: null, sel: 0, filter: "all", sort: { k: "value", dir: -1 } };
  async function renderHolder(cik) {
    app.innerHTML = `<p class="muted">Loading…</p>`;
    let f;
    try { f = await loadFiler(cik); } catch (e) { app.innerHTML = `<div class="warn">No tracked-ETF holdings found for CIK ${esc(cik)}. <a href="#/">Back</a></div>`; return; }
    if (hstate.cik !== cik) Object.assign(hstate, { cik, sel: f.periods.length - 1, filter: "all" });
    document.title = `${title(f.name).replace(/<[^>]+>/g, "")} · ETF holdings`;
    drawHolder(f);
  }
  function drawHolder(f) {
    const P = f.periods, i = hstate.sel, filed = f.filed[i];
    const rows = f.positions.map(([tk, sh, val]) => ({ tk, name: etfName(tk), sh, val, st: classify(sh, i),
      shares: sh[i] || 0, value: val[i] || 0, chg: i > 0 && sh[i - 1] != null && sh[i] != null ? sh[i] - sh[i - 1] : null })).filter(r => r.st);
    const totals = P.map((_, j) => f.positions.reduce((a, p) => a + ((p[1][j] || 0) > 0 ? p[2][j] : 0), 0));
    const counts = P.map((_, j) => f.positions.filter(p => (p[1][j] || 0) > 0).length);
    const tot = totals[i];
    rows.forEach(r => { r.pct = tot ? r.value / tot * 100 : 0; r.chgPct = r.chg != null && r.sh[i - 1] > 0 ? r.chg / r.sh[i - 1] * 100 : null; });
    const c = { all: 0, new: 0, add: 0, red: 0, exit: 0 };
    rows.forEach(r => { if (r.shares > 0) c.all++; if (c[r.st] != null) c[r.st]++; });
    const F = hstate.filter;
    const view = rows.filter(r => F === "all" ? r.shares > 0 : r.st === F);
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
        <div class="tile"><div class="k">Tracked ETFs held</div><div class="v">${counts[i]} <span class="muted" style="font-size:14px">of ${INDEX.etfs.length}</span></div><div class="d ${cls(dCount)}">${dCount == null ? "&nbsp;" : (dCount > 0 ? "+" : "") + dCount + " vs " + P[i - 1]}</div></div>
        <div class="tile"><div class="k">Value in tracked ETFs</div><div class="v">${fmtUSD(tot)}</div><div class="d ${cls(dTot)}">${dTot == null ? "&nbsp;" : fmtPct(dTot) + " vs " + P[i - 1]}</div></div>
        <div class="tile"><div class="k">New / exited ETFs</div><div class="v"><span class="up">+${c.new}</span> / <span class="down">−${c.exit}</span></div><div class="d">${c.add} added · ${c.red} reduced</div></div>
      </div>
      <div class="charts">
        <div class="card chart"><h2>Value in tracked ETFs</h2><div id="hc1"></div></div>
        <div class="card chart"><h2>Number of tracked ETFs held</h2><div id="hc2"></div></div>
      </div>
      <div class="card">
        <div class="toolbar"><div class="seg" role="group" aria-label="Filter ETFs">
          ${[["all", "All held"], ["new", "New"], ["add", "Added"], ["red", "Reduced"], ["exit", "Exited"]].filter(([key]) => key === "all" || i > 0)
            .map(([key, lab]) => `<button data-hf="${key}" aria-pressed="${F === key}">${lab}<span class="n">${c[key]}</span></button>`).join("")}
        </div></div>
        <table><thead><tr>
          <th class="l" data-hk="tk">ETF${arrow("tk")}</th><th class="l" data-hk="name">Name${arrow("name")}</th>
          <th data-hk="shares">Shares${arrow("shares")}</th><th data-hk="value">Value${arrow("value")}</th><th data-hk="pct">% of tracked${arrow("pct")}</th>
          ${i > 0 ? `<th data-hk="chg">Δ shares vs ${P[i - 1]}${arrow("chg")}</th><th data-hk="chgPct">Δ %${arrow("chgPct")}</th>` : ""}
          <th>History</th><th class="l">Status</th></tr></thead><tbody>
          ${view.map(r => `<tr class="row" data-t="${r.tk}"><td class="l"><a href="#/${r.tk}"><b>${r.tk}</b></a></td><td class="l">${esc(r.name)}</td>
            <td>${fmtN(r.shares)}</td><td>${fmtUSD(r.value)}</td><td>${r.shares ? r.pct.toFixed(1) + "%" : "–"}</td>
            ${i > 0 ? `<td class="${cls(r.chg)}">${r.chg == null ? "–" : (r.chg > 0 ? "+" : "") + fmtN(r.chg)}</td><td class="${cls(r.chgPct)}">${r.st === "new" ? "new" : fmtPct(r.chgPct)}</td>` : ""}
            <td>${spark(r.sh.slice(0, i + 1))}</td><td class="l">${LABEL[r.st] ? `<span class="badge ${r.st}">${LABEL[r.st]}</span>` : ""}</td></tr>`).join("")
            || `<tr><td class="l" colspan="9">Nothing here.</td></tr>`}
        </tbody></table>
      </div>`;
    const pick = j => { hstate.sel = j; drawHolder(f); };
    $("#hc1").append(barChart(P, totals, { sel: i, fmt: v => (v ? "$" + fmtShort(v) : "0"), tipFmt: fmtUSD, onPick: pick }));
    $("#hc2").append(barChart(P, counts, { sel: i, tipFmt: v => v + " ETFs", onPick: pick }));
    $("#hpsel").addEventListener("change", e => pick(+e.target.value));
    app.querySelectorAll("[data-hf]").forEach(b => b.addEventListener("click", () => { hstate.filter = b.dataset.hf; drawHolder(f); }));
    app.querySelectorAll("th[data-hk]").forEach(th => th.addEventListener("click", () => {
      const key = th.dataset.hk; hstate.sort = { k: key, dir: hstate.sort.k === key ? -hstate.sort.dir : (key === "tk" || key === "name" ? 1 : -1) }; drawHolder(f);
    }));
    app.querySelectorAll("tr.row").forEach(tr => tr.addEventListener("click", e => { if (!e.target.closest("a")) go(tr.dataset.t); }));
  }

  function holderRow(r, d, i) {
    const P = d.periods, open = state.open.has(r.cik);
    let s = `<tr class="row" data-cik="${r.cik}">
      <td class="l">${open ? "▾" : "▸"} <a href="#/holder/${r.cik}">${title(r.name)}</a></td>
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
    a.download = `${d.ticker}_13F_holders_${P[i]}.csv`; a.click();
  }

  // ---------- router
  async function route() {
    hideTip();
    const h = decodeURIComponent(location.hash.replace(/^#\/?/, ""));
    const m = h.match(/^holder\/(\d+)/i);
    if (m) await renderHolder(m[1]); else if (h) await renderETF(h.toUpperCase()); else renderHome();
    window.scrollTo(0, 0);
  }
  (async () => {
    try { INDEX = await getJSON("data/index.json"); }
    catch (e) { app.innerHTML = `<div class="warn">Couldn't load data/index.json.</div>`; return; }
    if (INDEX.generated) $("#gen").textContent = ` Data updated ${INDEX.generated.slice(0, 10)}.`;
    getJSON("data/filers.json").then(x => { FILERS = x; }).catch(() => {});
    addEventListener("hashchange", route);
    route();
  })();
})();

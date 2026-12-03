import { firebaseConfig } from "./firebase-config.js";

const FB = "https://www.gstatic.com/firebasejs/10.12.2/";
const CONFIGURED = !firebaseConfig.projectId.startsWith("YOUR_");
const TAXABLE = new Set(["特定", "一般"]);
const TAX_RATE = 0.20315;
const ACCOUNTS = ["NISA成長", "旧NISA", "NISAつみたて", "特定", "一般"];
const TYPE_LABEL = { opening: "年初保有", buy: "買付", sell: "売却", split: "株式分割" };
const TYPE_ORDER = { opening: 0, buy: 1, sell: 2, split: 3 };

const state = {
  baseYear: 2026,
  market: { prices: {} },
  yearend: {},
  dividends: {},
  seed: [],
  manual: [], // data/manual_trades.json（依頼を受けて追加した売買）
  trades: [],
  plans: [],
  autoTrades: [],
  planStatus: {},
  navs: {},
  holidaysJP: new Set(),
  overrides: {},
  openPanels: new Set(),
  history: {},
  user: null,
  view: "total",
  fb: null,
};

// ---------- utils ----------
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const todayJST = () => new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Tokyo" });
const curYear = () => Number(todayJST().slice(0, 4));
const yen = (v) => `${Math.round(v).toLocaleString("ja-JP")}円`;
const signed = (v) => `${v > 0 ? "+" : v < 0 ? "−" : "±"}${Math.abs(Math.round(v)).toLocaleString("ja-JP")}`;
const pct = (v) => (Number.isFinite(v) ? `${v > 0 ? "+" : v < 0 ? "−" : "±"}${Math.abs(v * 100).toFixed(2)}%` : "—");
const tone = (v) => (v > 0.5 ? "gain" : v < -0.5 ? "loss" : "");
const money = (v) => `<span class="${tone(v)}">${signed(v)}</span>`;
const unitOf = (kind) => (kind === "fund" ? 10000 : 1);
const fmtDate = (d) => (d ? d.replaceAll("-", "/") : "—");
const isHeld = (r) => r.held ?? r.endQty > 0;
const rowKey = (r) => r.key || r.code || r.name;
const KIND_TAG = { fund: "投信", foreign: "海外株" };
const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

async function getJSON(path, fallback) {
  try {
    const res = await fetch(`${path}?t=${Date.now()}`);
    if (!res.ok) return fallback;
    return await res.json();
  } catch {
    return fallback;
  }
}

// ---------- 積立の自動計上 ----------
const pad2 = (n) => String(n).padStart(2, "0");
const ymd = (y, m, d) => `${y}-${pad2(m)}-${pad2(d)}`;
const dow = (iso) => new Date(`${iso}T00:00:00Z`).getUTCDay();
const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** m月の第n曜日（n=-1で最終） */
function nthWeekday(y, m, wd, n) {
  if (n > 0) return ymd(y, m, 1 + ((wd - dow(ymd(y, m, 1)) + 7) % 7) + (n - 1) * 7);
  const last = daysInMonth(y, m);
  return ymd(y, m, last - ((dow(ymd(y, m, last)) - wd + 7) % 7));
}

/** 土曜→金曜、日曜→月曜の振替 */
const observed = (iso) => (dow(iso) === 6 ? addDays(iso, -1) : dow(iso) === 0 ? addDays(iso, 1) : iso);

function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  return ymd(y, month, ((h + l - 7 * m + 114) % 31) + 1);
}

/** ニューヨークの取引所・銀行の休業日（海外資産の投信は申込不可日になる） */
const usHolidayCache = {};
function usHolidays(y) {
  return (usHolidayCache[y] ??= new Set([
    observed(ymd(y, 1, 1)), nthWeekday(y, 1, 1, 3), nthWeekday(y, 2, 1, 3), addDays(easter(y), -2),
    nthWeekday(y, 5, 1, -1), observed(ymd(y, 6, 19)), observed(ymd(y, 7, 4)), nthWeekday(y, 9, 1, 1),
    nthWeekday(y, 10, 1, 2), observed(ymd(y, 11, 11)), nthWeekday(y, 11, 4, 4), observed(ymd(y, 12, 25)),
  ]));
}

function isFundBizDay(iso) {
  const y = Number(iso.slice(0, 4));
  if (dow(iso) === 0 || dow(iso) === 6) return false;
  if (state.holidaysJP.has(iso) || ["12-31", "01-02", "01-03"].includes(iso.slice(5))) return false;
  return !usHolidays(y).has(iso) && !usHolidays(y + 1).has(iso);
}

function bizOnOrAfter(iso) {
  while (!isFundBizDay(iso)) iso = addDays(iso, 1);
  return iso;
}

/** 積立設定から毎月の買付を作る。注文日（休日なら翌営業日）の翌営業日に、その日の基準価額で約定する */
function generatePlanTrades() {
  const today = todayJST();
  const out = [];
  state.planStatus = {};
  for (const p of state.plans) {
    const navs = state.navs[p.code] ?? {};
    const manual = state.trades.filter((t) => t.code === p.code && t.type === "buy");
    let [y, m] = p.start.split("-").map(Number);
    for (let guard = 0; guard < 600 && `${y}-${pad2(m)}` <= (p.end || "9999-12"); guard++) {
      const month = `${y}-${pad2(m)}`;
      const order = bizOnOrAfter(ymd(y, m, Math.min(Number(p.day), daysInMonth(y, m))));
      const exec = bizOnOrAfter(addDays(order, 1));
      const skipped = (p.skips ?? []).includes(month);
      // 同じ月に同額の買付を手入力している場合は二重計上しない
      const dup = manual.some((t) => t.date.slice(0, 7) === exec.slice(0, 7) && Number(t.amount) === Number(p.amount));
      if (!skipped && !dup) {
        const nav = navs[exec];
        if (exec > today || !nav) {
          state.planStatus[p.id] = { month, order, exec };
          break;
        }
        out.push({
          date: exec, type: "buy", code: p.code, name: p.name, kind: "fund", account: p.account,
          qty: Math.ceil(Number(p.amount) * unitOf("fund") / nav), price: nav, amount: Number(p.amount),
          auto: true, planId: p.id, month,
        });
      }
      if (++m > 12) { m = 1; y++; }
    }
  }
  return out;
}

async function ensureNavs() {
  const missing = [...new Set(state.plans.map((p) => p.code))].filter((c) => !state.navs[c]);
  if (!missing.length) return;
  const loaded = await Promise.all(missing.map((c) => getJSON(`data/navs/${c}.json`, {})));
  missing.forEach((c, i) => { state.navs[c] = loaded[i]; });
  render();
}

/** SBIの銘柄名を、このページの表記（NF、半角英数、ヘッジなし等）にそろえる */
function shortName(name) {
  return (name ?? "").normalize("NFKC")
    .replace(/NEXT\s*FUNDS/gi, "NF")
    .replace(/連動型上場投信$/, "")
    .replace(/指数(?=\()/, "")
    .replace(/為替ヘッジ/g, "ヘッジ")
    .replace(/\s+/g, " ").trim();
}

// ---------- calculation ----------
function sortedTrades() {
  return [...state.trades, ...state.autoTrades].sort((a, b) => a.date.localeCompare(b.date) || TYPE_ORDER[a.type] - TYPE_ORDER[b.type]);
}

function securities() {
  const map = {};
  for (const t of sortedTrades()) map[t.code] = { name: t.name, kind: t.kind || "stock" };
  return map;
}

/** cutoff日（含む）時点の保有数量 { code: { account: qty } } */
function holdingsAt(cutoff) {
  const h = {};
  for (const t of sortedTrades()) {
    if (t.date > cutoff) break;
    const byAcct = (h[t.code] ??= {});
    if (t.type === "split") {
      for (const a in byAcct) byAcct[a] *= Number(t.ratio) || 1;
    } else {
      const sign = t.type === "sell" ? -1 : 1;
      byAcct[t.account] = (byAcct[t.account] ?? 0) + sign * Number(t.qty);
    }
  }
  return h;
}

const sumQty = (byAcct) => Object.values(byAcct ?? {}).reduce((s, q) => s + q, 0);

function lastTradePrice(code) {
  const t = sortedTrades().filter((x) => x.code === code && x.price).pop();
  return t ? Number(t.price) : null;
}

/** 年末（今年は最新）の価格。取れない場合は直近の約定単価で代用 */
function priceAt(code, year, cutoff) {
  const ye = state.yearend[year]?.[code];
  const m = state.market.prices?.[code];
  const p = ye ? { price: ye.price, date: ye.date }
    : year === curYear() && m ? { price: m.price, date: m.date }
    : lastTradePrice(code) ? { price: lastTradePrice(code), date: null, fallback: true } : null;
  if (!p?.date) return p;
  // 価格の日付より後に株式分割があれば、分割後の株数に合わせて価格を割る（分割直後で株価がまだ更新されていない場合）
  const factor = state.trades
    .filter((t) => t.type === "split" && t.code === code && t.date > p.date && t.date <= cutoff)
    .reduce((f, t) => f * (Number(t.ratio) || 1), 1);
  return factor === 1 ? p : { ...p, price: p.price / factor, splitAdjusted: true };
}

function dividendEvents(year, endCut) {
  const list = [];
  const sec = securities();
  for (const [code, events] of Object.entries(state.dividends)) {
    if (!sec[code]) continue;
    for (const ev of events) {
      if (ev.date < `${year}-01-01` || ev.date > endCut) continue;
      // 基準日の2日前までに約定した分が配当の対象
      const hold = holdingsAt(addDays(ev.date, -2))[code] ?? {};
      let gross = 0;
      let net = 0;
      let qty = 0;
      for (const [acct, q] of Object.entries(hold)) {
        if (q <= 0) continue;
        const g = ev.amount * q;
        qty += q;
        gross += g;
        net += TAXABLE.has(acct) ? Math.floor(g * (1 - TAX_RATE)) : g;
      }
      const key = `${code}_${ev.date}`;
      const override = state.overrides[key];
      if (qty <= 0 && !override) continue;
      list.push({
        key, code, name: sec[code].name, date: ev.date, perShare: ev.amount, qty,
        auto: Math.round(net), amount: override ? Number(override.amount) : Math.round(net), overridden: !!override,
      });
    }
  }
  return list.sort((a, b) => a.date.localeCompare(b.date));
}

function yearReport(year) {
  if (state.history[year]) return historyReport(year);
  const today = todayJST();
  const isCurrent = year === curYear();
  const endCut = isCurrent ? today : `${year}-12-31`;
  const h0 = holdingsAt(`${year - 1}-12-31`);
  const h1 = holdingsAt(endCut);
  const sec = securities();
  const divs = dividendEvents(year, endCut);
  const trades = sortedTrades().filter((t) => t.date >= `${year}-01-01` && t.date <= endCut && t.type !== "opening");

  const rows = {};
  const row = (code) => (rows[code] ??= {
    code, name: sec[code]?.name ?? code, kind: sec[code]?.kind ?? "stock",
    startQty: 0, endQty: 0, start: 0, end: 0, buy: 0, sell: 0, div: 0, dayChange: 0, flags: [],
  });

  for (const code of new Set([...Object.keys(h0), ...Object.keys(h1)])) {
    const r = row(code);
    const u = unitOf(r.kind);
    r.startQty = sumQty(h0[code]);
    r.endQty = sumQty(h1[code]);
    if (r.startQty > 0) {
      const p = priceAt(code, year - 1, `${year - 1}-12-31`);
      if (!p) r.flags.push("年初価格なし");
      r.start = r.startQty * (p?.price ?? 0) / u;
    }
    if (r.endQty > 0) {
      const p = priceAt(code, year, endCut);
      if (!p) r.flags.push("価格なし");
      else if (p.fallback) r.flags.push("価格未取得");
      else if (p.splitAdjusted) r.flags.push("分割調整中");
      r.end = r.endQty * (p?.price ?? 0) / u;
      r.endPrice = p?.price;
      const m = state.market.prices?.[code];
      if (isCurrent && m) {
        if (m.suspect && !p?.splitAdjusted) r.flags.push("価格要確認");
        // 分割をまたぐ前日比は意味がないので計算しない
        if (m.prevClose && !p?.splitAdjusted && Math.abs(m.price / m.prevClose - 1) <= 0.3) r.dayChange = r.endQty * (m.price - m.prevClose) / u;
      }
    }
  }
  for (const t of trades) {
    if (t.type === "buy") row(t.code).buy += Number(t.amount) || 0;
    if (t.type === "sell") row(t.code).sell += Number(t.amount) || 0;
  }
  for (const d of divs) row(d.code).div += d.amount;

  const list = Object.values(rows)
    .map((r) => ({ ...r, perf: r.end - r.start - r.buy + r.sell + r.div }))
    .filter((r) => r.start || r.end || r.buy || r.sell || r.div)
    .sort((a, b) => b.perf - a.perf)
    .map((r) => withCostBasis(r, trades));

  return { year, isCurrent, endCut, rows: list, divs, trades, total: totalsOf(list) };
}

function totalsOf(list) {
  const total = list.reduce((t, r) => {
    for (const k of ["start", "end", "buy", "sell", "div", "perf", "dayChange"]) t[k] += r[k] ?? 0;
    return t;
  }, { start: 0, end: 0, buy: 0, sell: 0, div: 0, perf: 0, dayChange: 0 });
  total.price = total.perf - total.div;
  return withRate(total);
}

/** 元手＝年初評価額＋純投入（買付−売却）。売ったお金での買い直しは元手を増やさない */
function withRate(total) {
  total.capital = total.start + total.buy - total.sell;
  total.rate = total.capital > 0 ? total.perf / total.capital : NaN;
  return total;
}

/**
 * 参考単価（年初の評価額とその年の買付を平均した単価）と、含み損益・売却損益を計算する。
 * 売却は参考単価で取得したものとして損益を出す（移動平均法）。含み損益＋売却損益＋配当＝成績になる。
 */
function withCostBasis(row, trades) {
  if (row.startQty == null) return row; // 2021〜2023年（株数なし。含み損益・売却損益はデータに入っている）
  const u = unitOf(row.kind);
  let qty = row.startQty || 0;
  let cost = row.start - (row.boundaryLot ?? 0);
  let realized = 0;
  let avg = qty > 0 ? cost / qty : null;
  for (const t of trades) {
    if (t.code !== row.code || t.boundary) continue;
    if (t.type === "buy") {
      qty += Number(t.qty);
      cost += Number(t.amount);
    } else if (t.type === "sell") {
      const q = Number(t.qty);
      const unitCost = qty > 0 ? cost / qty : 0;
      realized += Number(t.amount) - unitCost * q;
      cost -= unitCost * q;
      qty -= q;
    } else if (t.type === "split") {
      qty *= Number(t.ratio) || 1;
    }
    if (qty > 0) avg = cost / qty;
  }
  const unreal = row.endQty > 0 ? row.end - cost : 0;
  if (Math.abs(unreal + realized + row.div - row.perf) > 1) console.warn("成績の内訳が合わない", row.code, { unreal, realized, perf: row.perf });
  return {
    ...row, unreal, realized,
    avgCost: avg != null ? avg * u : null,
    lastPrice: row.endQty > 0 ? (row.end / row.endQty) * u : null,
  };
}

/** 確定済みの過去の年（data/history/YYYY.json。SBIの明細とExcelの記録から作成した集計） */
function historyReport(year) {
  const h = state.history[year];
  const rows = h.rows.map((r) => withCostBasis({ ...r, flags: [], dayChange: 0 }, h.trades)).sort((a, b) => b.perf - a.perf);
  return {
    year, isCurrent: false, endCut: `${year}-12-31`, rows, history: true, notes: h.notes,
    divs: h.dividends.map((d) => ({ ...d, auto: d.amount, overridden: false })),
    trades: h.trades, total: totalsOf(rows),
  };
}

function years() {
  const ys = [];
  const first = Math.min(state.baseYear, ...Object.keys(state.history).map(Number));
  for (let y = first; y <= curYear(); y++) ys.push(y);
  return ys;
}

// ---------- rendering ----------
function renderTabs() {
  // 今年 → 通算 → 前年以前（新しい順）
  const [latest, ...older] = years().reverse().map((y) => [String(y), `${y}年`]);
  const tabs = [latest, ["total", "通算"], ...older];
  $("#tabs").innerHTML = tabs
    .map(([k, label]) => `<button role="tab" data-view="${k}" aria-selected="${state.view === k}">${label}</button>`)
    .join("");
}

function statTile(k, v, s = "") {
  return `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div>${s ? `<div class="s">${s}</div>` : ""}</div>`;
}

function heroCard(label, t, extra, capitalBase = "年初") {
  return `<section class="card hero">
    <div>
      <p class="hero-label">${label}</p>
      <p class="hero-value ${tone(t.perf)}">${signed(t.perf)}<span style="font-size:.5em">円</span></p>
      <p class="hero-sub muted">利回り <span class="${tone(t.perf)}">${pct(t.rate)}</span>（元手 ${yen(t.capital)} に対して）</p>
      <p class="hero-sub muted">元手＝${capitalBase}評価額＋買付額−売却額</p>
    </div>
    <div class="stats">
      ${statTile("値動きによる損益", money(t.price), "売買損益を含む")}
      ${statTile("配当金", money(t.div), "基準日ベース")}
      ${extra}
    </div>
  </section>`;
}

const num = (v) => Math.round(v).toLocaleString("ja-JP");
const nameCell = (code, name, extra = "") =>
  `<td class="name" title="${esc(code)} ${esc(name)}"><span class="code">${esc(code)}</span>${esc(name)}${extra}</td>`;

/** 入力フォームを開閉式にする（再描画しても開いた状態を保つ） */
function addPanel(id, label, form) {
  return `<details class="add" data-panel="${id}"${state.openPanels.has(id) ? " open" : ""}><summary>${label}</summary>${form}</details>`;
}

function holdingsTable(rows, opts) {
  if (!rows.length) return `<p class="empty">データがありません</p>`;
  return opts.values ? yearHoldingsTable(rows, opts) : totalHoldingsTable(rows);
}

/** 各年の銘柄別の表：数量｜参考単価｜現在値｜現在評価額｜含み損益｜売却損益｜配当金｜成績 */
function yearHoldingsTable(rows, opts) {
  const unit = (r) => (r.kind === "fund" ? "口" : "株");
  const price = (v) => (v != null ? Number(v.toFixed(v < 1000 ? 2 : 0)).toLocaleString("ja-JP") : "—");
  const signedCell = (v) => (v ? money(v) : "—");
  const tr = rows.map((r) => `<tr>
      ${nameCell(r.code, r.name, `${r.tag ? `<span class="tag">${r.tag}</span>` : ""}${r.flags.map((f) => `<span class="warn-mark">${esc(f)}</span>`).join("")}`)}
      <td class="n opt">${r.endQty ? `${num(r.endQty)}${unit(r)}` : "—"}</td>
      <td class="n opt">${price(r.avgCost)}</td>
      <td class="n opt">${price(r.lastPrice)}</td>
      <td class="n opt">${r.end ? num(r.end) : "—"}</td>
      <td class="n">${signedCell(r.unreal)}</td>
      <td class="n opt">${signedCell(r.realized)}</td>
      <td class="n">${r.div ? num(r.div) : "—"}</td>
      <td class="n"><strong>${money(r.perf)}</strong></td>
    </tr>`).join("");
  const t = rows.reduce((a, r) => {
    for (const k of ["end", "unreal", "realized", "div", "perf"]) a[k] += r[k] ?? 0;
    return a;
  }, { end: 0, unreal: 0, realized: 0, div: 0, perf: 0 });
  return `<div class="table-wrap"><table class="holdings year">
    <thead><tr><th>銘柄</th><th class="n opt w-qty">数量</th><th class="n opt w-price">参考単価</th><th class="n opt w-price">${opts.priceLabel}</th>
      <th class="n opt w-val">${opts.endLabel}</th><th class="n w-pl">含み損益</th><th class="n opt w-pl">売却損益</th><th class="n w-div">配当金</th><th class="n w-perf">成績</th></tr></thead>
    <tbody>${tr}</tbody>
    <tfoot><tr><td>合計（${rows.length}銘柄）</td><td class="opt"></td><td class="opt"></td><td class="opt"></td>
      <td class="n opt">${num(t.end)}</td><td class="n">${money(t.unreal)}</td><td class="n opt">${money(t.realized)}</td><td class="n">${num(t.div)}</td><td class="n">${money(t.perf)}</td></tr></tfoot>
  </table></div>`;
}

/** 通算タブの銘柄別の表 */
function totalHoldingsTable(rows) {
  const unit = (r) => (r.kind === "fund" ? "口" : "株");
  const tradeCell = (r) => [r.buy ? `買 ${num(r.buy)}` : "", r.sell ? `売 ${num(r.sell)}` : ""].filter(Boolean).join(" / ") || "—";
  const tr = rows.map((r) => `<tr>
      ${nameCell(r.code, r.name, `${r.tag ? `<span class="tag">${r.tag}</span>` : ""}${r.flags.map((f) => `<span class="warn-mark">${esc(f)}</span>`).join("")}`)}
      <td class="n opt">${r.endQty ? `${num(r.endQty)}${unit(r)}` : "—"}</td>
      <td class="n opt">${tradeCell(r)}</td>
      <td class="n">${r.div ? num(r.div) : "—"}</td>
      <td class="n"><strong>${money(r.perf)}</strong></td>
    </tr>`).join("");
  const t = rows.reduce((a, r) => ({ div: a.div + r.div, perf: a.perf + r.perf }), { div: 0, perf: 0 });
  return `<div class="table-wrap"><table class="holdings">
    <thead><tr><th>銘柄</th><th class="n opt w-qty">数量</th><th class="n opt w-trade">買付・売却</th><th class="n w-div">配当金</th><th class="n w-perf">成績</th></tr></thead>
    <tbody>${tr}</tbody>
    <tfoot><tr><td>合計（${rows.length}銘柄）</td><td class="opt"></td><td class="opt"></td><td class="n">${num(t.div)}</td><td class="n">${money(t.perf)}</td></tr></tfoot>
  </table></div>`;
}

/** 保有中の株式・保有中の投資信託・売却済み（保有ゼロ）に分けた銘柄別の成績 */
function holdingsSections(rows, title, opts) {
  const held = rows.filter(isHeld);
  const sold = rows.filter((r) => !isHeld(r)).map((r) => ({ ...r, tag: KIND_TAG[r.kind] ?? "" }));
  const groups = [
    ["株式", held.filter((r) => r.kind === "stock" || !r.kind), ""],
    ["投資信託", held.filter((r) => r.kind === "fund"), ""],
    ["海外株", held.filter((r) => r.kind === "foreign"), ""],
    ["売却済み", sold, opts.soldNote ?? ""],
  ];
  return groups.filter(([, g]) => g.length).map(([label, g, note]) =>
    `<section class="card"><h2>${title}（${label}）${note ? ` <small>${note}</small>` : ""}</h2>${holdingsTable(g, { ...opts, sold: label === "売却済み" })}</section>`).join("");
}

function dividendTable(divs, readonly = false) {
  if (!divs.length) return `<p class="empty">この年の配当金はまだありません</p>`;
  const admin = !!state.user && !readonly;
  return `<div class="table-wrap"><table>
    <thead><tr><th>基準日</th><th>銘柄</th><th class="n opt">1株配当</th><th class="n opt">株数</th><th class="n">金額</th>${admin ? "<th></th>" : ""}</tr></thead>
    <tbody>${divs.slice().reverse().map((d) => `<tr>
      <td class="num" style="text-align:left">${d.date ? fmtDate(d.date) : "—"}</td>
      ${nameCell(d.code, d.name, `${d.overridden ? `<span class="tag" title="自動計算 ${num(d.auto)}円">修正済み</span>` : ""}${d.note ? `<span class="tag">${esc(d.note)}</span>` : ""}`)}
      <td class="n opt">${d.perShare != null ? d.perShare.toLocaleString("ja-JP") : "—"}</td>
      <td class="n opt">${d.qty != null ? num(d.qty) : "—"}</td>
      <td class="n">${num(d.amount)}</td>
      ${admin ? `<td class="n"><button class="btn link small" data-act="div-edit" data-key="${d.key}" data-amount="${d.amount}">修正</button>${d.overridden ? `<button class="btn link small" data-act="div-reset" data-key="${d.key}">戻す</button>` : ""}</td>` : ""}
    </tr>`).join("")}</tbody>
    <tfoot><tr><td colspan="2">合計（${divs.length}件）</td><td class="opt"></td><td class="opt"></td><td class="n">${num(divs.reduce((a, d) => a + d.amount, 0))}</td>${admin ? "<td></td>" : ""}</tr></tfoot>
  </table></div>`;
}

function tradeTable(trades, readonly = false) {
  const admin = !!state.user && !readonly;
  const form = admin ? addPanel("trade", "＋ 売買を登録", tradeForm()) : "";
  if (!trades.length) return `${form}<p class="empty">この年の売買はありません</p>`;
  return `${form}<div class="table-wrap"><table>
    <thead><tr><th>約定日</th><th>種別</th><th>銘柄</th><th class="n">数量</th><th class="n opt">単価</th><th class="n">受渡金額</th>${admin ? "<th></th>" : ""}</tr></thead>
    <tbody>${trades.slice().reverse().map((t) => `<tr>
      <td class="num" style="text-align:left">${fmtDate(t.date)}</td>
      <td class="nowrap">${TYPE_LABEL[t.type]}<span class="tag opt">${esc(t.account)}</span>${t.auto ? '<span class="tag auto">自動</span>' : ""}</td>
      ${nameCell(t.code, t.name, t.note ? `<span class="tag" title="${esc(t.note)}">${t.note.includes("推定") || t.note.includes("逆算") ? "推定" : "注記"}</span>` : "")}
      <td class="n">${t.type === "split" ? `1→${esc(t.ratio)}` : t.qty != null ? num(t.qty) : "—"}</td>
      <td class="n opt">${t.price ? Number(t.price).toLocaleString("ja-JP") : "—"}</td>
      <td class="n">${t.amount ? num(t.amount) : "—"}</td>
      ${admin ? `<td class="n">${t.id ? `<button class="btn link small" data-act="trade-del" data-id="${t.id}">削除</button>` : ""}${t.auto ? `<button class="btn link small" data-act="plan-skip" data-id="${t.planId}" data-month="${t.month}">この月を取消</button>` : ""}</td>` : ""}
    </tr>`).join("")}</tbody>
  </table></div>`;
}

function tradeForm() {
  const sec = securities();
  return `<form class="trade" id="trade-form">
    <label>約定日<input type="date" name="date" value="${todayJST()}" required></label>
    <label>種別<select name="type"><option value="buy">買付</option><option value="sell">売却</option><option value="split">株式分割</option></select></label>
    <label>銘柄コード<input name="code" list="codes" required placeholder="例: 2432"></label>
    <datalist id="codes">${Object.entries(sec).map(([c, s]) => `<option value="${esc(c)}">${esc(s.name)}</option>`).join("")}</datalist>
    <label>銘柄名<input name="name" required></label>
    <label>商品<select name="kind"><option value="stock">株式・ETF</option><option value="fund">投資信託</option></select></label>
    <label>口座<select name="account">${ACCOUNTS.map((a) => `<option>${a}</option>`).join("")}</select></label>
    <label data-for="qty">数量<input type="number" name="qty" min="0" step="any"></label>
    <label data-for="price">単価<input type="number" name="price" min="0" step="any"></label>
    <label data-for="amount">受渡金額<input type="number" name="amount" min="0" step="any"></label>
    <label data-for="ratio" hidden>分割比率（1株→）<input type="number" name="ratio" min="0" step="any"></label>
    <label data-for="isin" hidden>ISINコード（新しい投信のみ）<input name="isin" placeholder="例: JP90C000H1T1"></label>
    <div class="actions"><button type="submit" class="btn primary">登録</button></div>
  </form>`;
}

// ---------- NISA枠 ----------
const NISA_START = 2024;
const NISA_LIMITS = { growthYear: 2400000, tsumitateYear: 1200000, life: 18000000, growthLife: 12000000 };
const NISA_KIND = { "NISA成長": "growth", "NISAつみたて": "tsumitate" };

/** 新NISA口座の売買（確定した年は history、それ以降はページの記録と積立） */
function nisaTrades(upto) {
  const out = [];
  for (let y = NISA_START; y <= upto; y++) {
    const list = state.history[y]?.trades ?? sortedTrades().filter((t) => t.date.startsWith(`${y}-`));
    out.push(...list.filter((t) => NISA_KIND[t.account] && (t.type === "buy" || t.type === "sell")));
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || TYPE_ORDER[a.type] - TYPE_ORDER[b.type]);
}

/** year年の枠の利用状況。年間枠はその年の買付額、生涯枠は買付額の合計から前年までに売った分の取得額を引く */
function nisaUsage(year) {
  const used = { growthYear: 0, tsumitateYear: 0, growthLife: 0, tsumitateLife: 0 };
  const lots = {};
  for (const t of nisaTrades(year)) {
    const kind = NISA_KIND[t.account];
    const lot = (lots[`${t.account}|${t.code}`] ??= { qty: 0, cost: 0 });
    if (t.type === "buy") {
      lot.qty += t.qty ?? 0;
      lot.cost += t.amount ?? 0;
      used[`${kind}Life`] += t.amount ?? 0;
      if (t.date.startsWith(`${year}-`)) used[`${kind}Year`] += t.amount ?? 0;
    } else {
      const share = lot.qty > 0 ? Math.min(1, (t.qty ?? lot.qty) / lot.qty) : 1;
      const cost = lot.cost * share;
      lot.qty -= t.qty ?? lot.qty;
      lot.cost -= cost;
      if (Number(t.date.slice(0, 4)) < year) used[`${kind}Life`] -= cost; // 売った枠は翌年に戻る
    }
  }
  return used;
}

function nisaBar(label, parts, limit) {
  const total = parts.reduce((a, p) => a + p.v, 0);
  return `<div class="nisa-row">
    <div class="nisa-head"><span>${label}</span><span><strong>${yen(total)}</strong> / ${yen(limit)}（${(total / limit * 100).toFixed(1)}%）</span></div>
    <div class="nisa-bar">${parts.map((p) => `<span class="${p.cls}" style="width:${Math.min(100, p.v / limit * 100)}%"></span>`).join("")}</div>
    <div class="nisa-rest muted">残り ${yen(Math.max(0, limit - total))}</div>
  </div>`;
}

function nisaCard(year, isCurrent) {
  if (year < NISA_START) return "";
  const u = nisaUsage(year);
  const L = NISA_LIMITS;
  return `<section class="card"><h2>新NISA枠の利用状況 <small>買付額で計算${isCurrent ? "（今日まで）" : `（${year}年末時点）`}。売った分の生涯枠は翌年に戻る</small></h2>
    <div class="nisa">
      <div class="nisa-group"><h3>${year}年の年間投資枠</h3>
        ${nisaBar("成長投資枠", [{ v: u.growthYear, cls: "g" }], L.growthYear)}
        ${nisaBar("つみたて投資枠", [{ v: u.tsumitateYear, cls: "t" }], L.tsumitateYear)}
      </div>
      <div class="nisa-group"><h3>生涯投資枠</h3>
        ${nisaBar("合計", [{ v: u.growthLife, cls: "g" }, { v: u.tsumitateLife, cls: "t" }], L.life)}
        ${nisaBar("うち成長投資枠", [{ v: u.growthLife, cls: "g" }], L.growthLife)}
      </div>
    </div>
  </section>`;
}

function renderYear(year) {
  const r = yearReport(year);
  const t = r.total;
  const extra = r.isCurrent
    ? statTile("現在の評価額", yen(t.end), `前日比 ${signed(t.dayChange)}円`)
    : statTile("年末評価額", yen(t.end), `年初 ${yen(t.start)}`);
  return `
    ${heroCard(`${year}年の成績${r.isCurrent ? `（${fmtDate(r.endCut)} 時点）` : ""}`, t,
      `${extra}${statTile(r.isCurrent ? "今年の買付・売却" : "この年の買付・売却", `<span class="two-line">買 ${yen(t.buy)}<br>売 ${yen(t.sell)}</span>`)}`)}
    ${r.notes?.length ? `<section class="card note"><h2>この年のデータについて</h2><ul>${r.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul></section>` : ""}
    ${holdingsSections(r.rows, "銘柄別の成績", { values: true, endLabel: r.isCurrent ? "現在評価額" : "年末評価額", priceLabel: r.isCurrent ? "現在値" : "年末値", soldNote: r.isCurrent ? "現在は保有していない銘柄" : "年末時点で保有していない銘柄" })}
    <section class="card"><h2>売買履歴</h2>${tradeTable(r.trades, r.history)}</section>
    <section class="card"><h2>配当金 <small>NISA口座は非課税、特定・一般口座は税引後</small></h2>${dividendTable(r.divs, r.history)}</section>
    ${nisaCard(year, r.isCurrent)}
    ${r.isCurrent && (state.plans.length || state.user) ? `<section class="card"><h2>積立設定 <small>毎月の買付を自動で売買履歴に計上します</small></h2>${planCard()}</section>` : ""}`;
}

function planCard() {
  const admin = !!state.user;
  const rows = state.plans.slice().sort((a, b) => a.start.localeCompare(b.start)).map((p) => {
    const st = state.planStatus[p.id];
    const next = st
      ? `${fmtDate(st.order).slice(5)} 注文 → ${fmtDate(st.exec).slice(5)} 約定予定`
      : p.end ? "終了" : "—";
    const skips = (p.skips ?? []).sort().map((m) => `<span class="tag">${m.replace("-", "/")} 取消${admin ? ` <button class="btn link small" data-act="plan-unskip" data-id="${p.id}" data-month="${m}">戻す</button>` : ""}</span>`).join(" ");
    return `<tr>
      <td class="name">${esc(p.name)}<span class="sub">${esc(p.code)} ・ ${esc(p.account)}</span>${skips ? `<span class="sub">${skips}</span>` : ""}</td>
      <td class="n">${yen(p.amount)}</td>
      <td class="n opt">毎月${esc(p.day)}日</td>
      <td class="n opt">${p.start.replace("-", "/")}〜${p.end ? p.end.replace("-", "/") : ""}</td>
      <td class="n">${next}</td>
      ${admin ? `<td class="n">${p.end ? "" : `<button class="btn small" data-act="plan-end" data-id="${p.id}">終了</button> `}<button class="btn link small" data-act="plan-del" data-id="${p.id}">削除</button></td>` : ""}
    </tr>`;
  }).join("");
  const table = rows ? `<div class="table-wrap"><table>
    <thead><tr><th>銘柄</th><th class="n">毎月の金額</th><th class="n opt">注文日</th><th class="n opt">期間</th><th class="n">次回</th>${admin ? "<th></th>" : ""}</tr></thead>
    <tbody>${rows}</tbody></table></div>` : `<p class="empty">積立設定はまだありません</p>`;
  return `${admin ? addPanel("plan", "＋ 積立設定を登録", planForm()) : ""}${table}`;
}

function planForm() {
  const funds = Object.entries(securities()).filter(([, s]) => s.kind === "fund");
  const [code, s] = funds[0] ?? ["", { name: "" }];
  return `<form class="trade" id="plan-form">
    <label>銘柄コード（協会コード）<input name="code" list="fund-codes" value="${esc(code)}" required></label>
    <datalist id="fund-codes">${funds.map(([c, f]) => `<option value="${esc(c)}">${esc(f.name)}</option>`).join("")}</datalist>
    <label>銘柄名<input name="name" value="${esc(s.name)}" required></label>
    <label>口座<select name="account">${ACCOUNTS.map((a) => `<option${a === "NISAつみたて" ? " selected" : ""}>${a}</option>`).join("")}</select></label>
    <label>毎月の金額（円）<input type="number" name="amount" min="1" value="100000" required></label>
    <label>注文日（毎月）<input type="number" name="day" min="1" max="31" value="17" required></label>
    <label>開始月<input type="month" name="start" value="${todayJST().slice(0, 7)}" required></label>
    <label data-for="isin" hidden>ISINコード（新しい投信のみ）<input name="isin" placeholder="例: JP90C000H1T1"></label>
    <div class="actions"><span class="muted" style="font-size:.78rem;margin-right:auto">金額や注文日を変えるときは、今の設定を「終了」してから新しく登録してください</span><button type="submit" class="btn primary">積立設定を登録</button></div>
  </form>`;
}

function renderTotal() {
  const reports = years().map(yearReport);
  const total = { start: reports[0]?.total.start ?? 0, buy: 0, sell: 0, div: 0, perf: 0, price: 0 };
  const byCode = {};
  for (const r of reports) {
    for (const k of ["buy", "sell", "div", "perf", "price"]) total[k] += r.total[k];
    for (const row of r.rows) {
      const b = (byCode[rowKey(row)] ??= { ...row, start: 0, end: 0, buy: 0, sell: 0, div: 0, perf: 0, flags: [] });
      for (const k of ["buy", "sell", "div", "perf"]) b[k] += row[k];
      b.name = row.name;
    }
  }
  // 保有中かどうかは最新の年で判断する
  const latestRows = new Map((reports[reports.length - 1]?.rows ?? []).map((row) => [rowKey(row), row]));
  for (const [key, b] of Object.entries(byCode)) {
    const now = latestRows.get(key);
    b.held = !!now && isHeld(now);
    b.endQty = b.held ? now.endQty : 0;
  }
  withRate(total);
  const latest = reports[reports.length - 1]?.total;
  const yearRows = reports.slice().reverse().map((r) => `<tr>
      <td><button class="btn link" data-view="${r.year}">${r.year}年</button>${r.isCurrent ? '<span class="tag">途中</span>' : ""}</td>
      <td class="n opt">${num(r.total.start)}</td><td class="n opt">${num(r.total.capital)}</td><td class="n">${num(r.total.end)}</td>
      <td class="n opt">${num(r.total.div)}</td><td class="n">${pct(r.total.rate)}</td>
      <td class="n"><strong>${money(r.total.perf)}</strong></td></tr>`).join("");
  return `
    ${heroCard(`通算の成績（${years()[0]}年〜）`, total,
      `${statTile("現在の評価額", yen(latest?.end ?? 0), `前日比 ${signed(latest?.dayChange ?? 0)}円`)}`, `${years()[0]}年初の`)}
    <section class="card"><h2>年ごとの成績</h2><div class="table-wrap"><table>
      <thead><tr><th>年</th><th class="n opt">年初評価額</th><th class="n opt">元手</th><th class="n">年末(現在)評価額</th><th class="n opt">配当金</th><th class="n">利回り</th><th class="n">成績</th></tr></thead>
      <tbody>${yearRows}</tbody></table></div></section>
    ${holdingsSections(Object.values(byCode).sort((a, b) => b.perf - a.perf), "銘柄別の通算成績", { values: false, soldNote: "現在は保有していない銘柄" })}`;
}

function renderAuth() {
  const el = $("#auth");
  if (!CONFIGURED) { el.innerHTML = ""; return; }
  el.innerHTML = state.user
    ? `<span>編集モード</span><button class="btn small" data-act="logout">ログアウト</button>`
    : `<button class="btn small" data-act="login">編集ログイン</button>`;
}

function renderNotice() {
  const msgs = [];
  if (!CONFIGURED) msgs.push("プレビュー表示中：Firebase未設定のため初期データ（seed.json）で表示しています。");
  if (CONFIGURED && state.user && state.trades.length === 0)
    msgs.push(`売買データが空です。<button class="btn small primary" data-act="seed">初期データを登録</button>`);
  const suspect = Object.entries(state.market.prices ?? {}).filter(([, p]) => p.suspect).map(([c]) => c);
  if (suspect.length) msgs.push(`株価が急変したため前日の価格で表示している銘柄があります：${suspect.map(esc).join(", ")}（株式分割の場合は売買履歴に「株式分割」を登録してください）`);
  const el = $("#notice");
  el.hidden = !msgs.length;
  el.innerHTML = msgs.map((m) => `<div>${m}</div>`).join("");
}

function render() {
  state.autoTrades = generatePlanTrades();
  renderTabs();
  renderAuth();
  renderNotice();
  const upd = state.market.updatedAt ? new Date(state.market.updatedAt) : null;
  $("#updated").textContent = upd ? `価格更新：${upd.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", dateStyle: "medium", timeStyle: "short" })}` : "";
  $("#app").innerHTML = state.view === "total" ? renderTotal() : renderYear(Number(state.view));
  bindForm();
  bindPlanForm();
}

// ---------- editing ----------
function bindForm() {
  const form = $("#trade-form");
  if (!form) return;
  const sec = securities();
  const show = () => {
    const type = form.type.value;
    const fund = form.kind.value === "fund";
    form.querySelector('[data-for="ratio"]').hidden = type !== "split";
    for (const k of ["qty", "price", "amount"]) form.querySelector(`[data-for="${k}"]`).hidden = type === "split";
    form.querySelector('[data-for="isin"]').hidden = !(fund && !sec[form.code.value]);
    form.querySelector('[data-for="qty"]').firstChild.textContent = fund ? "口数" : "数量";
    form.querySelector('[data-for="price"]').firstChild.textContent = fund ? "基準価額（1万口あたり）" : "単価";
  };
  const autoAmount = () => {
    const q = Number(form.qty.value);
    const p = Number(form.price.value);
    if (q && p) form.amount.value = Math.round(q * p / unitOf(form.kind.value));
  };
  form.code.addEventListener("change", () => {
    const s = sec[form.code.value.trim()];
    if (s) { form.name.value = s.name; form.kind.value = s.kind; }
    const last = sortedTrades().filter((t) => t.code === form.code.value.trim() && t.account).pop();
    if (last) form.account.value = last.account;
    show();
  });
  form.type.addEventListener("change", show);
  form.kind.addEventListener("change", show);
  form.qty.addEventListener("input", autoAmount);
  form.price.addEventListener("input", autoAmount);
  show();
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    const t = { date: f.date, type: f.type, code: f.code.trim(), name: shortName(f.name), kind: f.kind, account: f.account };
    if (f.type === "split") {
      t.qty = 0;
      t.ratio = Number(f.ratio);
      if (!t.ratio) return alert("分割比率を入力してください");
    } else {
      t.qty = Number(f.qty);
      t.price = Number(f.price) || null;
      t.amount = Number(f.amount);
      if (!t.qty || !t.amount) return alert("数量と受渡金額を入力してください");
    }
    if (f.isin) t.isin = f.isin.trim();
    await write(() => state.fb.addTrade(t));
  });
}

function bindPlanForm() {
  const form = $("#plan-form");
  if (!form) return;
  const sec = securities();
  const sync = () => {
    const s = sec[form.code.value.trim()];
    if (s) form.name.value = s.name;
    form.querySelector('[data-for="isin"]').hidden = !!s;
  };
  form.code.addEventListener("change", sync);
  sync();
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    const p = {
      code: f.code.trim(), name: f.name.trim(), kind: "fund", account: f.account,
      amount: Number(f.amount), day: Number(f.day), start: f.start,
    };
    if (f.isin) p.isin = f.isin.trim();
    if (!sec[p.code] && !p.isin) return alert("新しい投信はISINコードを入力してください（基準価額の取得に使います）");
    await write(() => state.fb.addPlan(p));
  });
}

async function write(fn) {
  try {
    await fn();
  } catch (err) {
    console.error(err);
    alert(err.code === "permission-denied" ? "編集権限がありません（登録したGoogleアカウントでログインしてください）" : `保存に失敗しました：${err.message}`);
  }
}

document.addEventListener("toggle", (e) => {
  const id = e.target.dataset?.panel;
  if (id) e.target.open ? state.openPanels.add(id) : state.openPanels.delete(id);
}, true);

document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-view],[data-act]");
  if (!el) return;
  if (el.dataset.view) {
    state.view = el.dataset.view;
    history.replaceState(null, "", `#${state.view}`);
    render();
    window.scrollTo({ top: 0 });
    return;
  }
  const fb = state.fb;
  switch (el.dataset.act) {
    case "login": return write(() => fb.login());
    case "logout": return fb.logout();
    case "seed":
      if (confirm(`初期データ（${state.seed.length}件）を登録しますか？`)) await write(() => fb.importSeed(state.seed));
      return;
    case "trade-del":
      if (confirm("この売買記録を削除しますか？")) await write(() => fb.deleteTrade(el.dataset.id));
      return;
    case "div-edit": {
      const v = prompt("実際に受け取った金額（円）を入力してください", el.dataset.amount);
      if (v !== null && v !== "" && Number.isFinite(Number(v))) await write(() => fb.setOverride(el.dataset.key, Number(v)));
      return;
    }
    case "div-reset": return write(() => fb.deleteOverride(el.dataset.key));
    case "plan-skip":
      if (confirm(`${el.dataset.month.replace("-", "/")}の積立を取り消しますか？（SBIで積立が実行されなかった月に使います）`))
        await write(() => fb.updatePlanSkip(el.dataset.id, el.dataset.month, true));
      return;
    case "plan-unskip": return write(() => fb.updatePlanSkip(el.dataset.id, el.dataset.month, false));
    case "plan-end": {
      const def = state.autoTrades.filter((t) => t.planId === el.dataset.id).pop()?.month ?? todayJST().slice(0, 7);
      const v = prompt("最後に積み立てる月を入力してください（例: 2026-12）", def);
      if (v && /^\d{4}-\d{2}$/.test(v)) await write(() => fb.updatePlan(el.dataset.id, { end: v }));
      else if (v) alert("YYYY-MM の形式で入力してください");
      return;
    }
    case "plan-del":
      if (confirm("この積立設定を削除しますか？\nこの設定で自動計上した過去の買付もすべて消えます。積立をやめる場合は「終了」を使ってください。"))
        await write(() => fb.deletePlan(el.dataset.id));
      return;
  }
});

// ---------- Firebase ----------
async function initFirebase() {
  const [{ initializeApp }, fs, au] = await Promise.all([
    import(`${FB}firebase-app.js`), import(`${FB}firebase-firestore.js`), import(`${FB}firebase-auth.js`),
  ]);
  const app = initializeApp(firebaseConfig);
  const db = fs.getFirestore(app);
  const auth = au.getAuth(app);
  state.fb = {
    login: () => au.signInWithPopup(auth, new au.GoogleAuthProvider()),
    logout: () => au.signOut(auth),
    addTrade: (t) => fs.addDoc(fs.collection(db, "trades"), { ...t, createdAt: fs.serverTimestamp() }),
    deleteTrade: (id) => fs.deleteDoc(fs.doc(db, "trades", id)),
    setOverride: (key, amount) => fs.setDoc(fs.doc(db, "divOverrides", key), { amount }),
    deleteOverride: (key) => fs.deleteDoc(fs.doc(db, "divOverrides", key)),
    addPlan: (p) => fs.addDoc(fs.collection(db, "plans"), { ...p, skips: [], createdAt: fs.serverTimestamp() }),
    updatePlan: (id, data) => fs.updateDoc(fs.doc(db, "plans", id), data),
    updatePlanSkip: (id, month, add) => fs.updateDoc(fs.doc(db, "plans", id), { skips: add ? fs.arrayUnion(month) : fs.arrayRemove(month) }),
    deletePlan: (id) => fs.deleteDoc(fs.doc(db, "plans", id)),
    importSeed: async (trades) => {
      const batch = fs.writeBatch(db);
      for (const t of trades) batch.set(fs.doc(fs.collection(db, "trades")), { ...t, createdAt: fs.serverTimestamp() });
      await batch.commit();
    },
  };
  au.onAuthStateChanged(auth, (u) => { state.user = u; render(); });
  fs.onSnapshot(fs.collection(db, "trades"), (snap) => {
    state.trades = [...snap.docs.map((d) => ({ id: d.id, ...d.data() })), ...state.manual].map((t) => ({ ...t, name: shortName(t.name) }));
    render();
  });
  fs.onSnapshot(fs.collection(db, "plans"), (snap) => {
    state.plans = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    render();
    ensureNavs();
  });
  fs.onSnapshot(fs.collection(db, "divOverrides"), (snap) => {
    state.overrides = Object.fromEntries(snap.docs.map((d) => [d.id, d.data()]));
    render();
  });
}

// ---------- boot ----------
async function boot() {
  const [seed, market, dividends, holidays, manual] = await Promise.all([
    getJSON("data/seed.json", { trades: [] }), getJSON("data/market.json", { prices: {} }), getJSON("data/dividends.json", {}),
    getJSON("data/holidays_jp.json", []), getJSON("data/manual_trades.json", { trades: [] }),
  ]);
  state.manual = manual.trades;
  state.holidaysJP = new Set(holidays);
  const histYears = await getJSON("data/history/index.json", []);
  const hist = await Promise.all(histYears.map((y) => getJSON(`data/history/${y}.json`, null)));
  histYears.forEach((y, i) => { if (hist[i]) state.history[y] = hist[i]; });
  state.seed = seed.trades;
  state.baseYear = seed.baseYear ?? state.baseYear;
  state.market = market;
  state.dividends = dividends;
  const ys = [];
  for (let y = state.baseYear - 1; y <= curYear(); y++) ys.push(y);
  const files = await Promise.all(ys.map((y) => getJSON(`data/yearend/${y}.json`, null)));
  ys.forEach((y, i) => { if (files[i]) state.yearend[y] = files[i]; });

  const hash = location.hash.slice(1);
  // URLで指定がなければ今年の成績を表示する
  state.view = hash === "total" || years().includes(Number(hash)) ? hash : String(curYear());

  if (CONFIGURED) {
    render();
    await initFirebase();
  } else {
    state.trades = [...state.seed, ...state.manual];
    render();
  }
}

boot();

/* =========================================================
   資産管理  app.js
   - 支出：レシート・スクショをGAS（Gemini）で読み取り → 確認して保存
   - 収入：配達トラッカー・せどり管理のシートをGASが読む＋収入タブで手入力（GARAGE・チップなど）
   - 資産：メルペイ・NISA・iDeCo（スクショ）、BTC（買った量×今の価格）
   - データはすべて「資産管理シート」に保存。端末には直近の表示用キャッシュだけ
   ========================================================= */
'use strict';

/* ---------- util ---------- */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const pad = n => String(n).padStart(2, '0');
const ymd = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const parseD = s => { const [a, b, c] = String(s).slice(0, 10).split('-').map(Number); return new Date(a, b - 1, c); };
const today = () => ymd(new Date());
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const yen = n => (n < 0 ? '−' : '') + '¥' + Math.abs(Math.round(+n || 0)).toLocaleString('ja-JP');
const sgn = n => (n >= 0 ? '+' : '−') + '¥' + Math.abs(Math.round(+n || 0)).toLocaleString('ja-JP');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const num = v => { v = String(v ?? '').replace(/[^\d.\-]/g, ''); return v === '' || isNaN(+v) ? 0 : +v; };
const md = s => s ? `${+s.slice(5, 7)}/${+s.slice(8, 10)}` : '';
const dLabel = s => s ? `${md(s)}（${WD[parseD(s).getDay()]}）` : '';
const addMonth = (ym, k) => { let y = +ym.slice(0, 4), m = +ym.slice(5, 7) + k; while (m < 1) { m += 12; y--; } while (m > 12) { m -= 12; y++; } return y + '-' + pad(m); };
function toast(t, ms = 2200) { const e = $('#toast'); e.textContent = t; e.classList.add('show'); clearTimeout(toast._t); toast._t = setTimeout(() => e.classList.remove('show'), ms); }
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent);

const LS = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { } }
};

/* ---------- 定数 ---------- */
const CATS = [
  { id: '自炊', g: '食費', e: '🍳', c: '#30d158' },
  { id: '手軽めし', g: '食費', e: '🍔', c: '#ff9f0a' },
  { id: 'ご褒美めし', g: '食費', e: '🥩', c: '#ff453a' },
  { id: '生活固定費', g: '固定費', e: '🏠', c: '#8e8e93' },
  { id: 'AI・ツール代', g: '固定費', e: '🤖', c: '#5e5ce6' },
  { id: '返済', g: '固定費', e: '💳', c: '#ac8e68' },
  { id: '嗜好品', g: '変動費', e: '☕', c: '#FFD60A' },
  { id: '日用品', g: '変動費', e: '🧴', c: '#64d2ff' },
  { id: '交通費', g: '変動費', e: '🚃', c: '#0a84ff' },
  { id: '交際費', g: '変動費', e: '🍻', c: '#bf5af2' },
  { id: '自己投資', g: '変動費', e: '📚', c: '#ff375f' },
  { id: 'その他', g: '変動費', e: '❓', c: '#5a5a60' },
  { id: 'せどり仕入れ', g: '事業', e: '📦', c: '#c8ff00' }
];
const BIZ = 'せどり仕入れ'; // 生活の支出・収支には含めない（せどり利益で差し引き済み）
const life = e => e.category !== BIZ;
const CAT = Object.fromEntries(CATS.map(c => [c.id, c]));
const FOOD = ['自炊', '手軽めし', 'ご褒美めし'];
const TRANSFER = '資産への移動';
const ASSETS = [
  { id: 'メルペイ', e: '🟥', term: '短期' },
  { id: 'NISA', e: '📈', term: '長期' },
  { id: 'iDeCo', e: '🏦', term: '長期' }
];

/* ---------- 状態 ---------- */
const D = LS.get('kk.dev', { gas: { url: '', token: '' } });
const saveDev = () => LS.set('kk.dev', D);
let SUM = LS.get('kk.sum', null);          // 直近のまとめ（ホーム・資産）
let MON = {};                               // 月ごとの明細キャッシュ
let FIXED = LS.get('kk.fixed', null);
let tab = 'home', mon = today().slice(0, 7), listSeg = 'day', charts = [];
let draft = null;                           // 確認中のレシート
const INCOME_TYPES = ['GARAGE', 'チップ', 'お手伝い']; // 収入タブの最初の候補。新しい項目は入力すれば次から候補に出る
let incTypes = LS.get('kk.incTypes', INCOME_TYPES);

/* ---------- GAS ---------- */
const API = {
  state: 'local',
  on() { return !!(D.gas.url && /^https:\/\/script\.google\.com\//.test(D.gas.url)); },
  pill(s) {
    if (s) this.state = s; const p = $('#sync'); if (!p) return;
    const map = { local: ['bad', '未接続'], run: ['warn', '読み込み中…'], ok: ['ok', 'シート同期済'], err: ['bad', '接続エラー'], off: ['bad', 'オフライン'], wait: ['warn', '送信待ち'] };
    const v = this.on() ? (map[this.state] || map.ok) : map.local; p.className = 'pill ' + v[0]; p.querySelector('span').textContent = v[1];
  },
  /* 通信が切れた・応答がないときは、時間を区切って自動でもう1回送る（読み取り系だけ） */
  async send(url, opt, timeoutMs, retries) {
    for (let i = 0; ; i++) {
      const ac = new AbortController(), t = setTimeout(() => ac.abort(), timeoutMs);
      try {
        const r = await fetch(url, { ...opt, redirect: 'follow', signal: ac.signal });
        clearTimeout(t); return await r.json();
      } catch (e) {
        clearTimeout(t);
        if (i < retries) { await new Promise(res => setTimeout(res, 1500)); continue; }
        throw new Error(e && e.name === 'AbortError' ? '応答がありませんでした。電波のよい所でもう一度試してください' : '通信が切れました。電波のよい所でもう一度試してください（Wi-Fiを切ると直ることがあります）');
      }
    }
  },
  async get(params) {
    const u = new URL(D.gas.url);
    Object.entries({ ...params, token: D.gas.token || '' }).forEach(([k, v]) => u.searchParams.set(k, v));
    const j = await this.send(u.toString(), {}, 25000, 1);
    if (!j.ok) throw new Error(j.error || 'GASエラー'); return j;
  },
  async post(body) {
    const read = body.action === 'scan';   // 読み取りは何度送っても記録が増えないので、自動で送り直す
    const j = await this.send(D.gas.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...body, token: D.gas.token || '' }) }, read ? 90000 : 30000, read ? 1 : 0);
    if (!j.ok) throw new Error(j.error || 'GASエラー'); return j;
  }
};

/* 書き込みは失敗したら端末にためて、あとで送り直す */
const Q = {
  list() { return LS.get('kk.q', []); },
  push(b) { const a = this.list(); a.push(b); LS.set('kk.q', a); API.pill('wait'); },
  async flush() {
    if (!API.on() || !navigator.onLine) return;
    const a = this.list(); if (!a.length) return;
    const rest = [];
    for (const b of a) { try { await API.post(b); } catch (e) { rest.push(b); } }
    LS.set('kk.q', rest);
    if (!rest.length) toast('ためていた記録を送りました');
  }
};
async function write(body, okMsg) {
  try { await API.post(body); if (okMsg) toast(okMsg); }
  catch (e) {
    if (!navigator.onLine || /fetch|network|Load failed/i.test(e.message)) { Q.push(body); toast('オフラインのため端末に保存しました。つながったら送ります', 3500); }
    else { toast('保存できませんでした：' + e.message, 4000); throw e; }
  }
  MON = {}; await loadSummary();
  if (tab === 'list' || tab === 'ana' || tab === 'inc') { await loadMonth(mon); render(); }
}
/* シートで一度使った項目も候補に出す */
function syncTypes() { const t = MON[mon]?.incomeTypes; if (t && t.length) { incTypes = t; LS.set('kk.incTypes', incTypes); } }

async function loadSummary() {
  if (!API.on()) { API.pill('local'); render(); return; }
  if (!navigator.onLine) { API.pill('off'); render(); return; }
  API.pill('run');
  try {
    await Q.flush();
    SUM = await API.get({ action: 'summary', date: today() }); LS.set('kk.sum', SUM);
    API.pill(Q.list().length ? 'wait' : 'ok');
  } catch (e) { console.warn(e); API.pill('err'); }
  render();
}
async function loadMonth(ym, force) {
  if (MON[ym] && !force) return MON[ym];
  if (!API.on()) return null;
  try { MON[ym] = await API.get({ action: 'month', ym }); } catch (e) { toast('明細を読み込めませんでした'); return null; }
  return MON[ym];
}

/* ---------- 画像 ---------- */
function compress(file, max = 1600) {
  return new Promise((res, rej) => {
    const img = new Image(); const u = URL.createObjectURL(file);
    img.onload = () => {
      const r = Math.min(1, max / Math.max(img.width, img.height)); const c = document.createElement('canvas');
      c.width = Math.round(img.width * r); c.height = Math.round(img.height * r); c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(u); res(c.toDataURL('image/jpeg', 0.82).split(',')[1]);
    };
    img.onerror = () => { URL.revokeObjectURL(u); rej(new Error('画像を開けませんでした')); }; img.src = u;
  });
}
let pickMode = { kind: 'receipt' };
function pick(kind, camera, hint) {
  if (!API.on()) { tab = 'set'; render(); return toast('先に設定でGASのURLと合言葉を入れてください', 3500); }
  pickMode = { kind, hint }; const el = camera ? $('#camIn') : $('#picIn'); el.value = ''; el.click();
}
['#camIn', '#picIn'].forEach(s => $(s).addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  const kind = pickMode.kind, hint = pickMode.hint;
  sheet(`<div class="spin"></div><p class="sub" style="text-align:center;margin:0 0 20px">${kind === 'asset' ? '残高を読み取っています…' : 'レシートを読み取っています…'}<br>10秒ほどかかります</p>`);
  try {
    const data = await compress(f);
    const r = await API.post({ action: 'scan', kind, hint, mime: 'image/jpeg', data });
    if (kind === 'asset') return assetForm(hint, r.result);
    const x = r.result;
    draft = { receiptId: 'R-' + uid(), date: x.date || today(), time: x.time || '', store: x.store, source: x.kind === 'screenshot' ? 'スクショ' : 'レシート', social: false, items: x.items.length ? x.items : [{ name: '', amount: 0, category: 'その他' }], isNew: true };
    expForm();
  } catch (err) { sheet(`<h2>読み取れませんでした</h2><p class="sub">${esc(err.message)}</p><div class="btns" style="margin-top:14px"><button class="btn g" data-act="close">閉じる</button><button class="btn" data-act="manual">手で入力する</button></div>`); }
}));

/* ---------- シート（下から出る画面） ---------- */
function sheet(html) { $('#sheet').innerHTML = '<div class="grab"></div>' + html; $('#mask').classList.add('show'); $('#sheet').scrollTop = 0; }
function closeSheet() { $('#mask').classList.remove('show'); draft = null; }
$('#mask').addEventListener('click', e => { if (e.target.id === 'mask') closeSheet(); });

const catSelect = (v, attr) => `<select ${attr}>${CATS.map(c => `<option value="${c.id}" ${c.id === v ? 'selected' : ''}>${c.e} ${c.id}</option>`).join('')}</select>`;

/* 支出の確認・編集フォーム */
function expForm() {
  const d = draft; const total = d.items.reduce((s, it) => s + num(it.amount), 0);
  sheet(`<h2>${d.isNew ? '内容を確認' : '記録を編集'}</h2>
  <p class="sub" style="margin:0">${d.isNew && d.source !== '手入力' ? 'AIの読み取り結果です。違うところだけ直して保存してください。' : ''}</p>
  <label class="f">お店</label><input data-d="store" value="${esc(d.store)}" placeholder="セブンイレブン 麻布十番店">
  <div class="row"><div><label class="f">日付</label><input type="date" data-d="date" value="${esc(d.date)}"></div><div><label class="f">時刻</label><input type="time" data-d="time" value="${esc(d.time)}"></div></div>
  <label class="f">品目</label>
  <div class="card" style="margin:0;padding:6px 12px">${d.items.map((it, i) => `<div class="it">
    <input data-i="${i}" data-k="name" value="${esc(it.name)}" placeholder="品目">
    <input data-i="${i}" data-k="amount" inputmode="numeric" value="${it.amount || ''}" placeholder="金額" style="text-align:right">
    ${catSelect(it.category, `data-i="${i}" data-k="category"`)}
    <button class="x del" data-act="delItem" data-i="${i}" aria-label="品目を削除">✕</button></div>`).join('')}
  </div>
  <button class="btn g sm" data-act="addItem" style="margin-top:8px">＋ 品目を追加</button>
  <div class="setrow" style="margin-top:12px"><div class="grow"><b>人と一緒</b><span class="t">食事のカテゴリを「交際費」にします</span></div><label class="sw"><input type="checkbox" data-d="social" ${d.social ? 'checked' : ''}><span></span></label></div>
  <div class="setrow"><div class="grow"><b>せどりの仕入れ</b><span class="t">全部の品目を「せどり仕入れ」にします（生活の支出には入りません）</span></div><label class="sw"><input type="checkbox" data-act="bizAll" ${d.items.length && d.items.every(it => it.category === BIZ) ? 'checked' : ''}><span></span></label></div>
  <div class="calc"><span>合計</span><b class="n" style="text-align:right" id="dTotal">${yen(total)}</b></div>
  <div class="btns" style="margin-top:14px">${d.isNew ? '' : '<button class="btn red" data-act="delReceipt">削除</button>'}<button class="btn" data-act="saveExp">保存する</button></div>`);
}
function readDraft() {
  if (!draft) return;
  $$('[data-d]').forEach(el => { draft[el.dataset.d] = el.type === 'checkbox' ? el.checked : el.value; });
  $$('[data-i]').forEach(el => { if (!el.dataset.k) return; const it = draft.items[+el.dataset.i]; if (it) it[el.dataset.k] = el.dataset.k === 'amount' ? num(el.value) : el.value; });
}
$('#sheet').addEventListener('input', e => {
  if (!draft || !e.target.closest('[data-i],[data-d]')) return; readDraft();
  const t = $('#dTotal'); if (t) t.textContent = yen(draft.items.reduce((s, it) => s + num(it.amount), 0));
});

function manualForm() { draft = { receiptId: 'R-' + uid(), date: today(), time: '', store: '', source: '手入力', social: false, items: [{ name: '', amount: 0, category: '手軽めし' }], isNew: true }; expForm(); }
function editReceipt(rid) {
  const all = [...(SUM?.today?.expenses || []), ...Object.values(MON).flatMap(m => m.expenses || [])];
  const rowsR = all.filter(e => (e.receiptId || e.id) === rid);
  const seen = new Set(); const items = rowsR.filter(e => !seen.has(e.id) && seen.add(e.id));
  if (!items.length) return;
  const f = items[0];
  draft = { receiptId: rid, date: f.date, time: f.time, store: f.store, source: f.source, social: false, items: items.map(e => ({ name: e.name, amount: e.amount, category: e.category })), isNew: false };
  expForm();
}

/* 資産の入力フォーム（スクショの読み取り結果 or 手入力） */
function assetForm(type, r) {
  type = type || 'メルペイ';
  sheet(`<h2>残高を記録</h2>
  <label class="f">種類</label><div class="chips">${ASSETS.map(a => `<span class="chip ${a.id === type ? 'on' : ''}" data-act="aType" data-v="${a.id}">${a.e} ${a.id}</span>`).join('')}</div>
  <label class="f">${type === 'メルペイ' ? '残高＋ポイント' : '評価額（時価）'}</label><input class="amt n" id="aVal" inputmode="numeric" value="${r && r.value ? r.value : ''}" placeholder="0">
  ${r && r.note ? `<p class="hist">読み取り：${esc(r.note)}</p>` : ''}
  <label class="f">日付</label><input type="date" id="aDate" value="${today()}">
  <div class="btns" style="margin-top:14px"><button class="btn g" data-act="assetShot" data-v="${type}">📷 スクショから読む</button><button class="btn" data-act="saveAsset" data-v="${type}">保存する</button></div>`);
}
function btcForm(side) {
  side = side || 'buy'; const p = SUM?.assets?.btc?.price || 0;
  sheet(`<h2>BTCを記録</h2>
  <div class="seg">${[['buy', '買った'], ['sell', '売った']].map(([k, l]) => `<button class="${side === k ? 'on' : ''}" data-act="btcSide" data-v="${k}">${l}</button>`).join('')}</div>
  <label class="f">${side === 'buy' ? '使った金額（円）' : '受け取った金額（円）'}</label><input class="amt n" id="bAmt" inputmode="numeric" placeholder="0">
  <label class="f">数量（BTC）</label><input class="n" id="bQty" inputmode="decimal" placeholder="0.0001">
  <p class="hist">${p ? `今の価格 ${yen(p)}／BTC。金額だけ入れると数量を自動で計算します` : '数量はメルカリの取引履歴で確認できます'}</p>
  <label class="f">日付</label><input type="date" id="bDate" value="${today()}">
  <p class="sub" style="margin-top:10px">買ったお金は「支出」ではなく「資産への移動」として記録します。</p>
  <button class="btn full" style="margin-top:12px" data-act="saveBtc" data-v="${side}">保存する</button>`);
  $('#bAmt').addEventListener('input', () => { if (p && !$('#bQty').dataset.touched) $('#bQty').value = num($('#bAmt').value) ? (num($('#bAmt').value) / p).toFixed(8) : ''; });
  $('#bQty').addEventListener('input', () => { $('#bQty').dataset.touched = 1; });
}

/* 収入の入力フォーム（新規・編集） */
function incForm(x) {
  x = x || { id: '', type: incTypes[0] || 'GARAGE', amount: '', date: today(), memo: '' };
  const types = incTypes.indexOf(x.type) < 0 && x.type ? incTypes.concat(x.type) : incTypes;
  sheet(`<h2>${x.id ? '収入を編集' : '収入を記録'}</h2>
  <p class="sub" style="margin:0">配達アプリ（Uberなど）以外の収入を入れます。</p>
  <label class="f">項目</label><div class="chips" id="iTypes">${types.map(t => `<span class="chip ${t === x.type ? 'on' : ''}" data-act="iType" data-v="${esc(t)}">${esc(t)}</span>`).join('')}<span class="chip" data-act="iNewType">＋ 新しい項目</span></div>
  <input id="iType" value="${esc(x.type)}" placeholder="項目名（例：撮影の手伝い）" style="margin-top:8px">
  <label class="f">金額</label><input class="amt n" id="iAmt" inputmode="numeric" value="${x.amount || ''}" placeholder="0">
  <label class="f">日付</label><input type="date" id="iDate" value="${esc(x.date)}">
  <label class="f">メモ（任意）</label><input id="iMemo" value="${esc(x.memo)}" placeholder="誰から・何の分など">
  <div class="btns" style="margin-top:14px">${x.id ? `<button class="btn red" data-act="delInc" data-v="${esc(x.id)}">削除</button>` : ''}<button class="btn" data-act="saveInc" data-v="${esc(x.id)}">保存する</button></div>`);
}
function findInc(id) { return [...(SUM?.month?.incomes || []), ...Object.values(MON).flatMap(m => m.incomes || [])].find(x => x.id === id); }

/* ---------- 画面 ---------- */
const TABS = [
  ['home', 'ホーム', '<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>'],
  ['list', '支出', '<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h4"/>'],
  ['inc', '収入', '<path d="M12 3v18M17 7.5C17 5.6 14.8 4.5 12 4.5S7 5.6 7 7.5s2.2 3 5 3.5 5 1.6 5 3.5-2.2 3-5 3-5-1.1-5-3"/>'],
  ['asset', '資産', '<path d="M3 20h18M5 20V10M10 20V6M15 20v-8M20 20V4"/>'],
  ['ana', '分析', '<circle cx="12" cy="12" r="9"/><path d="M12 3v9l6.5 6.5"/>'],
  ['set', '設定', '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/>']
];
function renderTabs() { $('#tabs').innerHTML = TABS.map(([k, l, p]) => `<button class="${tab === k ? 'on' : ''}" data-tab="${k}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p}</svg>${l}</button>`).join(''); }
$('#tabs').addEventListener('click', async e => { const b = e.target.closest('[data-tab]'); if (!b) return; tab = b.dataset.tab; render(); scrollTo(0, 0); if (tab === 'list' || tab === 'ana' || tab === 'inc') { await loadMonth(mon); syncTypes(); render(); } });

function render() {
  charts.forEach(c => c.destroy()); charts = [];
  renderTabs(); API.pill();
  $('#fab').classList.toggle('hidden', tab !== 'list');
  document.body.classList.toggle('hasfab', tab === 'list');
  const v = $('#view');
  if (!API.on() && tab !== 'set') { v.innerHTML = `<div class="banner">スプレッドシート連携が未設定です。<a href="#" data-act="goSet">設定</a>で家計用GASのURLと合言葉を入れてください。</div>`; return; }
  if (!SUM && tab !== 'set') { v.innerHTML = `<div class="spin"></div><p class="empty">読み込み中…</p>`; return; }
  v.innerHTML = ({ home: viewHome, list: viewList, inc: viewInc, asset: viewAsset, ana: viewAna, set: viewSet })[tab]();
  if (tab === 'ana') drawCharts();
}

function groupReceipts(rows) {
  const g = new Map();
  rows.forEach(e => { const k = e.receiptId || e.id; if (!g.has(k)) g.set(k, { rid: k, store: e.store, date: e.date, time: e.time, source: e.source, items: [], sum: 0, cats: new Set() }); const x = g.get(k); x.items.push(e); x.sum += e.amount; x.cats.add(e.category); });
  return [...g.values()];
}
function receiptRow(x) {
  const c = CAT[[...x.cats][0]] || CAT['その他'];
  const names = x.items.map(i => i.name).filter(Boolean);
  return `<div class="li" data-act="editR" data-v="${esc(x.rid)}"><div class="ic2">${x.source === '固定費' ? '🔁' : c.e}</div>
    <div class="grow"><b>${esc(x.store || '店名なし')}</b><span class="t">${esc(names.slice(0, 3).join('・'))}${names.length > 3 ? ` ほか${names.length - 3}点` : ''}</span>
    <div style="margin-top:4px;display:flex;gap:4px;flex-wrap:wrap">${[...x.cats].map(k => `<span class="cat">${CAT[k]?.e || ''} ${esc(k)}</span>`).join('')}</div></div>
    <b class="n">${yen(x.sum)}</b></div>`;
}
function hbars(byCat, total) {
  const arr = CATS.filter(c => c.id !== BIZ).map(c => [c, byCat[c.id] || 0]).filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]);
  if (!arr.length) return '<p class="empty">まだ記録がありません</p>';
  const mx = arr[0][1];
  return arr.map(([c, v]) => `<div class="hbar"><span class="nm">${c.e} ${c.id}</span><div class="tr"><div style="width:${v / mx * 100}%;background:${c.c}"></div></div><span class="v n">${yen(v)}</span></div>`).join('') + `<p class="hist">合計 ${yen(total)}</p>`;
}

function viewHome() {
  const t = SUM.today, m = SUM.month;
  const bal = t.income.total - t.total, mbal = m.income.total - m.total;
  const rs = groupReceipts(t.expenses);
  const hint = !isStandalone() ? `<div class="banner">${isIOS() ? 'Safariの共有ボタン →「ホーム画面に追加」' : 'ブラウザのメニュー →「ホーム画面に追加」'}で、アプリとして使えます。</div>` : '';
  return `${hint}
  <div class="card hero"><div class="lbl">今日の支出 ・ ${dLabel(SUM.date)}</div>
    <div class="big n" style="color:var(--acc)">${yen(t.total)}</div>
    <div class="grid2"><div class="st"><span>今日の収入</span><b class="n inc">${yen(t.income.total)}</b></div><div class="st"><span>今日の収支</span><b class="n ${bal >= 0 ? 'inc' : 'exp'}">${sgn(bal)}</b></div></div>
    <p class="hist">配達 ${yen(t.income.delivery)} ・ せどり利益 ${yen(t.income.sedori)}${t.income.other ? ` ・ その他 ${yen(t.income.other)}` : ''}${t.biz ? ` ・ 📦 仕入れ ${yen(t.biz)}（支出外）` : ''}</p></div>
  <div class="btns"><button class="btn sm" data-act="cam">📷 レシート</button><button class="btn g sm" data-act="shot">🖼 スクショ</button><button class="btn g sm" data-act="manual">✏️ 手で入力</button></div>
  <div class="card"><h3>今日の記録<span class="t">${rs.length}件</span></h3>${rs.length ? rs.map(receiptRow).join('') : '<p class="empty">まだありません。買い物をしたらレシートを撮りましょう</p>'}</div>
  <div class="card"><h3>今月 ・ ${+m.ym.slice(5, 7)}月</h3>
    <div class="grid3"><div class="kpi"><span>収入</span><b class="n inc">${yen(m.income.total)}</b></div><div class="kpi"><span>支出</span><b class="n exp">${yen(m.total)}</b></div><div class="kpi"><span>収支</span><b class="n ${mbal >= 0 ? 'inc' : 'exp'}">${sgn(mbal)}</b></div></div>
    ${m.transferTotal ? `<p class="hist">資産への移動 ${yen(m.transferTotal)}（支出には含めていません）</p>` : ''}
    <div style="margin-top:12px">${hbars(m.byCat, m.total)}</div>${m.biz ? `<p class="hist">📦 せどり仕入れ ${yen(m.biz)}（生活の支出・収支には含めていません。売れたら利益として収入に入ります）</p>` : ''}</div>`;
}

function viewList() {
  const M = MON[mon];
  const nav = `<div class="datenav"><button class="ib" data-act="mon" data-v="-1">‹</button><div class="d">${mon.slice(0, 4)}年${+mon.slice(5, 7)}月<small>${M ? '支出 ' + yen(M.expenses.filter(life).reduce((s, e) => s + e.amount, 0)) + (M.expenses.some(e => !life(e)) ? ' ・ 📦 仕入れ ' + yen(M.expenses.filter(e => !life(e)).reduce((s, e) => s + e.amount, 0)) : '') : ''}</small></div><button class="ib" data-act="mon" data-v="1">›</button></div>
  <div class="seg">${[['day', '日付順'], ['cat', 'カテゴリ別']].map(([k, l]) => `<button class="${listSeg === k ? 'on' : ''}" data-act="seg" data-v="${k}">${l}</button>`).join('')}</div>`;
  if (!M) return nav + '<div class="spin"></div>';
  if (!M.expenses.length) return nav + '<p class="empty">この月の記録はありません</p>';
  if (listSeg === 'cat') {
    return nav + CATS.map(c => { const r = M.expenses.filter(e => e.category === c.id); if (!r.length) return ''; const s = r.reduce((a, e) => a + e.amount, 0);
      return `<div class="card"><h3>${c.e} ${c.id}<span class="n" style="color:var(--text)">${yen(s)}</span></h3>${r.sort((a, b) => b.date.localeCompare(a.date)).map(e => `<div class="li" data-act="editR" data-v="${esc(e.receiptId || e.id)}"><div class="grow"><b>${esc(e.name || '（品目なし）')}</b><span class="t">${dLabel(e.date)} ${esc(e.store)}</span></div><b class="n">${yen(e.amount)}</b></div>`).join('')}</div>`; }).join('');
  }
  const days = [...new Set(M.expenses.map(e => e.date))].sort().reverse();
  return nav + days.map(d => { const r = M.expenses.filter(e => e.date === d); const rs = groupReceipts(r);
    return `<div class="dayh"><span>${dLabel(d)}</span><span class="n">${yen(r.filter(life).reduce((s, e) => s + e.amount, 0))}</span></div><div class="card" style="margin-top:0;padding:4px 16px">${rs.map(receiptRow).join('')}</div>`; }).join('');
}

function viewInc() {
  const M = MON[mon];
  const nav = `<div class="datenav"><button class="ib" data-act="mon" data-v="-1">‹</button><div class="d">${mon.slice(0, 4)}年${+mon.slice(5, 7)}月</div><button class="ib" data-act="mon" data-v="1">›</button></div>`;
  if (!M) return nav + '<div class="spin"></div>';
  const I = M.income, list = (M.incomes || []).slice().sort((a, b) => b.date.localeCompare(a.date));
  const by = I.byType || {};
  const types = Object.keys(by).sort((a, b) => by[b] - by[a]);
  return nav + `<div class="card hero"><div class="lbl">今月の収入</div><div class="big n inc">${yen(I.total)}</div>
    <div class="grid3"><div class="kpi"><span>配達</span><b class="n">${yen(I.delivery)}</b><small>配達トラッカー</small></div><div class="kpi"><span>せどり利益</span><b class="n">${yen(I.sedori)}</b><small>せどり管理</small></div><div class="kpi"><span>その他</span><b class="n">${yen(I.other || 0)}</b><small>このタブで入力</small></div></div></div>
  <button class="btn full" data-act="addInc">＋ 収入を記録</button>
  ${types.length ? `<div class="card"><h3>項目別</h3>${types.map(k => `<div class="hbar"><span class="nm">${esc(k)}</span><div class="tr"><div style="width:${by[k] / by[types[0]] * 100}%;background:var(--green)"></div></div><span class="v n">${yen(by[k])}</span></div>`).join('')}</div>` : ''}
  <div class="card"><h3>記録<span class="t">${list.length}件</span></h3>${list.length ? list.map(x => `<div class="li" data-act="editInc" data-v="${esc(x.id)}"><div class="ic2">💴</div><div class="grow"><b>${esc(x.type)}</b><span class="t">${dLabel(x.date)}${x.memo ? ' ・ ' + esc(x.memo) : ''}</span></div><b class="n inc">${yen(x.amount)}</b></div>`).join('') : '<p class="empty">まだありません。GARAGEの給料やチップをもらったら記録しましょう</p>'}
    <p class="hist">Uberなど配達アプリの売上は配達トラッカーから自動で入るので、ここには入れません。</p></div>`;
}

function viewAsset() {
  const A = SUM.assets, b = A.btc;
  const it = t => A.items[t] || null;
  const chg = b.chg == null ? '' : `<span class="${b.chg >= 0 ? 'inc' : 'exp'}" style="font-size:12px;font-weight:700"> ${b.chg >= 0 ? '+' : ''}${b.chg.toFixed(1)}%</span>`;
  const row = (e, name, sub, val, act) => `<div class="li" ${act ? `data-act="${act}"` : ''}><div class="ic2">${e}</div><div class="grow"><b>${name}</b><span class="t">${sub}</span></div><b class="n">${val}</b></div>`;
  const tr = SUM.month.transfers || [];
  return `<div class="card hero"><div class="lbl">総資産</div><div class="big n" style="color:var(--acc)">${yen(A.total)}</div>
    <p class="hist" style="margin-top:0">メルペイ・BTC・NISA・iDeCoの合計（最後に記録した値）</p></div>
  <div class="card"><h3>短期</h3>
    ${row('₿', 'ビットコイン', b.qty ? `${+b.qty.toFixed(8)} BTC ・ 1BTC ${yen(b.price)}` : 'まだ記録がありません', yen(b.value) + chg, 'btc')}
    ${row('🟥', 'メルペイ', it('メルペイ') ? `${md(it('メルペイ').date)} 更新 ・ 週1回スクショ` : '週1回スクショで記録', it('メルペイ') ? yen(it('メルペイ').value) : '—', 'aM')}
  </div>
  <div class="card"><h3>長期</h3>
    ${row('📈', 'NISA', it('NISA') ? `${md(it('NISA').date)} 更新 ・ 月1回スクショ` : '月1回スクショで記録', it('NISA') ? yen(it('NISA').value) : '—', 'aN')}
    ${row('🏦', 'iDeCo', it('iDeCo') ? `${md(it('iDeCo').date)} 更新 ・ 月1回スクショ` : '月1回スクショで記録', it('iDeCo') ? yen(it('iDeCo').value) : '—', 'aI')}
  </div>
  <div class="btns"><button class="btn sm" data-act="btc">₿ BTCを記録</button><button class="btn g sm" data-act="assetShot" data-v="メルペイ">📷 残高スクショ</button></div>
  <div class="card"><h3>今月の資産への移動<span class="n" style="color:var(--text)">${yen(SUM.month.transferTotal)}</span></h3>
    ${tr.length ? tr.map(t => `<div class="li"><div class="grow"><b>${esc(t.to)}</b><span class="t">${dLabel(t.date)}${t.qty ? ' ・ ' + t.qty + ' BTC' : ''}${t.memo ? ' ・ ' + esc(t.memo) : ''}</span></div><b class="n">${yen(t.amount)}</b></div>`).join('') : '<p class="empty">ありません</p>'}
    <p class="hist">BTCの購入やNISA・iDeCoの積立は、支出ではなくここに入ります。</p></div>`;
}

function viewAna() {
  const M = MON[mon];
  const nav = `<div class="datenav"><button class="ib" data-act="mon" data-v="-1">‹</button><div class="d">${mon.slice(0, 4)}年${+mon.slice(5, 7)}月</div><button class="ib" data-act="mon" data-v="1">›</button></div>`;
  if (!M) return nav + '<div class="spin"></div>';
  const tot = M.expenses.filter(life).reduce((s, e) => s + e.amount, 0), inc = M.income.total, biz = M.expenses.filter(e => !life(e)).reduce((s, e) => s + e.amount, 0);
  const by = {}; M.expenses.forEach(e => by[e.category] = (by[e.category] || 0) + e.amount);
  const grp = {}; M.expenses.forEach(e => { const g = CAT[e.category]?.g || '変動費'; grp[g] = (grp[g] || 0) + e.amount; });
  const st = {}; M.expenses.filter(e => e.source !== '固定費' && life(e)).forEach(e => { const k = e.store || '店名なし'; st[k] = (st[k] || 0) + e.amount; });
  const stores = Object.entries(st).sort((a, b) => b[1] - a[1]).slice(0, 5);
  return nav + `<div class="card hero"><div class="lbl">貯金の増減（収入−支出）</div><div class="big n ${inc - tot >= 0 ? 'inc' : 'exp'}">${sgn(inc - tot)}</div>
    <div class="grid3"><div class="kpi"><span>食費</span><b class="n">${yen(grp['食費'] || 0)}</b></div><div class="kpi"><span>固定費</span><b class="n">${yen(grp['固定費'] || 0)}</b></div><div class="kpi"><span>変動費</span><b class="n">${yen(grp['変動費'] || 0)}</b></div></div>
    <p class="hist">🤖 AI・ツール代 ${yen(by['AI・ツール代'] || 0)}（事業の経費に使えます）${biz ? `<br>📦 せどり仕入れ ${yen(biz)}（収支には含めていません）` : ''}</p></div>
  <div class="card"><h3>カテゴリの割合</h3>${tot ? '<div class="chartbox"><canvas id="cPie"></canvas></div>' : '<p class="empty">記録がありません</p>'}</div>
  <div class="card"><h3>日ごとの支出</h3><div class="chartbox"><canvas id="cDay"></canvas></div></div>
  <div class="card"><h3>よく使ったお店</h3>${stores.length ? stores.map(([k, v]) => `<div class="hbar"><span class="nm">${esc(k)}</span><div class="tr"><div style="width:${v / stores[0][1] * 100}%"></div></div><span class="v n">${yen(v)}</span></div>`).join('') : '<p class="empty">記録がありません</p>'}</div>`;
}
function drawCharts() {
  const M = MON[mon]; if (!M || !window.Chart) return;
  Chart.defaults.color = '#8e8e93'; Chart.defaults.font.family = 'Inter, "Noto Sans JP", sans-serif';
  const by = {}; M.expenses.forEach(e => by[e.category] = (by[e.category] || 0) + e.amount);
  const arr = CATS.filter(c => c.id !== BIZ && by[c.id] > 0).sort((a, b) => by[b.id] - by[a.id]);
  if ($('#cPie') && arr.length) charts.push(new Chart($('#cPie'), { type: 'doughnut', data: { labels: arr.map(c => c.id), datasets: [{ data: arr.map(c => by[c.id]), backgroundColor: arr.map(c => c.c), borderWidth: 0 }] }, options: { maintainAspectRatio: false, cutout: '62%', plugins: { legend: { position: 'right', labels: { color: '#f5f5f7', boxWidth: 10, font: { size: 12 } } }, tooltip: { callbacks: { label: x => `${x.label} ${yen(x.raw)}` } } } } }));
  const last = new Date(+mon.slice(0, 4), +mon.slice(5, 7), 0).getDate(); const lab = [], val = [];
  for (let i = 1; i <= last; i++) { const k = mon + '-' + pad(i); lab.push(i); val.push(M.expenses.filter(e => e.date === k && life(e)).reduce((s, e) => s + e.amount, 0)); }
  if ($('#cDay')) charts.push(new Chart($('#cDay'), { type: 'bar', data: { labels: lab, datasets: [{ data: val, backgroundColor: '#FFD60A', borderRadius: 4 }] }, options: { maintainAspectRatio: false, plugins: { legend: { display: false }, tooltip: { callbacks: { label: x => yen(x.raw) } } }, scales: { x: { grid: { display: false } }, y: { grid: { color: '#1d1d20' }, ticks: { callback: v => v >= 10000 ? v / 10000 + '万' : v } } } } }));
}

function viewSet() {
  const F = FIXED || [];
  const opts = [...CATS.filter(c => c.g === '固定費').map(c => c.id), TRANSFER, ...CATS.filter(c => c.g !== '固定費').map(c => c.id)];
  return `<div class="card"><h3>スプレッドシート連携</h3>
    <label class="f" style="margin-top:0">家計用GASのウェブアプリURL</label><input data-set="url" value="${esc(D.gas.url)}" placeholder="https://script.google.com/macros/s/.../exec">
    <label class="f">合言葉（GASのTOKENと同じ）</label><input data-set="token" value="${esc(D.gas.token)}">
    <p class="sub" style="margin-top:8px">配達トラッカー・せどり管理とは別のGASです。URLを取り違えないよう注意してください。</p>
    <div class="btns" style="margin-top:10px"><button class="btn g sm" data-act="test">接続テスト</button><button class="btn g sm" data-act="report">23時の報告を今送る</button></div></div>
  <div class="card"><h3>固定費<span class="t">毎月の引き落とし日に自動で記録</span></h3>
    ${F === null || !FIXED ? '<button class="btn g sm" data-act="loadFixed">読み込む</button>' : F.map((f, i) => `<div style="padding:10px 0;border-top:${i ? '1px solid var(--line)' : '0'}">
      <div class="row"><input data-f="${i}" data-k="name" value="${esc(f.name)}" placeholder="名前（例：家賃）"><input data-f="${i}" data-k="amount" inputmode="numeric" value="${f.amount || ''}" placeholder="金額" style="max-width:110px;text-align:right"></div>
      <div class="row" style="margin-top:6px;align-items:center"><select data-f="${i}" data-k="category">${opts.map(o => `<option ${o === f.category ? 'selected' : ''}>${o}</option>`).join('')}</select>
      <select data-f="${i}" data-k="day" style="max-width:96px">${Array.from({ length: 31 }, (_, d) => `<option value="${d + 1}" ${d + 1 === +f.day ? 'selected' : ''}>${d + 1}日</option>`).join('')}</select>
      <button class="x" data-act="delFixed" data-v="${i}" style="flex:0" aria-label="削除">✕</button></div></div>`).join('')}
    ${FIXED ? `<div class="btns" style="margin-top:10px"><button class="btn g sm" data-act="addFixed">＋ 追加</button><button class="btn sm" data-act="saveFixed">保存</button></div>
    <p class="hist">31日など月末より後の日付は、その月の最終日に記録します。NISA・iDeCoの積立は「資産への移動」を選んでください。</p>` : ''}</div>
  <div class="card"><h3>このアプリについて</h3><p class="sub" style="margin:0;line-height:1.7">レシートや残高のスクショはGASを通してGeminiで読み取り、画像は保存しません。記録は「資産管理シート」の 支出・固定費・資産・資産への移動・収入 シートに入ります。</p></div>`;
}

/* ---------- 操作 ---------- */
document.addEventListener('change', e => {
  const s = e.target.closest('[data-set]'); if (s) { D.gas[s.dataset.set] = s.value.trim(); saveDev(); API.pill(); }
  const f = e.target.closest('[data-f]'); if (f && FIXED) { const x = FIXED[+f.dataset.f]; x[f.dataset.k] = f.dataset.k === 'amount' || f.dataset.k === 'day' ? num(f.value) : f.value; }
});
$('#fab').addEventListener('click', () => pick('receipt', true));

document.addEventListener('click', async e => {
  const el = e.target.closest('[data-act]'); if (!el) return;
  const a = el.dataset.act, v = el.dataset.v; if (el.tagName === 'A') e.preventDefault();
  switch (a) {
    case 'goSet': tab = 'set'; return render();
    case 'close': return closeSheet();
    case 'cam': return pick('receipt', true);
    case 'shot': return pick('receipt', false);
    case 'manual': return manualForm();
    case 'editR': return editReceipt(v);
    case 'bizAll': { readDraft(); const on = el.checked; draft.items.forEach(it => { if (on) { if (it.category !== BIZ) it.prevCat = it.category; it.category = BIZ; } else it.category = it.prevCat || 'その他'; }); return expForm(); }
    case 'addItem': readDraft(); draft.items.push({ name: '', amount: 0, category: draft.items[draft.items.length - 1]?.category || 'その他' }); return expForm();
    case 'delItem': readDraft(); draft.items.splice(+el.dataset.i, 1); if (!draft.items.length) draft.items.push({ name: '', amount: 0, category: 'その他' }); return expForm();
    case 'saveExp': {
      readDraft(); const d = draft;
      const items = d.items.filter(it => num(it.amount) !== 0).map(it => ({ name: it.name, amount: num(it.amount), category: d.social && FOOD.includes(it.category) ? '交際費' : it.category }));
      if (!items.length) return toast('金額を入れてください');
      el.disabled = true; closeSheet();
      return write({ action: 'addExpense', receiptId: d.receiptId, date: d.date, time: d.time, store: d.store.trim(), source: d.source, items }, `${yen(items.reduce((s, i) => s + i.amount, 0))} を記録しました`);
    }
    case 'delReceipt': { if (!confirm('この記録を削除しますか？')) return; const rid = draft.receiptId; closeSheet(); return write({ action: 'deleteReceipt', receiptId: rid }, '削除しました'); }
    case 'mon': mon = addMonth(mon, +v); render(); await loadMonth(mon); syncTypes(); return render();
    case 'addInc': return incForm();
    case 'editInc': { const x = findInc(v); return x ? incForm(x) : null; }
    case 'iType': $$('#iTypes .chip').forEach(c => c.classList.toggle('on', c === el)); $('#iType').value = v; return;
    case 'iNewType': $$('#iTypes .chip').forEach(c => c.classList.toggle('on', c === el)); $('#iType').value = ''; return $('#iType').focus();
    case 'saveInc': {
      const type = $('#iType').value.trim(), amount = num($('#iAmt').value);
      if (!type) return toast('項目を入れてください');
      if (!amount) return toast('金額を入れてください');
      if (incTypes.indexOf(type) < 0) { incTypes = incTypes.concat(type); LS.set('kk.incTypes', incTypes); }
      const body = { action: 'addIncome', id: v || ('I-' + uid()), type, amount, date: $('#iDate').value || today(), memo: $('#iMemo').value.trim() };
      closeSheet();
      return write(body, `${type} ${yen(amount)} を記録しました`);
    }
    case 'delInc': { if (!confirm('この収入を削除しますか？')) return; closeSheet(); return write({ action: 'deleteIncome', id: v }, '削除しました'); }
    case 'seg': listSeg = v; return render();
    case 'btc': return btcForm('buy');
    case 'btcSide': return btcForm(v);
    case 'saveBtc': {
      const amt = num($('#bAmt').value), qty = num($('#bQty').value); if (!qty) return toast('数量を入れてください');
      const sell = v === 'sell'; closeSheet();
      return write({ action: 'addTransfer', to: 'BTC', date: $('#bDate').value, amount: sell ? -amt : amt, qty: sell ? -qty : qty, memo: sell ? '売却' : '購入' }, 'BTCを記録しました');
    }
    case 'aM': return assetForm('メルペイ');
    case 'aN': return assetForm('NISA');
    case 'aI': return assetForm('iDeCo');
    case 'aType': return assetForm(v);
    case 'assetShot': return pick('asset', false, v);
    case 'saveAsset': { const val = num($('#aVal').value); if (!val) return toast('金額を入れてください'); const d = $('#aDate').value; closeSheet(); return write({ action: 'addAsset', type: v, value: val, date: d }, `${v}を記録しました`); }
    case 'test': try { await API.get({ action: 'ping' }); toast('つながりました'); await loadSummary(); } catch (err) { toast('つながりません：' + err.message, 4000); } return;
    case 'report': try { await API.post({ action: 'testReport' }); toast('Discordに送りました'); } catch (err) { toast('送れませんでした：' + err.message, 4000); } return;
    case 'loadFixed': try { FIXED = (await API.get({ action: 'fixed' })).list; LS.set('kk.fixed', FIXED); render(); } catch (err) { toast('読み込めませんでした：' + err.message, 4000); } return;
    case 'addFixed': FIXED.push({ name: '', amount: 0, day: 27, category: '生活固定費', on: true }); return render();
    case 'delFixed': FIXED.splice(+v, 1); return render();
    case 'saveFixed': try { FIXED = (await API.post({ action: 'saveFixed', list: FIXED.filter(f => f.name) })).list; LS.set('kk.fixed', FIXED); toast('固定費を保存しました'); render(); } catch (err) { toast('保存できませんでした：' + err.message, 4000); } return;
  }
});

/* ---------- 起動 ---------- */
window.addEventListener('online', loadSummary);
/* 長く眠ったあと・日付が変わったあとに開いたら、読み込み直して今日の画面にする */
let hiddenAt = 0, openedDay = today();
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
  if (today() !== openedDay || (hiddenAt && Date.now() - hiddenAt > 30 * 60 * 1000)) { if (!draft) return location.reload(); }
  loadSummary();
});
window.addEventListener('pageshow', e => { if (e.persisted && !draft) location.reload(); });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => { });
render(); loadSummary();

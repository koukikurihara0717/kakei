/* =========================================================
   資産管理（家計）GAS  Code.gs
   - 「資産管理シート」（旧：収入トラッカー）に外から書き込む、独立したプロジェクト
   - 配達トラッカー・せどり管理のGASには一切さわらない
   - 役割：レシート/スクショの読み取り（Gemini）、支出・資産・収入（GARAGE・チップなど）の記録、
           毎日23時のDiscord報告、固定費の自動記録、BTCの評価額
   ---------------------------------------------------------
   スクリプト プロパティ（プロジェクトの設定 → スクリプト プロパティ）
     TOKEN           : アプリと合わせる合言葉（好きな文字列）
     GEMINI_API_KEY  : Google AI Studio で発行したキー
     DISCORD_URL     : 家計用チャンネルの Webhook URL
     GEMINI_MODEL    : （任意）使うモデル名。空なら gemini-flash-lite-latest
   ========================================================= */

const SHEET_ID = '1c22AFYeIQPMUHI9gzDRH6NyySMH--wM9bRsOJeuK6bs';
const TZ = 'Asia/Tokyo';
const GOLD = 0xFFD60A;

const CATS = [
  { id: '自炊', g: '食費', e: '🍳' },
  { id: '手軽めし', g: '食費', e: '🍔' },
  { id: 'ご褒美めし', g: '食費', e: '🥩' },
  { id: '生活固定費', g: '固定費', e: '🏠' },
  { id: 'AI・ツール代', g: '固定費', e: '🤖' },
  { id: '返済', g: '固定費', e: '💳' },
  { id: '嗜好品', g: '変動費', e: '☕' },
  { id: '日用品', g: '変動費', e: '🧴' },
  { id: '交通費', g: '変動費', e: '🚃' },
  { id: '交際費', g: '変動費', e: '🍻' },
  { id: '自己投資', g: '変動費', e: '📚' },
  { id: 'その他', g: '変動費', e: '❓' },
  { id: 'せどり仕入れ', g: '事業', e: '📦' }
];
const BIZ = 'せどり仕入れ'; // 支出には記録するが、生活の支出・収支には含めない（せどり利益で差し引き済みのため）
const life = e => e.category !== BIZ;
const CAT_IDS = CATS.map(c => c.id);
const FOOD = ['自炊', '手軽めし', 'ご褒美めし'];
const TRANSFER = '資産への移動';
const ASSET_TYPES = ['メルペイ', 'NISA', 'iDeCo'];

const SH = {
  exp: { name: '支出', head: ['ID', '日付', '時刻', '店名', '品目', '金額', 'カテゴリ', '区分', '記録元', 'レシートID', 'メモ', '登録日時'] },
  fixed: { name: '固定費', head: ['名前', '金額', '引き落とし日', 'カテゴリ', '有効'] },
  asset: { name: '資産', head: ['日付', '種類', '数量', '評価額', 'メモ', '登録日時'] },
  tr: { name: '資産への移動', head: ['ID', '日付', '行き先', '金額', 'BTC数量', 'メモ', '登録日時'] },
  inc: { name: '収入', head: ['ID', '日付', '項目', '金額', 'メモ', '登録日時'] }
};
// 収入タブの項目（配達アプリ以外の収入）。ここにない項目もアプリから自由に追加でき、一度使った項目は次から候補に出る
const INCOME_TYPES = ['GARAGE', 'チップ', 'お手伝い'];

/* ---------- 初回だけ実行：シート作成とトリガー登録 ---------- */
function setup() {
  const ss = book();
  Object.values(SH).forEach(s => {
    let sh = ss.getSheetByName(s.name);
    if (!sh) sh = ss.insertSheet(s.name);
    if (sh.getLastRow() === 0) {
      sh.appendRow(s.head);
      sh.setFrozenRows(1);
      sh.getRange(1, 1, 1, s.head.length).setFontWeight('bold');
    }
  });
  ScriptApp.getProjectTriggers().forEach(t => {
    if (['dailyReport', 'fixedCostJob'].indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('dailyReport').timeBased().atHour(23).nearMinute(0).everyDays(1).inTimezone(TZ).create();
  ScriptApp.newTrigger('fixedCostJob').timeBased().atHour(0).nearMinute(30).everyDays(1).inTimezone(TZ).create();
  const p = props();
  const miss = ['TOKEN', 'GEMINI_API_KEY', 'DISCORD_URL'].filter(k => !p.getProperty(k));
  Logger.log(miss.length ? '未設定のスクリプトプロパティ: ' + miss.join(', ') : '準備OK');
}

/* ---------- 入口 ---------- */
function doGet(e) {
  return handle(() => {
    const q = e.parameter || {};
    auth(q.token);
    switch (q.action) {
      case 'ping': return { ok: true, cats: CATS };
      case 'summary': return summary(q.date || today());
      case 'month': return monthData(q.ym || today().slice(0, 7));
      case 'fixed': return { ok: true, list: readFixed() };
      case 'incomeTypes': return { ok: true, types: incomeTypes() };
      default: throw new Error('unknown action');
    }
  });
}

function doPost(e) {
  return handle(() => {
    const b = JSON.parse(e.postData.contents || '{}');
    auth(b.token);
    const lock = LockService.getScriptLock();
    if (b.action !== 'scan') lock.waitLock(20000);
    try {
      switch (b.action) {
        case 'scan': return scan(b);
        case 'addExpense': return addExpense(b);
        case 'deleteReceipt': return deleteWhere(SH.exp, 9, b.receiptId);
        case 'deleteRow': return deleteWhere(SH.exp, 0, b.id);
        case 'updateRow': return updateRow(b);
        case 'saveFixed': return saveFixed(b.list || []);
        case 'addAsset': return addAsset(b);
        case 'addTransfer': return addTransfer(b);
        case 'deleteTransfer': return deleteWhere(SH.tr, 0, b.id);
        case 'addIncome': return addIncome(b);
        case 'deleteIncome': return deleteWhere(SH.inc, 0, b.id);
        case 'testReport': dailyReport(); return { ok: true };
        default: throw new Error('unknown action');
      }
    } finally { try { lock.releaseLock(); } catch (x) { } }
  });
}

function handle(fn) {
  let out;
  try { out = fn(); } catch (err) { out = { ok: false, error: String(err && err.message || err) }; }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}
function auth(t) {
  const tok = props().getProperty('TOKEN');
  if (!tok) throw new Error('GASにTOKENが設定されていません');
  if (String(t || '') !== tok) throw new Error('合言葉が違います');
}

/* ---------- util ---------- */
function props() { return PropertiesService.getScriptProperties(); }
function book() { return SpreadsheetApp.openById(SHEET_ID); }
function sheet(def) {
  const ss = book(); let sh = ss.getSheetByName(def.name);
  if (!sh) { sh = ss.insertSheet(def.name); sh.appendRow(def.head); sh.setFrozenRows(1); }
  return sh;
}
function rows(def) {
  const sh = sheet(def); const n = sh.getLastRow();
  if (n < 2) return [];
  return sh.getRange(2, 1, n - 1, def.head.length).getValues();
}
function fmtD(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'yyyy-MM-dd');
  const s = String(v || '').trim().replace(/\//g, '-');
  const m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  return m ? m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2) : s;
}
function fmtT(v) {
  if (v instanceof Date) return Utilities.formatDate(v, TZ, 'HH:mm');
  return String(v || '');
}
function today() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'); }
function nowStr() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'); }
function n(v) { const x = Number(String(v == null ? '' : v).replace(/[^\d.\-]/g, '')); return isNaN(x) ? 0 : x; }
function yen(v) { v = Math.round(v || 0); return (v < 0 ? '−' : '') + '¥' + Math.abs(v).toLocaleString('ja-JP'); }
function signed(v) { v = Math.round(v || 0); return (v >= 0 ? '+' : '−') + '¥' + Math.abs(v).toLocaleString('ja-JP'); }
function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function catOf(id) { return CATS.filter(c => c.id === id)[0] || CATS[CATS.length - 1]; }
function addDays(ds, k) { const d = new Date(ds + 'T12:00:00+09:00'); d.setDate(d.getDate() + k); return Utilities.formatDate(d, TZ, 'yyyy-MM-dd'); }
function lastDay(ym) { const y = +ym.slice(0, 4), m = +ym.slice(5, 7); return new Date(y, m, 0).getDate(); }

/* ---------- 支出 ---------- */
function addExpense(b) {
  const items = (b.items || []).filter(it => it && (n(it.amount) !== 0 || it.name));
  if (!items.length) throw new Error('品目がありません');
  const rid = b.receiptId || ('R-' + uid());
  deleteWhere(SH.exp, 9, rid); // 同じレシートの送り直しは上書き
  const date = fmtD(b.date) || today();
  const out = items.map(it => {
    const cat = CAT_IDS.indexOf(it.category) >= 0 ? it.category : 'その他';
    return [it.id || uid(), date, b.time || '', b.store || '', it.name || '', Math.round(n(it.amount)), cat, catOf(cat).g, b.source || 'レシート', rid, b.memo || '', nowStr()];
  });
  const sh = sheet(SH.exp);
  sh.getRange(sh.getLastRow() + 1, 1, out.length, out[0].length).setValues(out);
  return { ok: true, receiptId: rid, count: out.length };
}

function updateRow(b) {
  const sh = sheet(SH.exp); const v = rows(SH.exp);
  for (let i = 0; i < v.length; i++) {
    if (String(v[i][0]) === String(b.id)) {
      const f = b.fields || {};
      if (f.name != null) sh.getRange(i + 2, 5).setValue(f.name);
      if (f.amount != null) sh.getRange(i + 2, 6).setValue(Math.round(n(f.amount)));
      if (f.category != null && CAT_IDS.indexOf(f.category) >= 0) { sh.getRange(i + 2, 7).setValue(f.category); sh.getRange(i + 2, 8).setValue(catOf(f.category).g); }
      if (f.date != null) sh.getRange(i + 2, 2).setValue(fmtD(f.date));
      if (f.store != null) sh.getRange(i + 2, 4).setValue(f.store);
      return { ok: true };
    }
  }
  throw new Error('見つかりません');
}

function deleteWhere(def, col, val) {
  if (!val) return { ok: true, deleted: 0 };
  const sh = sheet(def); const v = rows(def); let k = 0;
  for (let i = v.length - 1; i >= 0; i--) if (String(v[i][col]) === String(val)) { sh.deleteRow(i + 2); k++; }
  return { ok: true, deleted: k };
}

function readExp() {
  return rows(SH.exp).filter(r => r[0] !== '').map(r => ({
    id: String(r[0]), date: fmtD(r[1]), time: fmtT(r[2]), store: String(r[3]), name: String(r[4]),
    amount: n(r[5]), category: String(r[6]), group: String(r[7]), source: String(r[8]), receiptId: String(r[9]), memo: String(r[10])
  }));
}

/* ---------- 固定費 ---------- */
function readFixed() {
  return rows(SH.fixed).filter(r => r[0] !== '').map(r => ({
    name: String(r[0]), amount: n(r[1]), day: Math.min(31, Math.max(1, n(r[2]) || 1)), category: String(r[3] || '生活固定費'),
    on: !(r[4] === false || String(r[4]).toUpperCase() === 'FALSE' || r[4] === 'いいえ')
  }));
}
function saveFixed(list) {
  const sh = sheet(SH.fixed);
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, SH.fixed.head.length).clearContent();
  const out = list.filter(f => f.name).map(f => [f.name, Math.round(n(f.amount)), Math.min(31, Math.max(1, n(f.day) || 1)), f.category || '生活固定費', f.on !== false]);
  if (out.length) sh.getRange(2, 1, out.length, out[0].length).setValues(out);
  return { ok: true, list: readFixed() };
}

/* 毎日0:30ごろ：今日が引き落とし日の固定費を記録（月末より大きい日付は月末に） */
function fixedCostJob() {
  const d = today(), ym = d.slice(0, 7), day = +d.slice(8, 10), last = lastDay(ym);
  const exp = readExp(), tr = readTransfers();
  readFixed().forEach(f => {
    if (!f.on) return;
    const due = Math.min(f.day, last);
    if (due !== day) return;
    const key = 'F-' + ym + '-' + f.name;
    if (f.category === TRANSFER) {
      if (tr.some(t => t.id === key)) return;
      addTransfer({ id: key, date: d, to: f.name, amount: f.amount, memo: '固定（自動）' });
    } else {
      if (exp.some(e => e.receiptId === key)) return;
      addExpense({ receiptId: key, date: d, store: f.name, source: '固定費', items: [{ name: f.name, amount: f.amount, category: f.category }] });
    }
  });
}

/* ---------- 資産 ---------- */
function addAsset(b) {
  if (ASSET_TYPES.indexOf(b.type) < 0) throw new Error('種類が違います');
  const sh = sheet(SH.asset);
  sh.appendRow([fmtD(b.date) || today(), b.type, b.qty === '' || b.qty == null ? '' : n(b.qty), Math.round(n(b.value)), b.memo || '', nowStr()]);
  return { ok: true };
}
function addTransfer(b) {
  const sh = sheet(SH.tr); const id = b.id || ('T-' + uid());
  deleteWhere(SH.tr, 0, id);
  sh.appendRow([id, fmtD(b.date) || today(), b.to || 'BTC', Math.round(n(b.amount)), b.qty === '' || b.qty == null ? '' : n(b.qty), b.memo || '', nowStr()]);
  return { ok: true, id: id };
}
function readTransfers() {
  return rows(SH.tr).filter(r => r[0] !== '').map(r => ({ id: String(r[0]), date: fmtD(r[1]), to: String(r[2]), amount: n(r[3]), qty: n(r[4]), memo: String(r[5]) }));
}
function latestAssets() {
  const out = {};
  rows(SH.asset).forEach(r => {
    const t = String(r[1]), d = fmtD(r[0]);
    if (!out[t] || d >= out[t].date) out[t] = { date: d, value: n(r[3]) };
  });
  return out;
}

/* ---------- BTC ---------- */
function btcPrice() {
  const c = CacheService.getScriptCache(); const hit = c.get('btc');
  if (hit) return +hit;
  let p = 0;
  try {
    const r = UrlFetchApp.fetch('https://api.bitflyer.com/v1/ticker?product_code=BTC_JPY', { muteHttpExceptions: true });
    if (r.getResponseCode() === 200) p = n(JSON.parse(r.getContentText()).ltp);
  } catch (e) { }
  if (!p) {
    try {
      const r = UrlFetchApp.fetch('https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=jpy', { muteHttpExceptions: true });
      if (r.getResponseCode() === 200) p = n(JSON.parse(r.getContentText()).bitcoin.jpy);
    } catch (e) { }
  }
  if (p) {
    c.put('btc', String(p), 600);
    const hist = JSON.parse(props().getProperty('btc_hist') || '{}');
    hist[today()] = p;
    const keys = Object.keys(hist).sort(); while (keys.length > 60) delete hist[keys.shift()];
    props().setProperty('btc_hist', JSON.stringify(hist));
  }
  return p;
}
function btcInfo() {
  const qty = readTransfers().filter(t => t.to === 'BTC').reduce((s, t) => s + t.qty, 0);
  const cost = readTransfers().filter(t => t.to === 'BTC').reduce((s, t) => s + t.amount, 0);
  const price = btcPrice();
  const hist = JSON.parse(props().getProperty('btc_hist') || '{}');
  const prevKey = Object.keys(hist).sort().filter(k => k < today()).pop();
  const prev = prevKey ? hist[prevKey] : 0;
  const chg = prev && price ? (price - prev) / prev * 100 : null;
  return { qty: qty, cost: cost, price: price, value: Math.round(qty * price), chg: chg };
}

/* ---------- 収入（手入力：GARAGE・チップなど、配達アプリ以外） ---------- */
function addIncome(b) {
  const type = String(b.type || '').trim();
  if (!type) throw new Error('項目を選んでください');
  const amount = Math.round(n(b.amount));
  if (!amount) throw new Error('金額を入れてください');
  const id = b.id || ('I-' + uid());
  deleteWhere(SH.inc, 0, id); // 同じIDの送り直し・編集は上書き
  sheet(SH.inc).appendRow([id, fmtD(b.date) || today(), type, amount, b.memo || '', nowStr()]);
  return { ok: true, id: id };
}
function readIncome() {
  return rows(SH.inc).filter(r => r[0] !== '').map(r => ({ id: String(r[0]), date: fmtD(r[1]), type: String(r[2]), amount: n(r[3]), memo: String(r[4]) }));
}
function incomeTypes() {
  const used = readIncome().map(x => x.type).filter(Boolean);
  return INCOME_TYPES.concat(used).filter((t, i, a) => a.indexOf(t) === i);
}

/* ---------- 収入（配達トラッカー・せどり管理のシートを読む＋収入タブの手入力） ---------- */
function colIdx(head, name) { return head.map(String).indexOf(name); }
function incomeFor(prefix) { // prefix: 'YYYY-MM-DD' か 'YYYY-MM'
  const ss = book(); let delivery = 0, sedori = 0;
  const d = ss.getSheetByName('日別');
  if (d && d.getLastRow() > 1) {
    const v = d.getDataRange().getValues(); const a = colIdx(v[0], '日付'), b = colIdx(v[0], '売上');
    if (a >= 0 && b >= 0) v.slice(1).forEach(r => { if (fmtD(r[a]).indexOf(prefix) === 0) delivery += n(r[b]); });
  }
  const s = ss.getSheetByName('せどり明細');
  if (s && s.getLastRow() > 1) {
    const v = s.getDataRange().getValues(); const a = colIdx(v[0], '取引完了日'), b = colIdx(v[0], '利益');
    if (a >= 0 && b >= 0) v.slice(1).forEach(r => { if (fmtD(r[a]).indexOf(prefix) === 0) sedori += n(r[b]); });
  }
  let other = 0; const byType = {};
  readIncome().forEach(x => { if (x.date.indexOf(prefix) === 0) { other += x.amount; byType[x.type] = (byType[x.type] || 0) + x.amount; } });
  return { delivery: delivery, sedori: sedori, other: other, byType: byType, total: delivery + sedori + other };
}

/* ---------- アプリ用のまとめ ---------- */
function summary(date) {
  const ym = date.slice(0, 7);
  const exp = readExp();
  const todayRows = exp.filter(e => e.date === date);
  const monthRows = exp.filter(e => e.date.indexOf(ym) === 0);
  const byCat = {}; const days = {};
  monthRows.forEach(e => { byCat[e.category] = (byCat[e.category] || 0) + e.amount; if (life(e)) days[e.date] = (days[e.date] || 0) + e.amount; });
  const tr = readTransfers().filter(t => t.date.indexOf(ym) === 0);
  const assets = latestAssets(); const btc = btcInfo();
  const total = ASSET_TYPES.reduce((s, t) => s + (assets[t] ? assets[t].value : 0), 0) + btc.value;
  return {
    ok: true, date: date, cats: CATS,
    today: { expenses: todayRows, total: sum(todayRows.filter(life)), biz: sum(todayRows.filter(e => !life(e))), income: incomeFor(date) },
    month: { ym: ym, incomes: readIncome().filter(x => x.date.indexOf(ym) === 0), total: sum(monthRows.filter(life)), biz: sum(monthRows.filter(e => !life(e))), byCat: byCat, days: days, income: incomeFor(ym), transfers: tr, transferTotal: tr.reduce((s, t) => s + t.amount, 0) },
    assets: { items: assets, btc: btc, total: total }
  };
}
function monthData(ym) {
  return { ok: true, ym: ym, expenses: readExp().filter(e => e.date.indexOf(ym) === 0), transfers: readTransfers().filter(t => t.date.indexOf(ym) === 0), incomes: readIncome().filter(x => x.date.indexOf(ym) === 0), income: incomeFor(ym), incomeTypes: incomeTypes() };
}
function sum(a) { return a.reduce((s, e) => s + e.amount, 0); }

/* ---------- Gemini でレシート・スクショを読む ---------- */
function scan(b) {
  if (!b.data) throw new Error('画像がありません');
  const kind = b.kind || 'receipt';
  const prompt = kind === 'asset' ? assetPrompt(b.hint) : receiptPrompt();
  const j = gemini(prompt, b.mime || 'image/jpeg', b.data);
  if (kind === 'asset') return { ok: true, result: { value: Math.round(n(j.value)), qty: j.qty == null ? '' : n(j.qty), note: j.note || '' } };
  let items = (j.items || []).map(it => ({ name: String(it.name || ''), amount: Math.round(n(it.amount)), category: CAT_IDS.indexOf(it.category) >= 0 ? it.category : 'その他' })).filter(it => it.amount !== 0);
  const total = Math.round(n(j.total));
  const s = items.reduce((a, it) => a + it.amount, 0);
  if (total && items.length && s !== total) {
    const big = items.slice().sort((a, c) => c.amount - a.amount)[0];
    items.push({ name: total > s ? '税・端数の調整' : '値引き・ポイント', amount: total - s, category: big.category });
  }
  return { ok: true, result: { store: String(j.store || ''), date: fmtD(j.date || ''), time: String(j.time || ''), items: items, total: total || s, kind: String(j.kind || 'receipt') } };
}

function receiptPrompt() {
  return [
    'この画像はレシート、領収書、またはネット通販の注文画面・決済画面のスクリーンショットです。',
    '家計簿に記録するため、内容を読み取って次のJSONだけを返してください。説明文は不要です。',
    '{"store":"店名（チェーン名＋店舗名。分からなければ空）","date":"YYYY-MM-DD（不明なら空）","time":"HH:MM（不明なら空）",',
    '"items":[{"name":"品目名（短く分かりやすく）","amount":税込の金額（数値）,"category":"カテゴリ"}],',
    '"total":実際に支払った合計金額（数値）,"kind":"receipt か screenshot"}',
    '',
    'カテゴリは必ず次のどれか1つ：' + CAT_IDS.join('、'),
    'ルール：',
    '- 自炊＝スーパー等で買う食材・調味料・米・料理に使うもの',
    '- 手軽めし＝ファストフード、牛丼、ラーメン、コンビニやスーパーの弁当・おにぎり・パン・惣菜など、すぐ食べる食事',
    '- ご褒美めし＝焼肉、寿司、コース料理など、ちょっといい外食',
    '- 嗜好品＝お菓子、ジュース、エナジードリンク、コーヒー、カフェ、酒、たばこ、シーシャ',
    '- 日用品＝洗剤、ティッシュ、衛生用品、ケーブルなどの消耗品や雑貨',
    '- 交通費＝電車、バス、タクシー、シェアサイクル、駐輪場',
    '- 自己投資＝本、映画、講座、学習ツール',
    '- AI・ツール代＝ClaudeやChatGPTなどAIやソフトの課金',
    '- 生活固定費＝家賃、電気・ガス・水道、通信費、サブスク',
    '- せどり仕入れ＝転売用に仕入れた商品。レシートからは判断しにくいので、明らかな場合（買取店・リサイクルショップでの中古ブランド品・家電の購入など）以外は使わない',
    '- どれにも当てはまらないものは その他',
    '- 1枚のレシートでも品目ごとにカテゴリを分ける（コンビニのおにぎりは手軽めし、ジュースは嗜好品）',
    '- 外税表示の場合は各品目に税を含めた金額にする。値引きは該当品目から引くか、マイナスの品目にする',
    '- 小計・合計・お預かり・お釣り・ポイント残高の行は品目に入れない',
    '- 読めない文字は推測しすぎず、品目名は読める範囲で短く'
  ].join('\n');
}
function assetPrompt(hint) {
  return [
    'この画像は資産の残高画面のスクリーンショットです（種類のヒント：' + (hint || '不明') + '）。',
    '次のJSONだけを返してください。',
    '{"value":円での評価額・残高の合計（数値）,"qty":ビットコインの保有数量（あれば数値、なければnull）,"note":"読み取った内容の短いメモ"}',
    '- メルペイの場合は、残高とポイントの合計を value にする',
    '- NISA・iDeCoの場合は、評価額（時価）の合計を value にする。損益ではなく評価額',
    '- 数字が読めない場合は value を 0 にする'
  ].join('\n');
}

function gemini(prompt, mime, data) {
  const key = props().getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('GASにGEMINI_API_KEYが設定されていません');
  // 速さ重視：lite（約1〜3秒）→ 読めなければ通常版（数十秒かかることがある）
  const first = props().getProperty('GEMINI_MODEL') || 'gemini-flash-lite-latest';
  const models = [first, 'gemini-3.5-flash-lite', 'gemini-flash-latest'].filter((m, i, a) => a.indexOf(m) === i);
  const body = {
    contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mime, data: data } }] }],
    generationConfig: { responseMimeType: 'application/json' }
  };
  let last = '';
  for (let i = 0; i < models.length; i++) {
    const r = UrlFetchApp.fetch('https://generativelanguage.googleapis.com/v1beta/models/' + models[i] + ':generateContent', {
      method: 'post', contentType: 'application/json', payload: JSON.stringify(body), muteHttpExceptions: true,
      headers: { 'x-goog-api-key': key }
    });
    const code = r.getResponseCode(); const txt = r.getContentText();
    if (code === 200) {
      const j = JSON.parse(txt);
      const parts = (((j.candidates || [])[0] || {}).content || {}).parts || [];
      const t = parts.filter(p => !p.thought).map(p => p.text || '').join('').replace(/```json|```/g, '').trim();
      const mm = t.match(/\{[\s\S]*\}/);
      try { const j = JSON.parse(mm ? mm[0] : t); if (j && (j.items || j.value != null)) return j; last = '読み取り結果が空でした'; }
      catch (e) { last = '読み取り結果を解析できませんでした'; }
      Logger.log(models[i] + ' 解析失敗: ' + t.slice(0, 200));
      continue;
    }
    last = 'Gemini ' + code + ': ' + txt.slice(0, 200);
    Logger.log(models[i] + ' → ' + code + ' ' + txt.slice(0, 200));
    if (code === 401 || code === 403) break; // キーの問題は他のモデルでも同じ
  }
  throw new Error(last || '読み取りに失敗しました');
}

/* ---------- Discord ---------- */
function discord(payload) {
  const url = props().getProperty('DISCORD_URL');
  if (!url) { Logger.log('DISCORD_URL未設定'); return; }
  UrlFetchApp.fetch(url, { method: 'post', contentType: 'application/json', payload: JSON.stringify(payload), muteHttpExceptions: true });
}
function chartUrl(cfg, w, h) {
  return 'https://quickchart.io/chart?bkg=%23111113&w=' + (w || 500) + '&h=' + (h || 300) + '&c=' + encodeURIComponent(JSON.stringify(cfg));
}

/* 毎日23時：今日の収入と支出、今月のトップ3、BTC */
function dailyReport() {
  const d = today(), ym = d.slice(0, 7);
  const S = summary(d);
  const lines = [];
  const wd = ['日', '月', '火', '水', '木', '金', '土'][new Date(d + 'T12:00:00+09:00').getDay()];

  // 今日の支出（店ごと）
  lines.push('💸 **今日の支出　' + yen(S.today.total) + '**');
  if (!S.today.expenses.length) lines.push('今日の記録はありません（レシートの撮り忘れはない？）');
  else {
    const g = {}; const order = [];
    S.today.expenses.forEach(e => { const k = e.receiptId || e.id; if (!g[k]) { g[k] = { store: e.store || '店名なし', items: [], sum: 0, cats: {} }; order.push(k); } if (['税・端数の調整', '値引き・ポイント'].indexOf(e.name) < 0) g[k].items.push(e.name); g[k].sum += e.amount; g[k].cats[e.category] = 1; });
    order.forEach(k => {
      const x = g[k]; let names = x.items.slice(0, 4).join('・'); if (x.items.length > 4) names += ' ほか' + (x.items.length - 4) + '点';
      lines.push('・' + x.store + '　' + names + '　' + yen(x.sum) + '（' + Object.keys(x.cats).join('・') + '）');
    });
  }
  lines.push('');
  // 今日の収入
  const inc = S.today.income;
  lines.push('💰 **今日の収入　' + yen(inc.total) + '**');
  lines.push('・配達 ' + yen(inc.delivery) + '　・せどり利益 ' + yen(inc.sedori) + Object.keys(inc.byType).map(k => '　・' + k + ' ' + yen(inc.byType[k])).join(''));
  lines.push('');
  lines.push('📈 **今日の収支　' + signed(inc.total - S.today.total) + '**');
  if (S.today.biz) lines.push('📦 せどり仕入れ ' + yen(S.today.biz) + '（生活の支出・収支には含めていません）');
  lines.push('');
  // 今月トップ3（カテゴリ内でいちばん使った店も）
  const monthExp = readExp().filter(e => e.date.indexOf(ym) === 0);
  const top = Object.keys(S.month.byCat).filter(k => k !== BIZ).map(k => [k, S.month.byCat[k]]).sort((a, b) => b[1] - a[1]).slice(0, 3);
  if (top.length) {
    lines.push('🔥 **今月の支出トップ3**');
    top.forEach((t, i) => {
      const st = {}; monthExp.filter(e => e.category === t[0]).forEach(e => { const s = e.store || '店名なし'; st[s] = (st[s] || 0) + e.amount; });
      const ts = Object.keys(st).sort((a, b) => st[b] - st[a])[0];
      const share = ts && Object.keys(st).length > 1 ? '（うち' + ts + ' ' + yen(st[ts]) + '）' : '';
      lines.push((i + 1) + '. ' + catOf(t[0]).e + ' ' + t[0] + ' ' + yen(t[1]) + share);
    });
    lines.push('');
  }
  lines.push('🗓 **今月**　収入 ' + yen(S.month.income.total) + '　支出 ' + yen(S.month.total) + '　収支 ' + signed(S.month.income.total - S.month.total));
  if (S.month.biz) lines.push('　📦 せどり仕入れ ' + yen(S.month.biz) + '（売れたら利益として収入に入ります）');
  if (S.month.transferTotal) lines.push('　資産への移動 ' + yen(S.month.transferTotal) + '（支出には含めていません）');
  // BTC
  const b = S.assets.btc;
  if (b.qty) {
    const chg = b.chg == null ? '' : '（前日比 ' + (b.chg >= 0 ? '+' : '') + b.chg.toFixed(1) + '%）';
    lines.push('');
    lines.push('₿ **BTC評価額 ' + yen(b.value) + '**' + chg + '　保有 ' + b.qty + ' BTC');
  }

  const embed = { title: '📊 ' + (+d.slice(5, 7)) + '/' + (+d.slice(8, 10)) + '（' + wd + '）のお金', description: lines.join('\n').slice(0, 4000), color: GOLD };
  if (top.length) {
    embed.image = { url: chartUrl({ type: 'horizontalBar', data: { labels: top.map(t => t[0]), datasets: [{ data: top.map(t => t[1]), backgroundColor: '#FFD60A' }] }, options: { legend: { display: false }, scales: { xAxes: [{ ticks: { fontColor: '#8e8e93', beginAtZero: true } }], yAxes: [{ ticks: { fontColor: '#f5f5f7', fontSize: 14 } }] } } }, 500, 180) };
  }
  const embeds = [embed];
  if (addDays(d, 1).slice(8, 10) === '01') monthlyEmbed(ym).forEach(x => embeds.push(x));
  discord({ username: '資産管理', embeds: embeds });
}

/* 月末：カテゴリの円グラフ・日ごとの支出・総資産 */
function monthlyEmbed(ym) {
  const S = summary(today());
  const cats = CATS.filter(c => c.id !== BIZ).map(c => [c.id, S.month.byCat[c.id] || 0]).filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]);
  const groups = {}; cats.forEach(c => { const g = catOf(c[0]).g; groups[g] = (groups[g] || 0) + c[1]; });
  const days = []; const vals = []; for (let i = 1; i <= lastDay(ym); i++) { const k = ym + '-' + ('0' + i).slice(-2); days.push(i); vals.push(S.month.days[k] || 0); }
  const prevTotal = n(props().getProperty('asset_' + prevYm(ym)));
  props().setProperty('asset_' + ym, String(S.assets.total));
  const lines = [
    '収入 ' + yen(S.month.income.total) + '（配達 ' + yen(S.month.income.delivery) + '・せどり ' + yen(S.month.income.sedori) + Object.keys(S.month.income.byType).map(k => '・' + k + ' ' + yen(S.month.income.byType[k])).join('') + '）',
    '支出 ' + yen(S.month.total) + '　→ 貯金の増減 **' + signed(S.month.income.total - S.month.total) + '**',
    '資産への移動 ' + yen(S.month.transferTotal) + '　📦 せどり仕入れ ' + yen(S.month.biz),
    '',
    Object.keys(groups).map(g => g + ' ' + yen(groups[g])).join('　'),
    '🤖 AI・ツール代 ' + yen(S.month.byCat['AI・ツール代'] || 0) + '（事業の経費に使えます）',
    '',
    '🏦 総資産 ' + yen(S.assets.total) + (prevTotal ? '（先月末比 ' + signed(S.assets.total - prevTotal) + '）' : '')
  ];
  const pal = ['#FFD60A', '#ff9f0a', '#ff453a', '#bf5af2', '#64d2ff', '#30d158', '#c8ff00', '#ff375f', '#5e5ce6', '#ac8e68', '#8e8e93', '#f5f5f7'];
  return [{
    title: '🗓 ' + (+ym.slice(5, 7)) + '月のまとめ', color: GOLD, description: lines.join('\n'),
    image: { url: chartUrl({ type: 'doughnut', data: { labels: cats.map(c => c[0]), datasets: [{ data: cats.map(c => c[1]), backgroundColor: pal.slice(0, cats.length), borderWidth: 0 }] }, options: { legend: { position: 'right', labels: { fontColor: '#f5f5f7', fontSize: 13 } } } }, 560, 320) }
  }, {
    title: '日ごとの支出', color: GOLD,
    image: { url: chartUrl({ type: 'bar', data: { labels: days, datasets: [{ data: vals, backgroundColor: '#FFD60A' }] }, options: { legend: { display: false }, scales: { xAxes: [{ ticks: { fontColor: '#8e8e93' } }], yAxes: [{ ticks: { fontColor: '#8e8e93', beginAtZero: true } }] } } }, 560, 260) }
  }];
}
function prevYm(ym) { let y = +ym.slice(0, 4), m = +ym.slice(5, 7) - 1; if (!m) { m = 12; y--; } return y + '-' + ('0' + m).slice(-2); }

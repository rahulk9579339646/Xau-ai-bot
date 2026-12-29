/* =========================================================
   XAUUSD THREE-STRATEGY RENDER SERVER
   SECTION 1: Strategy #5 — Support/Resistance Rejection
   SECTION 2: P78 — exact existing conditions retained
   SECTION 3: Order Flow — original wick/delta/absorption conditions retained
   SECTION 4+: independent Telegram switches + separate lot compounding

   Required packages: express, ws
   Required Render env: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID
   Optional: TWELVE_DATA_API_KEY, HF_SECRET, EXECUTION_SECRET, LIQUID_AUTO_TRADE
   Lot defaults: Strategy #5 0.01, P78 0.01, Order Flow 0.05.
   Report closed outcomes to POST /risk/{strategy}/result:
     {"result":"WIN","pnl":12.5} or {"result":"LOSS","pnl":-5}
   This server does not directly place broker orders.
   ========================================================= */

import express from "express";
import WebSocket from "ws";

const app = express();
app.use(express.json({limit:"1mb"}));
app.use((req,res,next)=>{
  res.setHeader("Access-Control-Allow-Origin","*");
  res.setHeader("Access-Control-Allow-Methods","GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers","Content-Type,X-HF-Secret,X-Execution-Secret");
  if(req.method === "OPTIONS") return res.status(204).end();
  next();
});

// Legacy strategy decision endpoints are intentionally retired. The new engine is served under /engine.
app.use((req,res,next)=>{
  const retired = new Set(['/strategy5/decision','/strategy5/status','/p78/decision','/p78/status','/orderflow/signal','/orderflow/status','/orderflow/footprint','/master/decision','/master/status']);
  if(retired.has(req.path)) return res.status(410).json({success:false,status:'RETIRED',message:'Legacy strategies have been replaced. Use /engine/signals/decision and /engine/signals/status.'});
  next();
});

const PORT=process.env.PORT||10000;
const TWELVE_DATA_API_KEY=process.env.TWELVE_DATA_API_KEY||"";
const TELEGRAM_BOT_TOKEN=process.env.TELEGRAM_BOT_TOKEN||"";
const TELEGRAM_CHAT_ID=process.env.TELEGRAM_CHAT_ID||"";
const LIQUID_AUTO_TRADE=String(process.env.LIQUID_AUTO_TRADE||"false").toLowerCase()==="true";
const HF_SECRET=process.env.HF_SECRET||"";
const GOOGLE_SHEETS_WEBHOOK_URL=process.env.GOOGLE_SHEETS_WEBHOOK_URL||"";
const SYMBOL="XAU/USD";
const OUTPUT_SYMBOL="XAUUSD";
const TF={"1H":"1h","15M":"15min","5M":"5min"};
const CACHE=new Map();
const CACHE_MS=3000;
const LIVE_PRICE_CACHE_MS=10000;
let liveGoldPriceCache=null;
let twelveDataCooldownUntil=0;
let twelveDataLastError=null;
let marketDataStatus={status:"NOT_CHECKED",source:null,lastCandleTime:null,candleClose:null,livePrice:null,deviation:null,allowedDeviation:null,quoteAgeSeconds:null,checkedAt:null,error:null};
let lastScan=null,lastSignalKey=null,lastTelegram=null,lastError=null;
const telegramEnabledByStrategy = { strategy5: true, p78: true, orderflow: true, master: true };

// Closed-trade reporting is grouped by India-local date (IST). In-memory only:
// reports reset if the Render service process is redeployed/restarted.
const dailyTradeReports = [];
const dailyTradeReportIds = new Set();
function istDateKey(value = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(value);
  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}
function reportCategoryForPattern(pattern, supplied = "") {
  if (supplied) return String(supplied).slice(0, 80);
  const p = String(pattern || "").toUpperCase();
  if (p.startsWith("CANDLE_")) return "Candlestick";
  if (p.startsWith("CHART_")) return "Chart Pattern";
  if (p.startsWith("STRUCTURE_")) return "Market Structure";
  if (/P78/i.test(p)) return "P78";
  if (/ORDER.?FLOW/i.test(p)) return "Order Flow";
  if (/SUPPORT|RESISTANCE|S\/R/i.test(p)) return "Support/Resistance";
  return "Other Strategy";
}
function cleanReportNumber(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function normalizeReportStrategy(value) {
  const name = String(value || "Unknown strategy").trim();
  // Accept the common Strategy 5 labels, including labels with a descriptive suffix.
  if (/^strategy\s*#?\s*5(?:$|[\s_-])/i.test(name) || /^strategy_?5(?:$|[\s_-])/i.test(name)) return "Strategy 5";
  return name;
}
function addClosedTradeReport(body = {}) {
  const tradeId = String(body.tradeId || "").trim();
  if (!tradeId) throw new Error("tradeId is required for duplicate protection");

  const result = String(body.result || "UNKNOWN").toUpperCase();
  if (!["WIN", "LOSS", "BE", "UNKNOWN"].includes(result)) {
    throw new Error("result must be WIN, LOSS, BE, or UNKNOWN");
  }
  const pnl = cleanReportNumber(body.pnl);
  const exit = cleanReportNumber(body.exit);
  const closedAtRaw = body.closedAt ? new Date(body.closedAt) : new Date();
  const closedAt = Number.isFinite(closedAtRaw.getTime())
    ? closedAtRaw.toISOString() : new Date().toISOString();
  const pattern = String(body.pattern || body.setupId || body.strategy || "Unknown pattern").slice(0, 120);
  const record = {
    tradeId,
    strategy: normalizeReportStrategy(body.strategy).slice(0, 80),
    category: reportCategoryForPattern(pattern, body.category),
    pattern,
    direction: String(body.direction || "-").slice(0, 8),
    result,
    pnl,
    lots: cleanReportNumber(body.lots),
    entry: cleanReportNumber(body.entry),
    exit,
    stopLoss: cleanReportNumber(body.stopLoss),
    takeProfit: cleanReportNumber(body.takeProfit),
    openedAt: body.openedAt ? String(body.openedAt) : null,
    closedAt,
    dateIST: istDateKey(new Date(closedAt))
  };

  const existingIndex = dailyTradeReports.findIndex(x => x.tradeId === tradeId);
  if (existingIndex >= 0) {
    const old = dailyTradeReports[existingIndex];
    // Permit an actual, complete close record to correct a prior UNKNOWN/incomplete record.
    const incomingVerified = result !== "UNKNOWN" && pnl !== null && exit !== null;
    const oldIncomplete = old.result === "UNKNOWN" || old.pnl === null || old.exit === null;
    if (incomingVerified && oldIncomplete) {
      dailyTradeReports[existingIndex] = record;
      dailyTradeReportIds.add(tradeId);
      void sendGoogleSheetsTrade(record);
      console.log("Closed-trade report upgraded with verified close data:", tradeId, result, pnl, exit);
      return { duplicate: false, updated: true, record };
    }
    return { duplicate: true, tradeId, record: old };
  }

  dailyTradeReportIds.add(tradeId);
  dailyTradeReports.push(record);
  void sendGoogleSheetsTrade(record);
  if (dailyTradeReports.length > 10000) {
    const removed = dailyTradeReports.splice(0, dailyTradeReports.length - 8000);
    for (const old of removed) dailyTradeReportIds.delete(old.tradeId);
  }
  return { duplicate: false, record };
}
async function sendGoogleSheetsTrade(record) {
  if (!GOOGLE_SHEETS_WEBHOOK_URL) return;
  const entry = cleanReportNumber(record.entry);
  const sl = cleanReportNumber(record.stopLoss);
  const tp = cleanReportNumber(record.takeProfit);
  const risk = entry !== null && sl !== null ? Math.abs(entry - sl) : 0;
  const reward = entry !== null && tp !== null ? Math.abs(tp - entry) : 0;
  const payload = {
    tradeId: record.tradeId,
    timestamp: record.closedAt,
    strategy: record.strategy,
    category: record.category,
    pattern: record.pattern,
    symbol: "XAUUSD",
    side: record.direction,
    entry,
    sl,
    tp,
    result: record.result,
    profitLoss: record.pnl,
    riskReward: risk > 0 && reward > 0 ? Number((reward / risk).toFixed(4)) : "",
    lots: record.lots,
    exit: record.exit,
    openedAt: record.openedAt,
    closedAt: record.closedAt
  };
  try {
    const response = await fetch(GOOGLE_SHEETS_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const responseText = await response.text();
    let result = null;
    try { result = JSON.parse(responseText); } catch {}
    if (!response.ok || (result && result.success === false)) {
      console.error("Google Sheets trade save failed:", response.status, responseText.slice(0, 300));
      return;
    }
    console.log("Google Sheets trade saved:", record.tradeId);
  } catch (error) {
    console.error("Google Sheets trade save error:", String(error?.message || error));
  }
}

function summarizeTradeRecords(records) {
  const wins = records.filter(x => x.result === "WIN").length;
  const losses = records.filter(x => x.result === "LOSS").length;
  const breakeven = records.filter(x => x.result === "BE").length;
  const unknown = records.filter(x => x.result === "UNKNOWN").length;
  const knownPnl = records.filter(x => Number.isFinite(x.pnl));
  const grossProfit = knownPnl.reduce((s, x) => s + Math.max(0, x.pnl), 0);
  const grossLoss = knownPnl.reduce((s, x) => s + Math.min(0, x.pnl), 0);
  const net = grossProfit + grossLoss;
  const resolved = wins + losses;
  return { trades: records.length, wins, losses, breakeven, unknown,
    winRate: resolved ? wins / resolved * 100 : null,
    grossProfit, grossLoss, net, pnlKnown: knownPnl.length };
}
function fmtMoney(v) {
  if (!Number.isFinite(v)) return "N/A";
  return (v > 0 ? "+" : "") + v.toFixed(2);
}
function makeDailyReport(dateKey = istDateKey()) {
  // Include every strategy, including Strategy 5 and Master, as in the original servermaster.mjs.
  const rows = dailyTradeReports.filter(x => x.dateIST === dateKey);
  const all = summarizeTradeRecords(rows);
  const lines = [
    "📊 XAUUSD DAILY TRADING REPORT",
    `Date: ${dateKey} (IST)`,
    "━━━━━━━━━━━━━━━━━━━━",
    `TOTAL: ${all.trades} trades | W ${all.wins} | L ${all.losses} | BE ${all.breakeven} | Unknown ${all.unknown}`,
    `Win Rate: ${all.winRate === null ? "N/A" : all.winRate.toFixed(2) + "%"}`,
    `Gross Profit: ${fmtMoney(all.grossProfit)} | Gross Loss: ${fmtMoney(all.grossLoss)} | Net: ${fmtMoney(all.net)}`,
    `PnL recorded: ${all.pnlKnown}/${all.trades} trades`,
    "━━━━━━━━━━━━━━━━━━━━"
  ];
  if (!rows.length) {
    lines.push("No closed-trade results were reported today.", "Ensure each Liquid Chart executor sends closed trades to /report/trade.");
    return lines.join("\n");
  }
  const categories = new Map();
  for (const r of rows) {
    const key = r.category;
    if (!categories.has(key)) categories.set(key, []);
    categories.get(key).push(r);
  }
  lines.push("BY CATEGORY");
  for (const [category, group] of categories) {
    const s = summarizeTradeRecords(group);
    lines.push(`${category}: ${s.trades} trades | W${s.wins}/L${s.losses}/BE${s.breakeven}/?${s.unknown} | WR ${s.winRate === null ? "N/A" : s.winRate.toFixed(1) + "%"} | Net ${fmtMoney(s.net)}`);
  }
  lines.push("━━━━━━━━━━━━━━━━━━━━", "BY STRATEGY / PATTERN");
  const patterns = new Map();
  for (const r of rows) {
    const key = `${r.strategy} — ${r.pattern}`;
    if (!patterns.has(key)) patterns.set(key, []);
    patterns.get(key).push(r);
  }
  for (const [name, group] of patterns) {
    const s = summarizeTradeRecords(group);
    lines.push(`${name}: ${s.trades}T | W${s.wins} L${s.losses} BE${s.breakeven} ?${s.unknown} | WR ${s.winRate === null ? "N/A" : s.winRate.toFixed(1) + "%"} | GP ${fmtMoney(s.grossProfit)} | GL ${fmtMoney(s.grossLoss)} | Net ${fmtMoney(s.net)}`);
  }
  lines.push("━━━━━━━━━━━━━━━━━━━━", "PnL is based only on profit values received from the executor. Missing PnL is not guessed.");
  return lines.join("\n");
}
async function sendDailyTradeReport(dateKey = istDateKey()) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
    console.error("Daily Telegram report skipped: Telegram not configured");
    return;
  }
  const report = makeDailyReport(dateKey);
  const lines = report.split("\n");
  let chunk = "";
  for (const line of lines) {
    if ((chunk + "\n" + line).length > 3500) {
      await sendTelegramRaw(chunk);
      chunk = line;
    } else chunk = chunk ? chunk + "\n" + line : line;
  }
  if (chunk) await sendTelegramRaw(chunk);
}
function previousISTDateKey(value = new Date()) {
  const today = istDateKey(value);
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}
function scheduleDailyTradeReport() {
  const now = Date.now();
  // India has no daylight-saving changes: IST is UTC+05:30.
  const istNow = new Date(now + 330 * 60 * 1000);
  const currentHour = istNow.getUTCHours();
  // Send at 10 PM IST, then again at midnight for the same completed IST date.
  const targetHour = currentHour < 22 ? 22 : 0;
  let targetLocalUtc = Date.UTC(
    istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate(),
    targetHour, 0, 0, 0
  );
  if (targetHour === 0 || targetLocalUtc <= now + 330 * 60 * 1000) {
    if (targetHour === 0) targetLocalUtc += 24 * 60 * 60 * 1000;
  }
  const targetEpoch = targetLocalUtc - 330 * 60 * 1000;
  setTimeout(async () => {
    try {
      const reportDate = targetHour === 0 ? previousISTDateKey() : istDateKey();
      await sendDailyTradeReport(reportDate);
    } catch (e) { console.error("Daily report error:", e.message); }
    scheduleDailyTradeReport();
  }, Math.max(1000, targetEpoch - now));
}

function num(v,d=null){const n=Number(v);return Number.isFinite(n)?n:d;}
function round(v,d=5){return Number.isFinite(v)?Math.round(v*10**d)/10**d:null;}
function last(a){return a?.length?a[a.length-1]:null;}

function emaSeries(values,period){
  const out=Array(values.length).fill(null);
  if(values.length<period)return out;
  let s=0;for(let i=0;i<period;i++)s+=values[i];
  let e=s/period;out[period-1]=e;const k=2/(period+1);
  for(let i=period;i<values.length;i++){e=values[i]*k+e*(1-k);out[i]=e;}
  return out;
}
function rsiSeries(values,period=14){
  const out=Array(values.length).fill(null);
  if(values.length<=period)return out;
  let gain=0,loss=0;
  for(let i=1;i<=period;i++){const d=values[i]-values[i-1];if(d>=0)gain+=d;else loss-=d;}
  gain/=period;loss/=period;out[period]=loss===0?100:100-100/(1+gain/loss);
  for(let i=period+1;i<values.length;i++){const d=values[i]-values[i-1],g=Math.max(d,0),l=Math.max(-d,0);gain=(gain*(period-1)+g)/period;loss=(loss*(period-1)+l)/period;out[i]=loss===0?100:100-100/(1+gain/loss);}
  return out;
}
function atrSeries(candles,period=14){
  const out=Array(candles.length).fill(null);if(candles.length<period+1)return out;
  const tr=Array(candles.length);for(let i=0;i<candles.length;i++)tr[i]=i===0?candles[i].high-candles[i].low:Math.max(candles[i].high-candles[i].low,Math.abs(candles[i].high-candles[i-1].close),Math.abs(candles[i].low-candles[i-1].close));
  let a=0;for(let i=1;i<=period;i++)a+=tr[i];a/=period;out[period]=a;
  for(let i=period+1;i<candles.length;i++){a=(a*(period-1)+tr[i])/period;out[i]=a;}
  return out;
}
function normalize(values){return values.map(x=>({time:x.datetime,open:num(x.open),high:num(x.high),low:num(x.low),close:num(x.close),volume:num(x.volume)})).filter(x=>x.time&&[x.open,x.high,x.low,x.close].every(Number.isFinite)).sort((a,b)=>new Date(a.time)-new Date(b.time));}

function intervalDurationMs(interval){
  if(interval==="1day")return 24*60*60*1000;
  if(interval==="1h")return 60*60*1000;
  if(interval==="15min")return 15*60*1000;
  return 5*60*1000;
}

function isTwelveDataCreditError(error){
  const message=String(error?.message||error||"");
  return /credits were used|current limit|run out of api credits|daily limit|api credits/i.test(message);
}

function noteTwelveDataError(error){
  twelveDataLastError=String(error?.message||error||"Twelve Data unavailable");
  if(isTwelveDataCreditError(error)){
    // The provider reports that the daily allowance is exhausted. Do not waste
    // requests retrying it on every strategy scan; Biquote remains the primary feed.
    twelveDataCooldownUntil=Date.now()+24*60*60*1000;
  }else{
    twelveDataCooldownUntil=Math.max(twelveDataCooldownUntil,Date.now()+60*1000);
  }
}

async function getBiquoteLiveGoldPrice(){
  const url="https://biquote.io/api/XAUUSD?allowStale=false";
  const response=await fetch(url,{signal:AbortSignal.timeout(10000)});
  const payload=await response.json();
  const price=Number(payload?.mid);
  const quoteTime=new Date(payload?.timestamp||"").getTime();
  const reportedAge=(payload?.quoteAgeSeconds===null||payload?.quoteAgeSeconds===undefined)?NaN:Number(payload.quoteAgeSeconds);
  const ageSeconds=Number.isFinite(reportedAge)?reportedAge:(Date.now()-quoteTime)/1000;
  if(!response.ok||!Number.isFinite(price)||price<=0)throw new Error(payload?.message||"Biquote live XAUUSD mid quote unavailable");
  if(payload?.stale===true||!Number.isFinite(quoteTime)||!Number.isFinite(ageSeconds)||ageSeconds<0||ageSeconds>120){
    throw new Error(`Biquote live quote is stale or has invalid timestamp (age ${Number.isFinite(ageSeconds)?Math.round(ageSeconds):"unknown"}s)`);
  }
  if(String(payload?.marketState||"").toLowerCase()==="closed")throw new Error("Biquote reports XAUUSD market closed; live signals blocked");
  return {price,checkedAt:Date.now(),source:"Biquote live XAUUSD mid",quoteTime:new Date(quoteTime).toISOString(),quoteAgeSeconds:Number(ageSeconds.toFixed(1))};
}

async function getTwelveDataLiveGoldPrice(){
  if(!TWELVE_DATA_API_KEY)throw new Error("Biquote quote unavailable and TWELVE_DATA_API_KEY is not configured");
  if(Date.now()<twelveDataCooldownUntil)throw new Error(`Twelve Data temporarily skipped: ${twelveDataLastError||"provider cooldown"}`);
  const url=`https://api.twelvedata.com/price?symbol=${encodeURIComponent(SYMBOL)}&apikey=${encodeURIComponent(TWELVE_DATA_API_KEY)}`;
  const response=await fetch(url,{signal:AbortSignal.timeout(10000)});
  const payload=await response.json();
  const price=Number(payload?.price);
  if(!response.ok||payload?.status==="error"||!Number.isFinite(price)||price<=0){
    const error=new Error(payload?.message||"Twelve Data live XAU/USD quote unavailable");
    noteTwelveDataError(error);
    throw error;
  }
  return {price,checkedAt:Date.now(),source:"Twelve Data /price XAU/USD",quoteTime:new Date().toISOString(),quoteAgeSeconds:0};
}

async function getLiveGoldPrice(){
  if(liveGoldPriceCache&&Date.now()-liveGoldPriceCache.checkedAt<LIVE_PRICE_CACHE_MS)return liveGoldPriceCache;
  try{
    liveGoldPriceCache=await getBiquoteLiveGoldPrice();
    return liveGoldPriceCache;
  }catch(biquoteError){
    try{
      liveGoldPriceCache=await getTwelveDataLiveGoldPrice();
      return liveGoldPriceCache;
    }catch(twelveError){
      throw new Error(`Live XAUUSD quote unavailable. Biquote: ${biquoteError.message}; Twelve Data: ${twelveError.message}`);
    }
  }
}

async function validateCandleFeed(candles,interval,source){
  if(!Array.isArray(candles)||candles.length<100)throw new Error(`Insufficient candles from ${source}`);
  const newest=candles[candles.length-1];
  const candleStart=new Date(newest.time).getTime();
  if(!Number.isFinite(candleStart))throw new Error(`${source}: invalid latest candle timestamp`);
  const duration=intervalDurationMs(interval);
  const candleCloseTime=candleStart+duration;
  const now=Date.now();
  // Reject feeds that have stopped updating. The two-interval allowance handles normal provider delays.
  if(candleCloseTime>now+60000)throw new Error(`${source}: latest candle timestamp is in the future`);
  if(now-candleCloseTime>duration*2+120000)throw new Error(`${source}: stale ${interval} candles; latest candle ${newest.time}`);

  // Validate the closed 5M candle against an independently requested live tick quote.
  if(interval==="5min"){
    const live=await getLiveGoldPrice();
    const deviation=Math.abs(newest.close-live.price);
    const allowedDeviation=Math.max(10,live.price*0.0035);
    marketDataStatus={status:deviation<=allowedDeviation?"VALID":"REJECTED",source,livePriceSource:live.source,lastCandleTime:newest.time,candleClose:newest.close,livePrice:live.price,deviation:Number(deviation.toFixed(2)),allowedDeviation:Number(allowedDeviation.toFixed(2)),quoteAgeSeconds:live.quoteAgeSeconds??null,checkedAt:new Date().toISOString(),error:null};
    if(deviation>allowedDeviation)throw new Error(`${source}: price mismatch; 5M candle close ${newest.close}, live XAU/USD ${live.price}, difference ${deviation.toFixed(2)} exceeds ${allowedDeviation.toFixed(2)}. Signal blocked.`);
  }
  return candles;
}

async function getCandles(interval,outputsize=5000){
  const key=`${interval}-${outputsize}`;const cached=CACHE.get(key);if(cached&&Date.now()-cached.t<CACHE_MS)return cached.d;
  let twelveError=null;

  // Preserve Twelve Data as the preferred candle history when its API is available.
  // If its daily credits are exhausted, pause requests for 24 hours and use Biquote.
  if(TWELVE_DATA_API_KEY&&Date.now()>=twelveDataCooldownUntil){
    try{
      const u=`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(SYMBOL)}&interval=${encodeURIComponent(interval)}&outputsize=${Math.min(outputsize,5000)}&apikey=${encodeURIComponent(TWELVE_DATA_API_KEY)}&format=JSON`;
      const r=await fetch(u,{signal:AbortSignal.timeout(15000)});const j=await r.json();
      if(!r.ok||j.status==="error"||!j.values)throw new Error(j.message||"Twelve Data error");
      const durationMs=intervalDurationMs(interval);
      const now=Date.now();
      const d=normalize(j.values).filter(c=>new Date(c.time).getTime()+durationMs<=now);
      await validateCandleFeed(d,interval,"Twelve Data");
      CACHE.set(key,{t:Date.now(),d});return d;
    }catch(e){
      twelveError=e;
      noteTwelveDataError(e);
    }
  }else if(TWELVE_DATA_API_KEY){
    twelveError=new Error(`Twelve Data backup paused: ${twelveDataLastError||"provider cooldown"}`);
  }else{
    twelveError=new Error("TWELVE_DATA_API_KEY is not configured");
  }

  // Biquote fallback: preserve the requested candle depth by requesting 1,000-bar
  // time windows, filtering the still-open bar, and merging/deduplicating results.
  try{
    const biInterval=interval==="1day"?"1d":interval==="1h"?"1h":interval==="15min"?"15m":"5m";
    const durationMs=intervalDurationMs(interval);
    const requested=Math.min(Math.max(outputsize,100),5000);
    const pageSize=1000;
    const pageCount=Math.ceil(requested/pageSize);
    const endMs=Date.now();
    const allBars=[];
    for(let page=0;page<pageCount;page++){
      const count=Math.min(pageSize,requested-page*pageSize);
      const toMs=endMs-page*pageSize*durationMs;
      const fromMs=toMs-count*durationMs;
      const u=`https://biquote.io/api/XAUUSD/ohlc?interval=${biInterval}&limit=${count}&from=${encodeURIComponent(new Date(fromMs).toISOString())}&to=${encodeURIComponent(new Date(toMs).toISOString())}`;
      const r=await fetch(u,{signal:AbortSignal.timeout(15000)});const j=await r.json();
      if(!r.ok||!Array.isArray(j.bars))throw new Error(j.message||"Biquote error");
      allBars.push(...j.bars);
    }
    const seen=new Set();
    const d=allBars.filter(x=>!x.isOpen).map(x=>({time:x.openTime,open:num(x.open),high:num(x.high),low:num(x.low),close:num(x.close),volume:num(x.volume)||num(x.tickVolume)})).filter(x=>x.time&&[x.open,x.high,x.low,x.close].every(Number.isFinite)).filter(x=>{if(seen.has(x.time))return false;seen.add(x.time);return true;}).sort((a,b)=>new Date(a.time)-new Date(b.time)).slice(-requested);
    await validateCandleFeed(d,interval,"Biquote");
    CACHE.set(key,{t:Date.now(),d});return d;
  }catch(e){
    marketDataStatus={...marketDataStatus,status:"BLOCKED",checkedAt:new Date().toISOString(),error:`Twelve Data: ${twelveError.message}; Biquote: ${e.message}`};
    throw new Error(`Data validation failed. Twelve Data: ${twelveError.message}; Biquote: ${e.message}`);
  }
}

function addIndicators(candles){
  const close=candles.map(x=>x.close),e20=emaSeries(close,20),e50=emaSeries(close,50),r=rsiSeries(close,14),a=atrSeries(candles,14);
  return candles.map((x,i)=>({...x,EMA20:e20[i],EMA50:e50[i],RSI14:r[i],ATR14:a[i]}));
}

/* EXACT BACKTEST TRENDLINE SCAN */
function rawTrendlineSignals(candles){
  const df=addIndicators(candles),h=df.map(x=>x.high),l=df.map(x=>x.low),c=df.map(x=>x.close),atr=df.map(x=>x.ATR14),n=df.length;
  const ph_i=[],ph_v=[],pl_i=[],pl_v=[];
  for(let i=2;i<n-2;i++){
    if(h[i]>Math.max(h[i-2],h[i-1])&&h[i]>Math.max(h[i+1],h[i+2])){ph_i.push(i);ph_v.push(h[i]);}
    if(l[i]<Math.min(l[i-2],l[i-1])&&l[i]<Math.min(l[i+1],l[i+2])){pl_i.push(i);pl_v.push(l[i]);}
  }
  const signals=[];
  // BUY: exact backtest condition = descending swing-high line broken upward.
  for(let j=1;j<ph_i.length;j++){
    const i1=ph_i[j-1],i2=ph_i[j],v1=ph_v[j-1],v2=ph_v[j];
    if(v2>=v1)continue;
    const slope=(v2-v1)/(i2-i1);
    for(let k=Math.max(40,i2+1);k<n;k++){
      if(!Number.isFinite(atr[k])||atr[k]<=0)continue;
      const ln=v1+slope*(k-i1),lp=v1+slope*(k-1-i1),tol=atr[k]*0.08;
      if(c[k]>ln+tol*0.15&&c[k-1]<=lp+tol*0.15){signals.push({idx:k,Time:df[k].time,Direction:"BUY",Price:c[k],ATR14:atr[k]});break;}
    }
  }
  // SELL: exact backtest condition = ascending swing-low line broken downward.
  for(let j=1;j<pl_i.length;j++){
    const i1=pl_i[j-1],i2=pl_i[j],v1=pl_v[j-1],v2=pl_v[j];
    if(v2<=v1)continue;
    const slope=(v2-v1)/(i2-i1);
    for(let k=Math.max(40,i2+1);k<n;k++){
      if(!Number.isFinite(atr[k])||atr[k]<=0)continue;
      const ln=v1+slope*(k-i1),lp=v1+slope*(k-1-i1),tol=atr[k]*0.08;
      if(c[k]<ln-tol*0.15&&c[k-1]>=lp-tol*0.15){signals.push({idx:k,Time:df[k].time,Direction:"SELL",Price:c[k],ATR14:atr[k]});break;}
    }
  }
  signals.sort((a,b)=>a.idx-b.idx);
  const seen=new Set();return signals.filter(s=>{const key=`${s.Time}|${s.Direction}`;if(seen.has(key))return false;seen.add(key);return true;});
}

function nearestAtOrBefore(candles,time){
  let lo=0,hi=candles.length-1,best=-1,t=new Date(time).getTime();
  while(lo<=hi){const m=(lo+hi)>>1,mt=new Date(candles[m].time).getTime();if(mt<=t){best=m;lo=m+1;}else hi=m-1;}
  return best;
}
function mtfScore(c1,c15,time,direction){
  const i1=nearestAtOrBefore(c1,time),i15=nearestAtOrBefore(c15,time);if(i1<0||i15<0)return{score:0};
  const a1=c1[i1],a15=c15[i15];if(!Number.isFinite(a1.EMA20)||!Number.isFinite(a1.EMA50)||!Number.isFinite(a1.RSI14)||!Number.isFinite(a15.EMA20)||!Number.isFinite(a15.EMA50)||!Number.isFinite(a15.RSI14))return{score:0};
  let score=0;
  let h1Ema=false,h1Rsi=false,m15Ema=false,m15Rsi=false;
  if(direction==="BUY"){
    h1Ema=a1.EMA20>a1.EMA50;if(h1Ema)score+=2;
    h1Rsi=a1.RSI14>50;if(h1Rsi)score+=1;
    m15Ema=a15.EMA20>a15.EMA50;if(m15Ema)score+=2;
    m15Rsi=a15.RSI14>50;if(m15Rsi)score+=1;
  }
  else{
    h1Ema=a1.EMA20<a1.EMA50;if(h1Ema)score+=2;
    h1Rsi=a1.RSI14<50;if(h1Rsi)score+=1;
    m15Ema=a15.EMA20<a15.EMA50;if(m15Ema)score+=2;
    m15Rsi=a15.RSI14<50;if(m15Rsi)score+=1;
  }
  return{score,a1,a15,mtfBreakdown:{direction,h1Ema,h1Rsi,m15Ema,m15Rsi}};
}
function candleStrength(c,k,direction,atr){
  const o=c[k].open,h=c[k].high,l=c[k].low,cl=c[k].close,rng=h-l,body=Math.abs(cl-o);
  const bodyRatio=rng>0?body/rng:0;
  const bullClose=rng>0?(cl-l)/rng:0,bearClose=rng>0?(h-cl)/rng:0;
  const bullStrong=bodyRatio>=0.55&&bullClose>=0.65,bearStrong=bodyRatio>=0.55&&bearClose>=0.65;
  const displacement=atr[k]>0&&rng>=atr[k]*1.10&&bodyRatio>=0.60;
  const strong=direction==="BUY"?bullStrong:bearStrong;
  return{strength:displacement?"Strong":(strong?"Valid":"Weak"),bodyRatio,closeLocation:direction==="BUY"?bullClose:bearClose,displacement};
}
const consumedP78Signals = new Set();

function retestHeld(c,k,direction,breakout,atr){
  const end=Math.min(k+25,c.length);if(end<=k+1||!Number.isFinite(atr[k]))return{touched:false,held:false,index:null,price:null};
  const tolerance=atr[k]*0.08;
  for(let j=k+1;j<end;j++){
    const touched=direction==="BUY"?c[j].low<=breakout+tolerance:c[j].high>=breakout-tolerance;
    if(touched)return{touched:true,held:direction==="BUY"?c[j].close>breakout:c[j].close<breakout,index:j,price:c[j].close};
  }
  return{touched:false,held:false,index:null,price:null};
}

/* P78 = ONLY these 3 conditions. Future 25-candle continuation is NOT used. */
async function p78Scan(){
  const [raw1,raw15,raw5]=await Promise.all([getCandles(TF["1H"],5000),getCandles(TF["15M"],5000),getCandles(TF["5M"],5000)]);
  const c1=addIndicators(raw1),c15=addIndicators(raw15),c5=addIndicators(raw5),atr=c5.map(x=>x.ATR14);
  const raw=rawTrendlineSignals(c5);
  const candidates=[];
  for(const s of raw){
    const k=s.idx;if(k>=c5.length-1)continue;
    const cs=candleStrength(c5,k,s.Direction,atr);if(cs.strength==="Weak")continue;
    const mtf=mtfScore(c1,c15,s.Time,s.Direction);if(mtf.score<5)continue;
    const rt=retestHeld(c5,k,s.Direction,s.Price,atr);
    // A signal is actionable only when the retest-hold candle is the latest CLOSED 5M candle.
    // Historical retests are not allowed to become fresh trades after startup/restart.
    if(!rt.held || rt.index !== c5.length-1)continue;
    const risk=atr[k]*0.50,entry=s.Price;
    const sl=s.Direction==="BUY"?entry-risk:entry+risk;
    const tp=s.Direction==="BUY"?entry+risk*2.50:entry-risk*2.50;
    candidates.push({signal:s,k,entry,sl,tp,risk,score:mtf.score,mtfBreakdown:mtf.mtfBreakdown,strength:cs,retest:rt,retestTime:c5[rt.index].time,trendlineSource:"EXACT P78 BACKTEST ENGINE"});
  }
  candidates.sort((a,b)=>b.retest.index-a.retest.index);const x=candidates[0]||null;const current=last(c5)?.close??null;
  if(x){x.entry=current;x.sl=x.signal.Direction==="BUY"?current-x.risk:current+x.risk;x.tp=x.signal.Direction==="BUY"?current+x.risk*2.50:current-x.risk*2.50;}
  const signalKey=x?[x.signal.Direction,x.retestTime,round(x.entry),round(x.sl),round(x.tp)].join("|"):null;
  const signalConsumed=!!signalKey && consumedP78Signals.has(signalKey);
  const executable=!!x && !signalConsumed;
  return{success:true,strategy:"P78",strategyName:"XAUUSD P78 — Exact Backtested Strategy",instrument:OUTPUT_SYMBOL,executionTimeframe:"5M",contextTimeframes:["1H","15M"],generatedAt:new Date().toISOString(),currentPrice:current,status:signalConsumed?"CONSUMED":(executable?"CONFIRMED":"WAITING"),executable,signalKey,signalConsumed,signal:x?{direction:x.signal.Direction,status:signalConsumed?"CONSUMED":"P78 CONFIRMED",score:x.score,maxScore:6,signalIndex:x.retest.index,signalTime:x.retestTime,candleStrength:x.strength.strength}: {direction:null,status:"WAITING",score:0,maxScore:6,signalTime:null},mtfBreakdown:x?.mtfBreakdown||null,tradeLevels:x?{entry:round(x.entry),stopLoss:round(x.sl),takeProfit:round(x.tp),risk:round(x.risk),rr:"1:2.50"}:null,components:x?{candleStrength:x.strength,mtfScore:x.score,mtfBreakdown:x.mtfBreakdown,retestHeld:x.retest,trendline:x.signal,continuation:"NOT USED"}:null,backtest:{trades:354,wins:277,losses:77,winRate:78.25,netR:255.40},note:"P78 = CandleStrength != Weak + MTF_Score >= 5 + RetestHeld. Only the latest closed retest-confirmation candle is executable; historical signals are not re-fired. Future 25-candle Continuation condition is NOT USED."};
}

function telegramText(x){const s=x.signal||{},l=x.tradeLevels||{};return ["━━━━━━━━━━━━━━━━━━━━","🚨 XAUUSD P78 SIGNAL","━━━━━━━━━━━━━━━━━━━━",`Direction: ${s.direction||"WAIT"}`,`Status: ${s.status||"WAITING"}`,`MTF Score: ${s.score??0}/6`,`Current: ${x.currentPrice??"N/A"}`,"","TRADE LEVELS",`Entry: ${l.entry??"N/A"}`,`SL: ${l.stopLoss??"N/A"}`,`TP: ${l.takeProfit??"N/A"}`,"","Conditions","• CandleStrength != Weak","• MTF Score >= 5","• RetestHeld = TRUE","• Future 25-candle Continuation = NOT USED","","Backtest: 354 trades | 277W | 77L | 78.25% | +255.40R","━━━━━━━━━━━━━━━━━━━━"].join("\n");}
async function sendTelegram(strategy,message){if(!telegramEnabledByStrategy[strategy]||!TELEGRAM_BOT_TOKEN||!TELEGRAM_CHAT_ID)return{sent:false,reason:"Telegram disabled/not configured for "+strategy};try{const r=await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({chat_id:TELEGRAM_CHAT_ID,text:"Rahul prop firm\n\n"+String(message)})});const j=await r.json();if(!r.ok||!j.ok)throw new Error(j.description||"Telegram failed");return{sent:true};}catch(e){return{sent:false,error:e.message};}}
async function scanAndAlert(){try{const x=await p78Scan();lastScan=x;lastError=null;if(x.executable){const l=x.tradeLevels||{},key=[x.signal.direction,l.entry,l.stopLoss,l.takeProfit,x.signal.signalTime].join("|");if(key!==lastSignalKey){lastTelegram={...(await sendTelegram("p78",telegramText(x))),attemptedAt:new Date().toISOString(),signalKey:key};if(lastTelegram.sent)lastSignalKey=key;}}return x;}catch(e){lastError=e.message;return{success:false,strategy:"P78",status:"ERROR",error:e.message};}}
function auth(req,res,next){if(HF_SECRET&&String(req.headers["x-hf-secret"]||"")!==HF_SECRET)return res.status(401).json({success:false,error:"Unauthorized"});next();}



/* =========================================================
   STRATEGY #5 — SUPPORT / RESISTANCE REJECTION
   Independent of P78. Original rules preserved:
   swing L/R = 3, ATR SMA = 14, tolerance = 0.25 ATR,
   minimum SL distance = 1 ATR, target = 1.5R.
   ========================================================= */
function strategy5AtrSma(candles, period=14) {
  const tr = candles.map((c, i) => i === 0
    ? c.high - c.low
    : Math.max(c.high - c.low,
        Math.abs(c.high - candles[i-1].close),
        Math.abs(c.low - candles[i-1].close)));
  return candles.map((_, i) => {
    if (i < period - 1) return null;
    const slice = tr.slice(i - period + 1, i + 1);
    return slice.reduce((a, b) => a + b, 0) / period;
  });
}

function strategy5ScanCandles(candles) {
  const n = candles.length;
  const atr = strategy5AtrSma(candles, 14);
  let support = null, resistance = null;
  let supportTested = false, resistanceTested = false;
  let latestSignal = null;
  const left = 3, right = 3, toleranceAtr = 0.25;

  for (let k = 0; k < n; k++) {
    // A swing becomes confirmed only after 3 candles to its right.
    const pivot = k - right;
    if (pivot >= left && pivot + right < n) {
      const ph = candles[pivot].high;
      const pl = candles[pivot].low;
      let isHigh = true, isLow = true;
      for (let j = pivot-left; j < pivot; j++) {
        if (!(ph > candles[j].high)) isHigh = false;
        if (!(pl < candles[j].low)) isLow = false;
      }
      for (let j = pivot+1; j <= pivot+right; j++) {
        if (!(ph >= candles[j].high)) isHigh = false;
        if (!(pl <= candles[j].low)) isLow = false;
      }
      if (isHigh) { resistance = ph; resistanceTested = false; }
      if (isLow) { support = pl; supportTested = false; }
    }

    if (k < 14 || !Number.isFinite(atr[k]) || atr[k] <= 0) continue;
    const c = candles[k], tol = atr[k] * toleranceAtr;

    if (support !== null && !supportTested &&
        c.low <= support + tol && c.close > support && c.close > c.open) {
      let entry = c.close, sl = c.low;
      if (entry - sl < atr[k]) sl = entry - atr[k];
      const risk = entry - sl;
      latestSignal = {
        index:k, time:c.time, direction:"BUY", entry, stopLoss:sl,
        takeProfit:entry + risk * 1.5, support, resistance,
        rejection:"SUPPORT BULLISH REJECTION", atr:atr[k], risk
      };
      supportTested = true;
    } else if (resistance !== null && !resistanceTested &&
        c.high >= resistance - tol && c.close < resistance && c.close < c.open) {
      let entry = c.close, sl = c.high;
      if (sl - entry < atr[k]) sl = entry + atr[k];
      const risk = sl - entry;
      latestSignal = {
        index:k, time:c.time, direction:"SELL", entry, stopLoss:sl,
        takeProfit:entry - risk * 1.5, support, resistance,
        rejection:"RESISTANCE BEARISH REJECTION", atr:atr[k], risk
      };
      resistanceTested = true;
    }
  }

  const lastIndex = n - 1;
  const currentAtr = lastIndex >= 0 ? atr[lastIndex] : null;
  // Only a rejection on the newest available candle is actionable.
  const active = latestSignal && latestSignal.index === lastIndex ? latestSignal : null;
  return {
    success:true,
    strategy:"STRATEGY_5",
    strategyName:"XAUUSD Strategy #5 — Support / Resistance Rejection",
    instrument:OUTPUT_SYMBOL,
    executionTimeframe:"5M",
    generatedAt:new Date().toISOString(),
    currentPrice:last(candles)?.close ?? null,
    status:active ? "CONFIRMED" : "WAITING",
    executable:!!active,
    signal:active ? {
      direction:active.direction,
      status:active.rejection,
      signalTime:active.time
    } : { direction:null, status:"WAITING", signalTime:null },
    tradeLevels:active ? {
      entry:round(active.entry),
      stopLoss:round(active.stopLoss),
      takeProfit:round(active.takeProfit),
      risk:round(active.risk), rr:"1:1.5"
    } : null,
    components:{
      support:support === null ? null : round(support),
      resistance:resistance === null ? null : round(resistance),
      rejection:active ? active.rejection : "NONE",
      direction:active ? active.direction : "-",
      atr:round(currentAtr),
      swingLeft:left,
      swingRight:right,
      toleranceATR:toleranceAtr,
      tested:{support:supportTested,resistance:resistanceTested}
    },
    note:"Strategy #5 only: 3/3 swing levels, rejection candle, ATR(14) SMA, 0.25 ATR tolerance, minimum 1 ATR SL, TP 2R. No P78 conditions."
  };
}

async function strategy5Scan() {
  const candles = await getCandles(TF["5M"], 5000);
  if (!candles || candles.length < 30) throw new Error("Strategy #5: insufficient XAUUSD 5M candles");
  return strategy5ScanCandles(candles);
}



/* =========================================================
   SECTION 0 — INDEPENDENT LOT COMPOUNDING
   Actual closed-trade outcomes must be reported by the execution bridge.
   Win: multiply current lot by LOT_WIN_MULTIPLIER.
   Loss: multiply current lot by LOT_LOSS_MULTIPLIER.
   ========================================================= */
const LOT_STEP = Math.max(0.001, Number(process.env.LOT_STEP || 0.01));
const LOT_WIN_MULTIPLIER = Math.max(1, Number(process.env.LOT_WIN_MULTIPLIER || 1.20));
const LOT_LOSS_MULTIPLIER = Math.min(1, Math.max(0.01, Number(process.env.LOT_LOSS_MULTIPLIER || 0.80)));
const LOT_MIN = Math.max(LOT_STEP, Number(process.env.LOT_MIN || 0.01));
const LOT_MAX = Math.max(LOT_MIN, Number(process.env.LOT_MAX || 10));

const lotBook = {
  strategy5: { base: Math.max(LOT_MIN, Number(process.env.STRATEGY5_BASE_LOT || 0.01)), current: null, wins: 0, losses: 0, lastResult: null, updatedAt: null },
  p78:      { base: Math.max(LOT_MIN, Number(process.env.P78_BASE_LOT || 0.01)), current: null, wins: 0, losses: 0, lastResult: null, updatedAt: null },
  orderflow: { base: Math.max(LOT_MIN, Number(process.env.ORDERFLOW_BASE_LOT || 0.05)), current: null, wins: 0, losses: 0, lastResult: null, updatedAt: null }
};
for (const book of Object.values(lotBook)) book.current = book.base;

function roundLot(value) {
  const steps = Math.round(value / LOT_STEP);
  return Math.min(LOT_MAX, Math.max(LOT_MIN, Number((steps * LOT_STEP).toFixed(6))));
}
function getDynamicLot(strategy) {
  return roundLot(lotBook[strategy]?.current ?? LOT_MIN);
}
function applyTradeResult(strategy, result, pnl = null) {
  const book = lotBook[strategy];
  if (!book) throw new Error("Unknown strategy. Use strategy5, p78, or orderflow.");
  const normalized = String(result || "").trim().toUpperCase();
  if (!["WIN", "LOSS"].includes(normalized)) throw new Error("result must be WIN or LOSS.");
  if (normalized === "WIN") {
    book.wins += 1;
    book.current = roundLot(book.current * LOT_WIN_MULTIPLIER);
  } else {
    book.losses += 1;
    book.current = roundLot(book.current * LOT_LOSS_MULTIPLIER);
  }
  book.lastResult = { result: normalized, pnl: Number.isFinite(Number(pnl)) ? Number(pnl) : null };
  book.updatedAt = new Date().toISOString();
  return { strategy, ...book, nextLot: getDynamicLot(strategy) };
}
function lotBookOutput() {
  return Object.fromEntries(Object.entries(lotBook).map(([key, value]) => [key, {
    baseLot: value.base, currentLot: getDynamicLot(key), wins: value.wins, losses: value.losses,
    lastResult: value.lastResult, updatedAt: value.updatedAt
  }]));
}
function resultAuth(req) {
  const supplied = String(req.headers["x-hf-secret"] || req.headers["x-execution-secret"] || "");
  const expected = HF_SECRET || process.env.EXECUTION_SECRET || "";
  return !expected || supplied === expected;
}

/* =========================================================
   SECTION 3 — ORDER FLOW STRATEGY (isolated state)
   Original delta / wick / absorption signal rules preserved.
   ========================================================= */
const orderFlow = (() => {
const SYMBOL = "XAUUSDT";
const BINANCE_WS_URL = "wss://fstream.binance.com/ws/xauusdt@aggTrade";

// Execution hand-off configuration.
// The server never places a broker order by itself. It exposes a deterministic
// signal endpoint for Liquid Chart / an execution bridge to consume.
const DRY_RUN = String(process.env.DRY_RUN ?? String(!LIQUID_AUTO_TRADE)).toLowerCase() === "true";
const EXECUTION_SECRET = process.env.EXECUTION_SECRET || "";
const LOTS = Number(process.env.LOTS || 0.05); // fallback only; live output uses independent compounding.
const SL_BUFFER = Number(process.env.SL_BUFFER || 0.20);
const TP_RR = Number(process.env.TP_RR || 1.25);
const MIN_DELTA_PERCENT = Number(process.env.MIN_DELTA_PERCENT || 20);
const ABSORPTION_RATIO = Number(process.env.ABSORPTION_RATIO || 1.20);


let binanceWs = null;
let reconnectTimer = null;
let reconnectCount = 0;

const state = {
  service: "XAU Footprint Order Flow Engine",
  instrument: SYMBOL,
  dataSource: "Binance Futures public aggTrade stream",
  dataType: "Live exchange trade stream",
  websocketConnected: false,
  ticks: 0,
  lastTradeAt: null,
  lastPrice: null,
  lastQuantity: null,
  lastSide: null,
  totalBuyVolume: 0,
  totalSellVolume: 0,
  totalDelta: 0,
  currentCandle: {
    minute: null,
    open: null,
    high: null,
    low: null,
    close: null,
    buyVolume: 0,
    sellVolume: 0,
    delta: 0,
    trades: 0
  },
  priceLevels: new Map(),
  recentTrades: [],
  lastSignal: null,
  lastError: null
};

function resetCandle(minute, price) {
  state.currentCandle = {
    minute,
    open: price,
    high: price,
    low: price,
    close: price,
    buyVolume: 0,
    sellVolume: 0,
    delta: 0,
    trades: 0
  };
  state.priceLevels.clear();
}

function ensureCandle(timestamp, price) {
  const minute = Math.floor(timestamp / 60000);
  if (state.currentCandle.minute === null) {
    resetCandle(minute, price);
    return;
  }
  if (minute !== state.currentCandle.minute) resetCandle(minute, price);
}

function addPriceLevel(price, side, quantity) {
  const key = price.toFixed(2);
  if (!state.priceLevels.has(key)) {
    state.priceLevels.set(key, {
      price,
      buyVolume: 0,
      sellVolume: 0,
      delta: 0,
      trades: 0
    });
  }
  const level = state.priceLevels.get(key);
  if (side === "BUY") {
    level.buyVolume += quantity;
    level.delta += quantity;
  } else {
    level.sellVolume += quantity;
    level.delta -= quantity;
  }
  level.trades += 1;
}

function processTrade(data) {
  const price = Number(data.p);
  const quantity = Number(data.q);
  const timestamp = Number(data.T || Date.now());
  if (!Number.isFinite(price) || !Number.isFinite(quantity)) return;

  // m=true: buyer is maker, so seller was aggressive -> SELL.
  // m=false: buyer is taker, so buyer was aggressive -> BUY.
  const side = data.m === true ? "SELL" : "BUY";
  ensureCandle(timestamp, price);

  const candle = state.currentCandle;
  candle.high = Math.max(candle.high, price);
  candle.low = Math.min(candle.low, price);
  candle.close = price;
  candle.trades += 1;

  if (side === "BUY") {
    candle.buyVolume += quantity;
    state.totalBuyVolume += quantity;
    state.totalDelta += quantity;
  } else {
    candle.sellVolume += quantity;
    state.totalSellVolume += quantity;
    state.totalDelta -= quantity;
  }

  candle.delta = candle.buyVolume - candle.sellVolume;
  addPriceLevel(price, side, quantity);

  state.ticks += 1;
  state.lastTradeAt = new Date(timestamp).toISOString();
  state.lastPrice = price;
  state.lastQuantity = quantity;
  state.lastSide = side;
  state.lastError = null;

  state.recentTrades.push({
    time: state.lastTradeAt,
    price,
    quantity,
    side
  });
  if (state.recentTrades.length > 100) state.recentTrades.shift();
}

function calculateSignal() {
  const c = state.currentCandle;
  if (c.open === null || c.close === null || c.trades < 1) {
    return { signal: "WAIT", setup: "NO_DATA", reason: "Waiting for live trade data" };
  }

  const totalVolume = c.buyVolume + c.sellVolume;
  if (totalVolume <= 0) return { signal: "WAIT", setup: "NO_VOLUME", reason: "No live volume available" };

  const deltaPercent = (c.delta / totalVolume) * 100;
  const range = Math.max(c.high - c.low, 0.00001);
  const body = Math.abs(c.close - c.open);
  const upperWick = c.high - Math.max(c.open, c.close);
  const lowerWick = Math.min(c.open, c.close) - c.low;
  const red = c.close < c.open;
  const green = c.close > c.open;

  // Wick requirement: the rejection wick must be material relative to candle range.
  const upperWickPct = (upperWick / range) * 100;
  const lowerWickPct = (lowerWick / range) * 100;
  const upperWickOk = upperWick > body * 0.50 && upperWickPct >= 15;
  const lowerWickOk = lowerWick > body * 0.50 && lowerWickPct >= 15;

  const levels = getFootprintLevels();
  const levelCount = levels.length;
  const topCount = Math.max(1, Math.ceil(levelCount * 0.25));
  const bottomCount = Math.max(1, Math.ceil(levelCount * 0.25));
  const topLevels = levels.slice(0, topCount);
  const bottomLevels = levels.slice(Math.max(0, levelCount - bottomCount));

  const topBuy = topLevels.reduce((n, x) => n + x.buyVolume, 0);
  const topSell = topLevels.reduce((n, x) => n + x.sellVolume, 0);
  const bottomBuy = bottomLevels.reduce((n, x) => n + x.buyVolume, 0);
  const bottomSell = bottomLevels.reduce((n, x) => n + x.sellVolume, 0);

  // Price-level absorption proxy: aggressive flow is concentrated at the rejected extreme.
  const bearishAbsorption = topBuy > 0 && topBuy >= topSell * ABSORPTION_RATIO;
  const bullishAbsorption = bottomSell > 0 && bottomSell >= bottomBuy * ABSORPTION_RATIO;

  const bearishDelta = deltaPercent >= MIN_DELTA_PERCENT;
  const bullishDelta = deltaPercent <= -MIN_DELTA_PERCENT;

  if (red && upperWickOk && bearishDelta && bearishAbsorption) {
    const entry = c.close;
    const stopLoss = c.high + SL_BUFFER;
    const risk = Math.max(stopLoss - entry, 0.01);
    const takeProfit = entry - risk * TP_RR;
    return {
      signal: "SELL",
      setup: "FOOTPRINT_BUYER_ABSORPTION",
      confidence: "CONFIRMED_RULESET",
      candle: "RED",
      deltaPercent: Number(deltaPercent.toFixed(2)),
      upperWickPct: Number(upperWickPct.toFixed(2)),
      absorption: { topBuy: Number(topBuy.toFixed(6)), topSell: Number(topSell.toFixed(6)), ratio: Number((topBuy / Math.max(topSell, 0.000001)).toFixed(2)) },
      levels: { entry, stopLoss: Number(stopLoss.toFixed(2)), takeProfit: Number(takeProfit.toFixed(2)), risk: Number(risk.toFixed(2)), rr: TP_RR },
      reason: "Red candle + material upper wick + positive delta + buy-flow concentration at the upper footprint levels."
    };
  }

  if (green && lowerWickOk && bullishDelta && bullishAbsorption) {
    const entry = c.close;
    const stopLoss = Math.max(c.low - SL_BUFFER, 0.01);
    const risk = Math.max(entry - stopLoss, 0.01);
    const takeProfit = entry + risk * TP_RR;
    return {
      signal: "BUY",
      setup: "FOOTPRINT_SELLER_ABSORPTION",
      confidence: "CONFIRMED_RULESET",
      candle: "GREEN",
      deltaPercent: Number(deltaPercent.toFixed(2)),
      lowerWickPct: Number(lowerWickPct.toFixed(2)),
      absorption: { bottomBuy: Number(bottomBuy.toFixed(6)), bottomSell: Number(bottomSell.toFixed(6)), ratio: Number((bottomSell / Math.max(bottomBuy, 0.000001)).toFixed(2)) },
      levels: { entry, stopLoss: Number(stopLoss.toFixed(2)), takeProfit: Number(takeProfit.toFixed(2)), risk: Number(risk.toFixed(2)), rr: TP_RR },
      reason: "Green candle + material lower wick + negative delta + sell-flow concentration at the lower footprint levels."
    };
  }

  return {
    signal: "WAIT",
    setup: "NONE",
    confidence: "NO_SETUP",
    deltaPercent: Number(deltaPercent.toFixed(2)),
    upperWickPct: Number(upperWickPct.toFixed(2)),
    lowerWickPct: Number(lowerWickPct.toFixed(2)),
    absorption: { bearish: bearishAbsorption, bullish: bullishAbsorption },
    reason: "All required footprint conditions are not aligned."
  };
}

function authorized(req) {
  if (!EXECUTION_SECRET) return true;
  return String(req.headers["x-execution-secret"] || "") === EXECUTION_SECRET;
}

function buildExecutionSignal() {
  const diagnostic = calculateSignal();
  const executable = diagnostic.signal === "BUY" || diagnostic.signal === "SELL";
  const id = `${diagnostic.signal}_${state.currentCandle.minute ?? "NA"}`;
  return {
    success: true,
    instrument: "XAUUSD",
    sourceInstrument: SYMBOL,
    generatedAt: new Date().toISOString(),
    signalId: id,
    signal: diagnostic.signal,
    setup: diagnostic.setup,
    executable,
    dryRun: DRY_RUN,
    autoTrade: LIQUID_AUTO_TRADE,
    lots: getDynamicLot("orderflow"),
    priceSource: "Binance Futures XAUUSDT aggTrade",
    currentPrice: state.lastPrice,
    levels: diagnostic.levels || null,
    diagnostic
  };
}
function connectBinance() {
  if (binanceWs) {
    try { binanceWs.removeAllListeners(); binanceWs.close(); } catch {}
  }
  state.websocketConnected = false;
  console.log("Connecting to Binance:", BINANCE_WS_URL);
  binanceWs = new WebSocket(BINANCE_WS_URL);

  binanceWs.on("open", () => {
    state.websocketConnected = true;
    state.lastError = null;
    reconnectCount = 0;
    console.log("BINANCE WEBSOCKET CONNECTED");
  });

  binanceWs.on("message", (raw) => {
    try {
      const message = JSON.parse(raw.toString());
      if (message && message.e === "aggTrade" && message.s === SYMBOL) processTrade(message);
    } catch (error) {
      state.lastError = `Message parse error: ${error.message}`;
      console.error(state.lastError);
    }
  });

  binanceWs.on("error", (error) => {
    state.lastError = `WebSocket error: ${error.message}`;
    console.error(state.lastError);
  });

  binanceWs.on("close", (code, reason) => {
    state.websocketConnected = false;
    console.log("BINANCE WEBSOCKET CLOSED:", code, reason ? reason.toString() : "");
    scheduleReconnect();
  });
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectCount += 1;
  const delay = Math.min(30000, 2000 * reconnectCount);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBinance();
  }, delay);
}

function getCandleOutput() {
  const c = state.currentCandle;
  return {
    open: c.open,
    high: c.high,
    low: c.low,
    close: c.close,
    buyVolume: Number(c.buyVolume.toFixed(8)),
    sellVolume: Number(c.sellVolume.toFixed(8)),
    delta: Number(c.delta.toFixed(8)),
    trades: c.trades
  };
}

function getFootprintLevels() {
  return Array.from(state.priceLevels.values())
    .sort((a, b) => b.price - a.price)
    .map(level => ({
      price: level.price,
      buyVolume: Number(level.buyVolume.toFixed(8)),
      sellVolume: Number(level.sellVolume.toFixed(8)),
      delta: Number(level.delta.toFixed(8)),
      trades: level.trades
    }));
}


return { SYMBOL, BINANCE_WS_URL, DRY_RUN, state, calculateSignal, buildExecutionSignal, connectBinance, getCandleOutput, getFootprintLevels, authorized };
})();


/* =========================================================
   SECTION 4 — STRATEGY #5 HTTP + independent Telegram alerting
   ========================================================= */
let lastS5SignalKey = null;
let lastS5Alert = null;
async function scanStrategy5AndAlert() {
  try {
    const x = await strategy5Scan();
    if (x.executable) {
      const l = x.tradeLevels || {}, s = x.signal || {};
      const key = [s.direction, s.signalTime, l.entry, l.stopLoss, l.takeProfit].join("|");
      if (key !== lastS5SignalKey) {
        const message = [
          "━━━━━━━━━━━━━━━━━━━━", "🚨 XAUUSD STRATEGY #5", "━━━━━━━━━━━━━━━━━━━━",
          `Direction: ${s.direction || "WAIT"}`, `Status: ${s.status || "WAITING"}`,
          `Current: ${x.currentPrice ?? "N/A"}`, "", "TRADE LEVELS",
          `Entry: ${l.entry ?? "N/A"}`, `SL: ${l.stopLoss ?? "N/A"}`, `TP: ${l.takeProfit ?? "N/A"}`,
          "", "Rules: Support/Resistance Rejection | RR 1:1.5", "━━━━━━━━━━━━━━━━━━━━"
        ].join("\n");
        lastS5Alert = { ...(await sendTelegram("strategy5", message)), attemptedAt: new Date().toISOString(), signalKey: key };
        if (lastS5Alert.sent) lastS5SignalKey = key;
      }
    }
    return x;
  } catch (e) {
    lastError = e.message;
    return { success:false, strategy:"STRATEGY_5", status:"ERROR", error:e.message };
  }
}

/* =========================================================
   SECTION 5 — P78 HTTP + its own Telegram ON/OFF
   ========================================================= */
app.get("/strategy5/decision", auth, async (req,res) => {
  try {
    const x = await strategy5Scan();
    res.status(200).json({
      ...x, lots:getDynamicLot("strategy5"), telegramEnabled:telegramEnabledByStrategy.strategy5,
      liquidAutoTrade:LIQUID_AUTO_TRADE, executionAllowed:LIQUID_AUTO_TRADE && !!x.executable
    });
  } catch(e) {
    lastError=e.message;
    res.status(500).json({success:false,strategy:"STRATEGY_5",status:"ERROR",error:e.message});
  }
});
app.get("/strategy5/status", (req,res) => res.json({
  success:true, strategy:"STRATEGY_5", status:"RUNNING", telegramEnabled:telegramEnabledByStrategy.strategy5,
  lastAlert:lastS5Alert, lastSignalKey:lastS5SignalKey, lot:lotBookOutput().strategy5, lastError
}));

app.get("/p78/decision", auth, async (req,res) => {
  const x=await scanAndAlert();
  res.status(x.success===false?500:200).json({
    ...x, lots:getDynamicLot("p78"), telegramEnabled:telegramEnabledByStrategy.p78,
    liquidAutoTrade:LIQUID_AUTO_TRADE, executionAllowed:LIQUID_AUTO_TRADE && !!x.executable
  });
});

// Legacy P78 reservation route is now provided by the current engine below.

app.get("/p78/status", (req,res) => res.json({
  success:true, strategy:"P78", status:"RUNNING", liquidAutoTrade:LIQUID_AUTO_TRADE,
  telegramEnabled:telegramEnabledByStrategy.p78, telegramConfigured:!!(TELEGRAM_BOT_TOKEN&&TELEGRAM_CHAT_ID),
  lastScanAt:lastScan?.generatedAt||null,lastSignalKey,lastTelegram,lastError,
  lot:lotBookOutput().p78, backtest:{trades:354,wins:277,losses:77,winRate:78.25,netR:255.40}
}));

/* =========================================================
   SECTION 6 — ORDER FLOW HTTP + independent Telegram alerting
   ========================================================= */
let lastOFSignalKey = null;
let lastOFAlert = null;
function orderFlowTelegramText(result) {
  const d=result.diagnostic||result, l=d.levels||{};
  return [
    "━━━━━━━━━━━━━━━━━━━━","🚨 XAUUSD ORDER FLOW SIGNAL","━━━━━━━━━━━━━━━━━━━━",
    `Direction: ${d.signal || "WAIT"}`,`Setup: ${d.setup || "NONE"}`,
    `Current: ${result.currentPrice ?? orderFlow.state.lastPrice ?? "N/A"}`,
    "", "TRADE LEVELS", `Entry: ${l.entry ?? "N/A"}`, `SL: ${l.stopLoss ?? "N/A"}`, `TP: ${l.takeProfit ?? "N/A"}`,
    "", `Delta: ${d.deltaPercent ?? "N/A"}%`, "━━━━━━━━━━━━━━━━━━━━"
  ].join("\n");
}
async function scanOrderFlowAndAlert() {
  const result = orderFlow.buildExecutionSignal();
  orderFlow.state.lastSignal = result.diagnostic;
  if (result.executable) {
    const key = [result.signalId,result.signal,result.levels?.entry,result.levels?.stopLoss,result.levels?.takeProfit].join("|");
    if (key !== lastOFSignalKey) {
      lastOFAlert = { ...(await sendTelegram("orderflow", orderFlowTelegramText(result))), attemptedAt:new Date().toISOString(), signalKey:key };
      if (lastOFAlert.sent) lastOFSignalKey=key;
    }
  }
  return result;
}
// Legacy Order Flow execution route is now provided by the current engine below.
app.get("/orderflow/signal", (req,res) => {
  const signal=orderFlow.calculateSignal();
  orderFlow.state.lastSignal=signal;
  res.json({
    success:true, strategy:"ORDER_FLOW", instrument:"XAUUSD", generatedAt:new Date().toISOString(),
    dataReady:orderFlow.state.ticks>0, websocketConnected:orderFlow.state.websocketConnected,
    ticks:orderFlow.state.ticks, signal:signal.signal, setup:signal.setup||"NONE",
    candle:orderFlow.getCandleOutput(), diagnostic:signal, lots:getDynamicLot("orderflow"),
    telegramEnabled:telegramEnabledByStrategy.orderflow
  });
});
app.get("/orderflow/status", (req,res) => res.json({
  success:true, service:orderFlow.state.service, instrument:orderFlow.SYMBOL,
  websocket:{connected:orderFlow.state.websocketConnected,endpoint:orderFlow.BINANCE_WS_URL},
  ticks:orderFlow.state.ticks,lastTradeAt:orderFlow.state.lastTradeAt,lastPrice:orderFlow.state.lastPrice,
  lastError:orderFlow.state.lastError,telegramEnabled:telegramEnabledByStrategy.orderflow,
  lastAlert:lastOFAlert,lot:lotBookOutput().orderflow
}));
app.get("/orderflow/footprint", (req,res) => {
  const candle=orderFlow.getCandleOutput();
  const totalVolume=candle.buyVolume+candle.sellVolume;
  res.json({
    success:true,service:orderFlow.state.service,symbol:orderFlow.SYMBOL,generatedAt:new Date().toISOString(),
    dataSource:orderFlow.state.dataSource,dataType:orderFlow.state.dataType,
    websocket:{connected:orderFlow.state.websocketConnected},ticks:orderFlow.state.ticks,
    lastTradeAt:orderFlow.state.lastTradeAt,lastPrice:orderFlow.state.lastPrice,
    totalBuyVolume:Number(orderFlow.state.totalBuyVolume.toFixed(8)),
    totalSellVolume:Number(orderFlow.state.totalSellVolume.toFixed(8)),
    totalDelta:Number(orderFlow.state.totalDelta.toFixed(8)),candle,
    footprint:orderFlow.getFootprintLevels(),
    summary:{buyVolume:candle.buyVolume,sellVolume:candle.sellVolume,delta:candle.delta,
      deltaPercent:totalVolume>0?Number((candle.delta/totalVolume*100).toFixed(2)):0,totalTrades:candle.trades},
    recentTrades:orderFlow.state.recentTrades.slice(-20),lastError:orderFlow.state.lastError
  });
});

/* =========================================================
   SECTION 7 — independent Telegram switches and compounding results
   ========================================================= */
app.post("/telegram/:strategy", auth, (req,res) => {
  const key=String(req.params.strategy||"").toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(telegramEnabledByStrategy,key)) {
    return res.status(400).json({success:false,error:"Use strategy5, p78, orderflow, or master."});
  }
  telegramEnabledByStrategy[key]=!!req.body?.enabled;
  res.json({success:true,strategy:key,telegramEnabled:telegramEnabledByStrategy[key]});
});
app.get("/telegram/status", (req,res) => res.json({
  success:true,configured:!!(TELEGRAM_BOT_TOKEN&&TELEGRAM_CHAT_ID),strategies:{...telegramEnabledByStrategy}
}));

// Execution bridge must report each closed trade once to compound the matching strategy only.
// POST /risk/strategy5/result, /risk/p78/result, /risk/orderflow/result
// JSON body: {"result":"WIN","pnl":12.5} or {"result":"LOSS","pnl":-5}
app.post("/risk/:strategy/result", (req,res) => {
  if (!resultAuth(req)) return res.status(401).json({success:false,error:"Unauthorized"});
  const strategy=String(req.params.strategy||"").toLowerCase();
  try {
    const result=applyTradeResult(strategy,req.body?.result,req.body?.pnl);
    const labels = { strategy5: "Strategy 5", p78: "P78", orderflow: "Order Flow" };
    const closedAt = req.body?.closedAt || new Date().toISOString();
    addClosedTradeReport({
      tradeId: String(req.body?.tradeId || req.body?.orderId || `${strategy}:${closedAt}:${req.body?.result}:${req.body?.pnl ?? "na"}`),
      strategy: req.body?.strategyName || labels[strategy] || strategy,
      category: req.body?.category || reportCategoryForPattern(req.body?.pattern || req.body?.setupId || labels[strategy] || strategy),
      pattern: req.body?.pattern || req.body?.setupId || labels[strategy] || strategy,
      direction: req.body?.direction, result: req.body?.result, pnl: req.body?.pnl,
      lots: req.body?.lots, entry: req.body?.entry, exit: req.body?.exit,
      stopLoss: req.body?.stopLoss, takeProfit: req.body?.takeProfit,
      openedAt: req.body?.openedAt, closedAt
    });
    res.json({success:true,...result,lotBook:lotBookOutput()});
  } catch(e) {
    res.status(400).json({success:false,error:e.message});
  }
});
// Receives one closed trade from a Liquid Chart executor; report-only endpoint.
app.post("/report/trade", auth, (req, res) => {
  try {
    const result = addClosedTradeReport(req.body || {});
    res.json({ success: true, ...result, todayIST: istDateKey(), todayTrades: dailyTradeReports.filter(x => x.dateIST === istDateKey()).length });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message });
  }
});
app.get("/report/status", auth, (req, res) => {
  const date = istDateKey();
  const records = dailyTradeReports.filter(x => x.dateIST === date);
  res.json({ success: true, dateIST: date, ...summarizeTradeRecords(records), records });
});

app.get("/risk/status", (req,res) => res.json({
  success:true,lotStep:LOT_STEP,winMultiplier:LOT_WIN_MULTIPLIER,lossMultiplier:LOT_LOSS_MULTIPLIER,
  minLot:LOT_MIN,maxLot:LOT_MAX,strategies:lotBookOutput()
}));

/* =========================================================
   SECTION 8 — Telegram command controls
   Commands: /rahulreport
             /start_s5 /stop_s5 /status_s5
             /start_p78 /stop_p78 /status_p78
             /start_orderflow /stop_orderflow /status_orderflow /status_all
   ========================================================= */
let telegramUpdateOffset=0;
let telegramPollingBusy=false;
async function pollTelegramCommands() {
  if (telegramPollingBusy || !TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return;
  telegramPollingBusy=true;
  try {
    const url=`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?offset=${telegramUpdateOffset}&timeout=0`;
    const response=await fetch(url);
    const payload=await response.json();
    if (!response.ok || !payload.ok || !Array.isArray(payload.result)) return;
    for (const update of payload.result) {
      telegramUpdateOffset=Math.max(telegramUpdateOffset,Number(update.update_id)+1);
      const message=update.message;
      if (!message?.text || String(message.chat?.id)!==String(TELEGRAM_CHAT_ID)) continue;
      const command=message.text.trim().split(/\s+/)[0].toLowerCase().split("@")[0];
      if (command==="/rahulreport") {
        await sendTelegramRaw("📊 तुमचा ताजा XAUUSD Master + सर्व Strategy चा रिपोर्ट तयार करत आहे...");
        await newStrategyEngine.dailyReport(istDateKey());
        continue;
      }
      const controls={
        "/start_s5":["strategy5",true],"/stop_s5":["strategy5",false],
        "/start_p78":["p78",true],"/stop_p78":["p78",false],
        "/start_orderflow":["orderflow",true],"/stop_orderflow":["orderflow",false]
      };
      if (controls[command]) {
        const [strategy,enabled]=controls[command];
        telegramEnabledByStrategy[strategy]=enabled;
        await sendTelegramRaw(`✅ ${strategy} Telegram signals ${enabled?"ON":"OFF"}`);
      } else if (command==="/status_s5") {
        await sendTelegramRaw(`Strategy #5 Telegram: ${telegramEnabledByStrategy.strategy5?"ON":"OFF"} | Lot: ${getDynamicLot("strategy5")}`);
      } else if (command==="/status_p78") {
        await sendTelegramRaw(`P78 Telegram: ${telegramEnabledByStrategy.p78?"ON":"OFF"} | Lot: ${getDynamicLot("p78")}`);
      } else if (command==="/status_orderflow") {
        await sendTelegramRaw(`Order Flow Telegram: ${telegramEnabledByStrategy.orderflow?"ON":"OFF"} | Lot: ${getDynamicLot("orderflow")}`);
      } else if (command==="/status_all") {
        await sendTelegramRaw([
          `Strategy #5: ${telegramEnabledByStrategy.strategy5?"ON":"OFF"} | Lot ${getDynamicLot("strategy5")}`,
          `P78: ${telegramEnabledByStrategy.p78?"ON":"OFF"} | Lot ${getDynamicLot("p78")}`,
          `Order Flow: ${telegramEnabledByStrategy.orderflow?"ON":"OFF"} | Lot ${getDynamicLot("orderflow")}`
        ].join("\n"));
      }
    }
  } catch(e) {
    console.error("Telegram command poll error:",e.message);
  } finally {
    telegramPollingBusy=false;
  }
}
async function sendTelegramRaw(message) {
  if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) return {sent:false,reason:"Telegram not configured"};
  try {
    const r=await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,{
      method:"POST",headers:{"Content-Type":"application/json"},
      body:JSON.stringify({chat_id:TELEGRAM_CHAT_ID,text:String(message)})
    });
    const j=await r.json();
    return {sent:!!(r.ok&&j.ok),error:j.description||null};
  } catch(e) { return {sent:false,error:e.message}; }
}


/* =========================================================
   SECTION 8B — MASTER PATTERN SIGNAL ENGINE
   Telegram alerts are restricted to the exact patterns selected by the user.
   All detectors/rules remain unchanged; only these IDs can be emitted/alerted.
   ========================================================= */
const MASTER_ALLOWED_SIGNAL_IDS = new Set([
  // Candlestick patterns selected by the user
  'CANDLE_MORNING_STAR',
  'CANDLE_SHOOTING_STAR',
  'CANDLE_HANGING_MAN',
  'CANDLE_THREE_BLACK_CROWS',
  'CANDLE_SPINNING_TOP_BEAR_BREAK',
  'CANDLE_BEARISH_ENGULFING',
  'CANDLE_OUTSIDE_BAR_BEAR',
  'CANDLE_EVENING_STAR',
  'CANDLE_HAMMER',
  'CANDLE_PIERCING_LINE',
  'CANDLE_INSIDE_BAR_BEAR_BREAK',
  // Chart patterns selected by the user
  'CHART_ASCENDING_TRIANGLE_BULL',
  'CHART_RECTANGLE_BEAR_BREAK',
  'CHART_RECTANGLE_BULL_BREAK',
  // Market-structure patterns selected by the user
  'STRUCTURE_BEARISH_MITIGATION_BLOCK',
  'STRUCTURE_BOS_BEAR',
  'STRUCTURE_BEARISH_ORDER_BLOCK_BREAK'
]);

const MASTER_IDS = new Set();
const MASTER_TELEGRAM_SENT_IDS = new Set();
let masterLastScan = null;
let masterLastError = null;

function mBody(c){ return Math.abs(c.close-c.open); }
function mRange(c){ return Math.max(c.high-c.low,1e-9); }
function mUpper(c){ return c.high-Math.max(c.open,c.close); }
function mLower(c){ return Math.min(c.open,c.close)-c.low; }
function mBull(c){ return c.close>c.open; }
function mBear(c){ return c.close<c.open; }
function mMid(c){ return (c.open+c.close)/2; }
function mNear(a,b,t){ return Math.abs(a-b)<=t; }
function mMax(a){ return Math.max(...a); }
function mMin(a){ return Math.min(...a); }
function mEmaLast(c,period){ const x=emaSeries(c.map(z=>z.close),period); return last(x); }
function mRsiLast(c){ return last(rsiSeries(c.map(z=>z.close),14)); }
function mAtrLast(c){ return last(atrSeries(c,14)); }

function mPivots(c,left=3,right=3){
  const highs=[],lows=[];
  // A pivot is only usable after its right-side confirmation candles exist.
  for(let i=left;i<c.length-right;i++){
    let hi=true,lo=true;
    for(let j=i-left;j<=i+right;j++) if(j!==i){
      if(c[j].high>=c[i].high)hi=false;
      if(c[j].low<=c[i].low)lo=false;
    }
    if(hi)highs.push({i,p:c[i].high});
    if(lo)lows.push({i,p:c[i].low});
  }
  return {highs,lows};
}
function mRRFor(id){
 const s=String(id||'').toUpperCase();
 if(s.includes('ORB'))return 1.5;
 // Reversal chart formations use 1:2.5; continuation formations use 1:2.
 if(/^CHART_/.test(s)&&/(DOUBLE_TOP|DOUBLE_BOTTOM|TRIPLE_TOP|TRIPLE_BOTTOM|HEAD_SHOULDERS|INVERSE_HEAD_SHOULDERS|ROUNDING_TOP|ROUNDING_BOTTOM)/.test(s))return 2.5;
 // Liquidity, OB, mitigation and FVG setups use the zone-based 1:1.5 plan.
 if(/LIQUIDITY|SWEEP|INDUCEMENT|ORDER_BLOCK|MITIGATION_BLOCK|BREAKER_BLOCK|FVG|FAIR_VALUE_GAP|IMBALANCE|DEMAND_RECLAIM|SUPPLY_REJECT/.test(s))return 1.5;
 // Candlestick continuation families get 1:2; remaining candle patterns are reversals at 1:1.5.
 if(/^CANDLE_/.test(s)){
   if(/THREE_WHITE_SOLDIERS|THREE_BLACK_CROWS|RISING_THREE_METHODS|FALLING_THREE_METHODS|MAT_HOLD|TASUKI_GAP|THREE_LINE_STRIKE|MARUBOZU|INSIDE_BAR_.*BREAK|OUTSIDE_BAR_.*BREAK|SPINNING_TOP_.*BREAK/.test(s))return 2.0;
   return 1.5;
 }
 if(/^CHART_/.test(s))return 2.0;
 // Market structure and trend-following setups use 1:2.
 return 2.0;
}
function mRiskRuleFor(id){
 const s=String(id||'').toUpperCase();
 if(s.includes('ORB'))return 'SL beyond opposite opening-range boundary; TP by 1:1.5 RR';
 if(/^CANDLE_/.test(s))return 'SL beyond pattern candle(s) extreme + ATR buffer; TP by family RR';
 if(/^CHART_/.test(s)&&/(DOUBLE_TOP|DOUBLE_BOTTOM|TRIPLE_TOP|TRIPLE_BOTTOM|HEAD_SHOULDERS|INVERSE_HEAD_SHOULDERS)/.test(s))return 'SL beyond pattern shoulder/peak/trough; TP by 1:2.5 RR';
 if(/LIQUIDITY|SWEEP|INDUCEMENT|ORDER_BLOCK|MITIGATION_BLOCK|BREAKER_BLOCK|FVG|FAIR_VALUE_GAP|IMBALANCE/.test(s))return 'SL beyond zone/sweep invalidation + ATR buffer; TP by 1:1.5 RR';
 if(/^CHART_/.test(s))return 'SL beyond pattern structure/signal extreme; TP by 1:2 RR';
 return 'SL beyond confirmed swing/structure invalidation; TP by 1:2 RR';
}
function mEmit(out,id,side,c,atr,reason,slOverride=null){
  // Only the exact user-selected signal IDs are allowed through.
  if (!MASTER_ALLOWED_SIGNAL_IDS.has(String(id))) return;
  const x=last(c); if(!x||!atr||atr<=0||c.length<25)return;
  const entry=x.close;
  // Avoid entries on weak close-only pokes; breakout candles need meaningful body and close near the extreme.
  const body=mBody(x),range=mRange(x),upper=mUpper(x),lower=mLower(x);
  const isBreak=/BREAK|BOS|CHOCH|OUTSIDE|THREE_LINE_STRIKE|MOMENTUM|ORB|PENNANT|FLAG|TRIANGLE|RECTANGLE|CUP_HANDLE|HEAD_SHOULDERS|DOUBLE_TOP|DOUBLE_BOTTOM|TRIPLE_TOP|TRIPLE_BOTTOM|FVG_RETEST|ORDER_BLOCK_BREAK|DEMAND_RECLAIM|SUPPLY_REJECT|MITIGATION_BLOCK|INDUCEMENT/.test(id);
  if(isBreak && body<atr*.12)return;
  if(isBreak && side==='BUY' && x.close < x.low+range*.55)return;
  if(isBreak && side==='SELL' && x.close > x.high-range*.55)return;
  // Reversal patterns need a location: within 1.25 ATR of a previously confirmed swing or a sweep of that level.
  const reversal=/CANDLE_(HAMMER|INVERTED_HAMMER|HANGING_MAN|SHOOTING_STAR|PIN_BAR|DRAGONFLY|GRAVESTONE|BULLISH_ENGULFING|BEARISH_ENGULFING|MORNING_STAR|EVENING_STAR|HARAMI|PIERCING_LINE|DARK_CLOUD_COVER|TWEEZER|ABANDONED_BABY|COUNTERATTACK|MATCHING_LOW|MATCHING_HIGH|HOMING_PIGEON|STICK_SANDWICH)/.test(id);
  if(reversal){
    const hist=c.slice(0,-1),piv=mPivots(hist,3,3),sh=last(piv.highs),sl=last(piv.lows);
    const nearLow=!!(sl&&Math.abs(x.low-sl.p)<=atr*1.25);
    const nearHigh=!!(sh&&Math.abs(x.high-sh.p)<=atr*1.25);
    const sweptLow=!!(sl&&x.low<sl.p&&x.close>sl.p);
    const sweptHigh=!!(sh&&x.high>sh.p&&x.close<sh.p);
    if(side==='BUY'&&!nearLow&&!sweptLow)return;
    if(side==='SELL'&&!nearHigh&&!sweptHigh)return;
  }
  const recent3=c.slice(-3),recent10=c.slice(-10),recent40=c.slice(-40);
  const fallback=side==='BUY'?mMin(recent3.map(z=>z.low))-atr*.1:mMax(recent3.map(z=>z.high))+atr*.1;
  let sl=Number.isFinite(slOverride)?slOverride:fallback;
  // Setup-specific invalidation levels rather than one universal SL.
  if(/ORB/.test(id)){
    const day=String(x.time||'').slice(0,10),today=c.filter(z=>String(z.time||'').slice(0,10)===day);
    if(today.length>=3){const opening=today.slice(0,3);sl=side==='BUY'?mMin(opening.map(z=>z.low))-atr*.1:mMax(opening.map(z=>z.high))+atr*.1;}
  } else if(/^CHART_/.test(id)&&/(DOUBLE_TOP|DOUBLE_BOTTOM|TRIPLE_TOP|TRIPLE_BOTTOM|HEAD_SHOULDERS|INVERSE_HEAD_SHOULDERS|ROUNDING_TOP|ROUNDING_BOTTOM)/.test(id)){
    sl=side==='BUY'?mMin(recent40.map(z=>z.low))-atr*.1:mMax(recent40.map(z=>z.high))+atr*.1;
  } else if(!Number.isFinite(slOverride)&&/LIQUIDITY|SWEEP|INDUCEMENT|ORDER_BLOCK|MITIGATION_BLOCK|BREAKER_BLOCK|FVG|FAIR_VALUE_GAP|IMBALANCE/.test(id)){
    sl=side==='BUY'?mMin(recent10.map(z=>z.low))-atr*.1:mMax(recent10.map(z=>z.high))+atr*.1;
  } else if(!Number.isFinite(slOverride)&&/^CHART_/.test(id)){
    const formation=c.slice(-12,-1);
    if(formation.length){sl=side==='BUY'?mMin(formation.map(z=>z.low))-atr*.1:mMax(formation.map(z=>z.high))+atr*.1;}
  }
  // Always keep SL beyond the signal candle extreme with a small volatility buffer.
  if(side==='BUY')sl=Math.min(sl,x.low-atr*.05);else sl=Math.max(sl,x.high+atr*.05);
  const risk=Math.abs(entry-sl);
  if(!Number.isFinite(risk)||risk<atr*.15||risk>atr*5)return;
  const rr=mRRFor(id);
  const tp=side==='BUY'?entry+risk*rr:entry-risk*rr;
  const key=[id,side,x.time,round(entry,3)].join('|');
  if(MASTER_IDS.has(key))return;
  out.push({setupId:id,signalKey:key,strategy:id,direction:side,signal:side,executable:true,executionAllowed:true,
    candleTime:x.time,entry:round(entry),sl:round(sl),tp:round(tp),rr,rrText:'1:'+rr,reason,
    stopRule:mRiskRuleFor(id),takeProfitRule:'Entry-to-SL risk multiplied by '+rr,
    trailingRule:'At +0.5R move SL to breakeven; at +1R lock +0.5R; then each additional +0.5R locks another +0.5R',
    confirmation:{closedCandle:true,breakoutClose:isBreak,locationRequired:reversal,slBeyondSignalExtreme:true,rr}});
}

function mDetectCandles(c,atr,out){
 if(c.length<5||!atr)return;
 const n=c.length,x=c[n-1],b=c[n-2],a=c[n-3],p=c[n-4],q=c[n-5];
 const body=mBody(x),range=mRange(x),up=mUpper(x),dn=mLower(x);
 const ema20=mEmaLast(c.slice(0,-1),20);
 const downContext=ema20!==null&&b.close<ema20;
 const upContext=ema20!==null&&b.close>ema20;
 const doji=body<=range*.10, small=body<=range*.30;

 // One-candle reversal candidates use the previous candle; the latest CLOSED candle must confirm by breaking its extreme.
 const cb=mBody(b),cr=mRange(b),cu=mUpper(b),cd=mLower(b);
 const priorEma=mEmaLast(c.slice(0,-2),20);
 const priorDown=priorEma!==null&&a.close<priorEma;
 const priorUp=priorEma!==null&&a.close>priorEma;
 if(cd>=Math.max(cb*2,cr*.45)&&cu<=cr*.2&&cb<=cr*.4&&priorDown&&mBull(x)&&x.close>b.high)
   mEmit(out,'CANDLE_HAMMER','BUY',c,atr,'Hammer candidate after bearish context; confirmed only by next closed candle breaking hammer high');
 if(cu>=Math.max(cb*2,cr*.45)&&cd<=cr*.2&&cb<=cr*.4&&priorDown&&mBull(x)&&x.close>b.high)
   mEmit(out,'CANDLE_INVERTED_HAMMER','BUY',c,atr,'Inverted-hammer candidate after bearish context; next closed candle breaks high');
 if(cd>=Math.max(cb*2,cr*.45)&&cu<=cr*.2&&cb<=cr*.4&&priorUp&&mBear(x)&&x.close<b.low)
   mEmit(out,'CANDLE_HANGING_MAN','SELL',c,atr,'Hanging-man candidate after bullish context; next closed candle breaks low');
 if(cu>=Math.max(cb*2,cr*.45)&&cd<=cr*.2&&cb<=cr*.4&&priorUp&&mBear(x)&&x.close<b.low)
   mEmit(out,'CANDLE_SHOOTING_STAR','SELL',c,atr,'Shooting-star candidate after bullish context; next closed candle breaks low');
 if(cd>=cr*.60&&cu<=cr*.15&&priorDown&&mBull(x)&&x.close>b.high)
   mEmit(out,'CANDLE_BULLISH_PIN_BAR','BUY',c,atr,'Pin-bar candidate at bearish context; confirmed by close above candidate high');
 if(cu>=cr*.60&&cd<=cr*.15&&priorUp&&mBear(x)&&x.close<b.low)
   mEmit(out,'CANDLE_BEARISH_PIN_BAR','SELL',c,atr,'Pin-bar candidate at bullish context; confirmed by close below candidate low');
 if(body>=range*.85&&mBull(x))mEmit(out,'CANDLE_BULLISH_MARUBOZU','BUY',c,atr,'Bull body >=85% of range');
 if(body>=range*.85&&mBear(x))mEmit(out,'CANDLE_BEARISH_MARUBOZU','SELL',c,atr,'Bear body >=85% of range');
 if(small&&up>=range*.2&&dn>=range*.2){
   if(x.close>b.high)mEmit(out,'CANDLE_SPINNING_TOP_BULL_BREAK','BUY',c,atr,'Small body with two wicks, then close above prior high');
   if(x.close<b.low)mEmit(out,'CANDLE_SPINNING_TOP_BEAR_BREAK','SELL',c,atr,'Small body with two wicks, then close below prior low');
 }
 if(mBody(b)<=mRange(b)*.10){
   if(downContext&&mBull(x)&&x.close>b.high)mEmit(out,'CANDLE_DOJI_BULLISH_CONFIRM','BUY',c,atr,'Prior Doji after bearish context; current close breaks Doji high');
   if(upContext&&mBear(x)&&x.close<b.low)mEmit(out,'CANDLE_DOJI_BEARISH_CONFIRM','SELL',c,atr,'Prior Doji after bullish context; current close breaks Doji low');
   if(mLower(b)>=mRange(b)*.6&&mUpper(b)<=mRange(b)*.1&&mBull(x)&&x.close>b.high)mEmit(out,'CANDLE_DRAGONFLY_DOJI','BUY',c,atr,'Dragonfly Doji geometry followed by close above its high');
   if(mUpper(b)>=mRange(b)*.6&&mLower(b)<=mRange(b)*.1&&mBear(x)&&x.close<b.low)mEmit(out,'CANDLE_GRAVESTONE_DOJI','SELL',c,atr,'Gravestone Doji geometry followed by close below its low');
 }
 // Engulfing / Harami families.
 if(mBear(b)&&mBull(x)&&x.open<=b.close&&x.close>=b.open){
   mEmit(out,'CANDLE_BULLISH_ENGULFING','BUY',c,atr,'Bull body fully engulfs prior bear body');
   if(mBear(a)&&mBody(b)<mBody(a)*.7)mEmit(out,'CANDLE_THREE_OUTSIDE_UP','BUY',c,atr,'Bear, bullish engulfing, follow-through');
 }
 if(mBull(b)&&mBear(x)&&x.open>=b.close&&x.close<=b.open){
   mEmit(out,'CANDLE_BEARISH_ENGULFING','SELL',c,atr,'Bear body fully engulfs prior bull body');
   if(mBull(a)&&mBody(b)<mBody(a)*.7)mEmit(out,'CANDLE_THREE_OUTSIDE_DOWN','SELL',c,atr,'Bull, bearish engulfing, follow-through');
 }
 if(mBear(a)&&mBody(b)<=mRange(b)*.3&&mBull(x)&&x.close>mMid(a)){
   mEmit(out,'CANDLE_MORNING_STAR','BUY',c,atr,'Bear impulse, small middle candle, bull closes above first-body midpoint');
   if(mBody(b)<=mRange(b)*.1)mEmit(out,'CANDLE_MORNING_DOJI_STAR','BUY',c,atr,'Morning Star with Doji middle candle');
 }
 if(mBull(a)&&mBody(b)<=mRange(b)*.3&&mBear(x)&&x.close<mMid(a)){
   mEmit(out,'CANDLE_EVENING_STAR','SELL',c,atr,'Bull impulse, small middle candle, bear closes below first-body midpoint');
   if(mBody(b)<=mRange(b)*.1)mEmit(out,'CANDLE_EVENING_DOJI_STAR','SELL',c,atr,'Evening Star with Doji middle candle');
 }
 if(mBear(b)&&mBull(x)&&x.open>b.close&&x.close<b.open){
   mEmit(out,'CANDLE_BULLISH_HARAMI','BUY',c,atr,'Bull body contained in previous bear body');
   if(doji)mEmit(out,'CANDLE_BULLISH_HARAMI_CROSS','BUY',c,atr,'Doji contained in previous bear body');
 }
 if(mBull(b)&&mBear(x)&&x.open<b.close&&x.close>b.open){
   mEmit(out,'CANDLE_BEARISH_HARAMI','SELL',c,atr,'Bear body contained in previous bull body');
   if(doji)mEmit(out,'CANDLE_BEARISH_HARAMI_CROSS','SELL',c,atr,'Doji contained in previous bull body');
 }
 if(mNear(a.low,x.low,atr*.12)&&mBull(x)&&mBear(b))mEmit(out,'CANDLE_TWEEZER_BOTTOM','BUY',c,atr,'Two similar lows followed by bullish rejection');
 if(mNear(a.high,x.high,atr*.12)&&mBear(x)&&mBull(b))mEmit(out,'CANDLE_TWEEZER_TOP','SELL',c,atr,'Two similar highs followed by bearish rejection');
 if(mBear(b)&&mBull(x)&&x.open<b.low&&x.close>mMid(b)&&x.close<b.open)mEmit(out,'CANDLE_PIERCING_LINE','BUY',c,atr,'Bull close above midpoint of prior bear body');
 if(mBull(b)&&mBear(x)&&x.open>b.high&&x.close<mMid(b)&&x.close>b.open)mEmit(out,'CANDLE_DARK_CLOUD_COVER','SELL',c,atr,'Bear close below midpoint of prior bull body');
 if(mBull(x)&&x.open<=b.low&&x.close>b.high)mEmit(out,'CANDLE_BULLISH_KICKER','BUY',c,atr,'Bullish candle gaps/opens below prior range and closes above it');
 if(mBear(x)&&x.open>=b.high&&x.close<b.low)mEmit(out,'CANDLE_BEARISH_KICKER','SELL',c,atr,'Bearish candle opens above prior range and closes below it');
 if(mBull(x)&&body>=range*.65&&x.open<=b.low&&x.close>mMid(b))mEmit(out,'CANDLE_BULLISH_BELT_HOLD','BUY',c,atr,'Strong bullish candle opens near low');
 if(mBear(x)&&body>=range*.65&&x.open>=b.high&&x.close<mMid(b))mEmit(out,'CANDLE_BEARISH_BELT_HOLD','SELL',c,atr,'Strong bearish candle opens near high');
 if(mBull(a)&&mBull(b)&&mBull(x)&&a.close<b.close&&b.close<x.close&&[a,b,x].every(z=>mBody(z)>mRange(z)*.45))mEmit(out,'CANDLE_THREE_WHITE_SOLDIERS','BUY',c,atr,'Three consecutive strong rising bullish candles');
 if(mBear(a)&&mBear(b)&&mBear(x)&&a.close>b.close&&b.close>x.close&&[a,b,x].every(z=>mBody(z)>mRange(z)*.45))mEmit(out,'CANDLE_THREE_BLACK_CROWS','SELL',c,atr,'Three consecutive strong falling bearish candles');
 // Three inside patterns: first long candle, second inside, third breaks first body/range.
 if(mBear(a)&&b.high<a.high&&b.low>a.low&&mBull(x)&&x.close>a.high)mEmit(out,'CANDLE_THREE_INSIDE_UP','BUY',c,atr,'Inside candle after bear candle then close above mother high');
 if(mBull(a)&&b.high<a.high&&b.low>a.low&&mBear(x)&&x.close<a.low)mEmit(out,'CANDLE_THREE_INSIDE_DOWN','SELL',c,atr,'Inside candle after bull candle then close below mother low');
 // Inside/outside bar breakouts.
 if(b.high<a.high&&b.low>a.low&&x.close>a.high)mEmit(out,'CANDLE_INSIDE_BAR_BULL_BREAK','BUY',c,atr,'Close above mother candle high');
 if(b.high<a.high&&b.low>a.low&&x.close<a.low)mEmit(out,'CANDLE_INSIDE_BAR_BEAR_BREAK','SELL',c,atr,'Close below mother candle low');
 if(x.high>b.high&&x.low<b.low&&mBull(x)&&x.close>b.high)mEmit(out,'CANDLE_OUTSIDE_BAR_BULL','BUY',c,atr,'Bull outside candle closes beyond prior high');
 if(x.high>b.high&&x.low<b.low&&mBear(x)&&x.close<b.low)mEmit(out,'CANDLE_OUTSIDE_BAR_BEAR','SELL',c,atr,'Bear outside candle closes beyond prior low');
 // Continuation patterns.
 if(c.length>=5){const z=c.slice(-5);if(mBull(z[0])&&mBody(z[0])>mRange(z[0])*.55&&z.slice(1,4).every(y=>y.high<z[0].high&&y.low>z[0].low)&&mBull(z[4])&&z[4].close>z[0].close)mEmit(out,'CANDLE_RISING_THREE_METHODS','BUY',c,atr,'Strong bull impulse, three contained pullback candles, continuation close');if(mBear(z[0])&&mBody(z[0])>mRange(z[0])*.55&&z.slice(1,4).every(y=>y.high<z[0].high&&y.low>z[0].low)&&mBear(z[4])&&z[4].close<z[0].close)mEmit(out,'CANDLE_FALLING_THREE_METHODS','SELL',c,atr,'Strong bear impulse, three contained pullback candles, continuation close');}
 // Tasuki continuation (gap-dependent; frequently absent in spot gold).
 if(mBull(b)&&mBull(a)&&mBear(x)&&x.open>b.close&&x.close>a.close&&x.close<b.close)mEmit(out,'CANDLE_UPSIDE_TASUKI_GAP','BUY',c,atr,'Bull gap continuation with partial bearish fill');
 if(mBear(b)&&mBear(a)&&mBull(x)&&x.open<b.close&&x.close<a.close&&x.close>b.close)mEmit(out,'CANDLE_DOWNSIDE_TASUKI_GAP','SELL',c,atr,'Bear gap continuation with partial bullish fill');
 // Mat Hold: bull impulse, shallow contained pause, new high close; inverse for bear.
 if(mBull(q)&&mBody(q)>mRange(q)*.55&&[p,a,b].every(z=>z.low>q.low&&z.close<q.close)&&mBull(x)&&x.close>q.high)mEmit(out,'CANDLE_MAT_HOLD_BULL','BUY',c,atr,'Bull impulse, shallow pause, continuation break');
 if(mBear(q)&&mBody(q)>mRange(q)*.55&&[p,a,b].every(z=>z.high<q.high&&z.close>q.close)&&mBear(x)&&x.close<q.low)mEmit(out,'CANDLE_MAT_HOLD_BEAR','SELL',c,atr,'Bear impulse, shallow pause, continuation break');
 // Abandoned Baby proxy: isolated Doji-like middle candle and reversal close.
 if(mBear(a)&&mBody(b)<=mRange(b)*.1&&b.high<a.low&&mBull(x)&&x.low>b.high&&x.close>mMid(a))mEmit(out,'CANDLE_ABANDONED_BABY_BULL','BUY',c,atr,'Bullish separated Doji reversal; requires genuine gap');
 if(mBull(a)&&mBody(b)<=mRange(b)*.1&&b.low>a.high&&mBear(x)&&x.high<b.low&&x.close<mMid(a))mEmit(out,'CANDLE_ABANDONED_BABY_BEAR','SELL',c,atr,'Bearish separated Doji reversal; requires genuine gap');
 // Momentum candle strategies: large body, close near directional extreme.
 if(mBull(x)&&body>=range*.70&&up<=range*.15)mEmit(out,'CANDLE_BULLISH_MOMENTUM','BUY',c,atr,'Bull body >=70% and close near high');
 if(mBear(x)&&body>=range*.70&&dn<=range*.15)mEmit(out,'CANDLE_BEARISH_MOMENTUM','SELL',c,atr,'Bear body >=70% and close near low');
 // Belt Hold strict open-near-extreme form.
 if(mBull(x)&&body>=range*.65&&dn<=range*.10)mEmit(out,'CANDLE_BULLISH_BELT_HOLD','BUY',c,atr,'Bull body opens at/near low and closes strongly');
 if(mBear(x)&&body>=range*.65&&up<=range*.10)mEmit(out,'CANDLE_BEARISH_BELT_HOLD','SELL',c,atr,'Bear body opens at/near high and closes strongly');
 // More classical candle families. Gap-dependent names are emitted only when the feed has a real gap.
 // Long-legged Doji / high-wave: neutral candle, trade only after range breakout.
 if(mBody(b)<=mRange(b)*.10&&mUpper(b)>=mRange(b)*.30&&mLower(b)>=mRange(b)*.30&&x.close>b.high)
   mEmit(out,'CANDLE_LONG_LEGGED_DOJI_BULL_BREAK','BUY',c,atr,'Long-legged Doji range broken by a closed bullish candle');
 if(mBody(b)<=mRange(b)*.10&&mUpper(b)>=mRange(b)*.30&&mLower(b)>=mRange(b)*.30&&x.close<b.low)
   mEmit(out,'CANDLE_LONG_LEGGED_DOJI_BEAR_BREAK','SELL',c,atr,'Long-legged Doji range broken by a closed bearish candle');
 if(mRange(b)>0&&mBody(b)<=mRange(b)*.25&&mUpper(b)>=mRange(b)*.35&&mLower(b)>=mRange(b)*.35&&x.close>b.high)
   mEmit(out,'CANDLE_HIGH_WAVE_BULL_BREAK','BUY',c,atr,'High-wave indecision followed by close above its high');
 if(mRange(b)>0&&mBody(b)<=mRange(b)*.25&&mUpper(b)>=mRange(b)*.35&&mLower(b)>=mRange(b)*.35&&x.close<b.low)
   mEmit(out,'CANDLE_HIGH_WAVE_BEAR_BREAK','SELL',c,atr,'High-wave indecision followed by close below its low');
 // Counterattack lines: strong opposite candle closes near prior close, then next candle breaks trigger range.
 if(mBear(a)&&mBull(b)&&mNear(b.close,a.close,atr*.12)&&x.close>b.high&&mBull(x))
   mEmit(out,'CANDLE_BULLISH_COUNTERATTACK','BUY',c,atr,'Near-equal closing counterattack followed by bullish range break');
 if(mBull(a)&&mBear(b)&&mNear(b.close,a.close,atr*.12)&&x.close<b.low&&mBear(x))
   mEmit(out,'CANDLE_BEARISH_COUNTERATTACK','SELL',c,atr,'Near-equal closing counterattack followed by bearish range break');
 // Matching lows/highs need the following candle to break the pair's trigger.
 if(mBear(a)&&mBear(b)&&mNear(a.low,b.low,atr*.10)&&mBull(x)&&x.close>b.high)
   mEmit(out,'CANDLE_MATCHING_LOW_CONFIRM','BUY',c,atr,'Matching lows then close above second candle high');
 if(mBull(a)&&mBull(b)&&mNear(a.high,b.high,atr*.10)&&mBear(x)&&x.close<b.low)
   mEmit(out,'CANDLE_MATCHING_HIGH_CONFIRM','SELL',c,atr,'Matching highs then close below second candle low');
 // Homing pigeon / stick sandwich: require the pattern plus breakout confirmation.
 if(mBear(a)&&mBear(b)&&b.open<a.open&&b.close>a.close&&x.close>a.high&&mBull(x))
   mEmit(out,'CANDLE_HOMING_PIGEON_CONFIRM','BUY',c,atr,'Small bearish body inside prior bearish body then bullish break');
 if(mBear(a)&&mBull(b)&&mBear(x)&&mNear(a.close,x.close,atr*.12)&&b.close>a.high)
   mEmit(out,'CANDLE_STICK_SANDWICH','BUY',c,atr,'Bear-bull-bear closes near equal lows with bullish recovery condition');
 // Separating lines and thrusting/in-neck/on-neck: require a subsequent range break.
 if(mBear(a)&&mBull(b)&&mNear(a.open,b.open,atr*.10)&&x.close>b.high)
   mEmit(out,'CANDLE_BULLISH_SEPARATING_LINES','BUY',c,atr,'Similar opens then bullish continuation break');
 if(mBull(a)&&mBear(b)&&mNear(a.open,b.open,atr*.10)&&x.close<b.low)
   mEmit(out,'CANDLE_BEARISH_SEPARATING_LINES','SELL',c,atr,'Similar opens then bearish continuation break');
 if(mBear(b)&&mBull(x)&&x.open<b.low&&x.close> b.close&&x.close<mMid(b))
   mEmit(out,'CANDLE_THRUSTING_LINE','BUY',c,atr,'Bull close penetrates prior bear body but not midpoint; informational low-confidence setup');
 // Three-line strike: three candles trend, then opposite candle fully engulfs the three-candle body range.
 if(c.length>=4){const z=c.slice(-4);if(z[0].close>z[0].open&&z[1].close>z[1].open&&z[2].close>z[2].open&&mBear(x)&&x.open>z[2].close&&x.close<z[0].open&&x.close<z[1].open&&x.close<z[2].open)mEmit(out,'CANDLE_BEARISH_THREE_LINE_STRIKE','SELL',c,atr,'Bearish strike engulfs prior three bullish bodies');if(z[0].close<z[0].open&&z[1].close<z[1].open&&z[2].close<z[2].open&&mBull(x)&&x.open<z[2].close&&x.close>z[0].open&&x.close>z[1].open&&x.close>z[2].open)mEmit(out,'CANDLE_BULLISH_THREE_LINE_STRIKE','BUY',c,atr,'Bullish strike engulfs prior three bearish bodies');}
 // Doji continuation is triggered only by a confirmed break of its range.
 if(mBody(b)<=mRange(b)*.10&&x.close>b.high)mEmit(out,'CANDLE_DOJI_CONTINUATION_BULL','BUY',c,atr,'Close breaks prior Doji high');
 if(mBody(b)<=mRange(b)*.10&&x.close<b.low)mEmit(out,'CANDLE_DOJI_CONTINUATION_BEAR','SELL',c,atr,'Close breaks prior Doji low');
}

function mDetectStructure(c,atr,out){
 if(c.length<50||!atr)return;
 const {highs,lows}=mPivots(c,3,3),x=last(c),prev=c[c.length-2];
 const h=last(highs),h2=highs.at(-2),l=last(lows),l2=lows.at(-2);
 if(h&&prev.close<=h.p&&x.close>h.p)mEmit(out,'STRUCTURE_BOS_BULL','BUY',c,atr,'Closed break above confirmed swing high');
 if(l&&prev.close>=l.p&&x.close<l.p)mEmit(out,'STRUCTURE_BOS_BEAR','SELL',c,atr,'Closed break below confirmed swing low');
 const up=!!(h&&h2&&l&&l2&&h.p>h2.p&&l.p>l2.p),down=!!(h&&h2&&l&&l2&&h.p<h2.p&&l.p<l2.p);
 if(down&&h&&x.close>h.p)mEmit(out,'STRUCTURE_CHOCH_BULL','BUY',c,atr,'Bullish close breaks swing against confirmed lower-high/lower-low structure');
 if(up&&l&&x.close<l.p)mEmit(out,'STRUCTURE_CHOCH_BEAR','SELL',c,atr,'Bearish close breaks swing against confirmed higher-high/higher-low structure');
 if(h&&x.high>h.p&&x.close<h.p)mEmit(out,'STRUCTURE_BSL_SWEEP','SELL',c,atr,'Wick takes confirmed swing high, close returns below');
 if(l&&x.low<l.p&&x.close>l.p)mEmit(out,'STRUCTURE_SSL_SWEEP','BUY',c,atr,'Wick takes confirmed swing low, close returns above');
 if(l&&x.low<=l.p+atr*.25&&x.close>l.p&&mBull(x))mEmit(out,'STRUCTURE_SUPPORT_REJECTION','BUY',c,atr,'Bullish rejection near confirmed swing low');
 if(h&&x.high>=h.p-atr*.25&&x.close<h.p&&mBear(x))mEmit(out,'STRUCTURE_RESISTANCE_REJECTION','SELL',c,atr,'Bearish rejection near confirmed swing high');
 // FVG is NOT an entry by itself: require a previously formed gap to be revisited and rejected on a closed candle.
 for(let j=Math.max(0,c.length-20);j<c.length-3;j++){
   const left=c[j],middle=c[j+1],right=c[j+2];
   if(left.high<right.low){const zlo=left.high,zhi=right.low;if(x.low<=zhi&&x.high>=zlo&&mBull(x)&&x.close>zhi&&x.close>middle.close){mEmit(out,'STRUCTURE_BULLISH_FVG_RETEST','BUY',c,atr,'Previously formed bullish FVG retested; closed bullish rejection above gap');break;}}
   if(left.low>right.high){const zlo=right.high,zhi=left.low;if(x.high>=zlo&&x.low<=zhi&&mBear(x)&&x.close<zlo&&x.close<middle.close){mEmit(out,'STRUCTURE_BEARISH_FVG_RETEST','SELL',c,atr,'Previously formed bearish FVG retested; closed bearish rejection below gap');break;}}
 }
 // Displacement candle after opposite candle = candidate order block, not automatic retest.
 const b=prev;if(mBear(b)&&mBull(x)&&x.close>b.high&&mBody(x)>atr*.7)mEmit(out,'STRUCTURE_BULLISH_ORDER_BLOCK_BREAK','BUY',c,atr,'Bull displacement through prior bearish candle high');
 if(mBull(b)&&mBear(x)&&x.close<b.low&&mBody(x)>atr*.7)mEmit(out,'STRUCTURE_BEARISH_ORDER_BLOCK_BREAK','SELL',c,atr,'Bear displacement through prior bullish candle low');
 // EMA pullback only for pullback strategy.
 const e20=mEmaLast(c,20),e50=mEmaLast(c,50);
 if(e20&&e50&&e20>e50&&x.low<=e20&&x.close>e20&&mBull(x))mEmit(out,'STRUCTURE_BULL_TREND_PULLBACK','BUY',c,atr,'EMA20 above EMA50 and bullish pullback close above EMA20');
 if(e20&&e50&&e20<e50&&x.high>=e20&&x.close<e20&&mBear(x))mEmit(out,'STRUCTURE_BEAR_TREND_PULLBACK','SELL',c,atr,'EMA20 below EMA50 and bearish pullback close below EMA20');
 // Premium/discount approximation based on latest confirmed swing range.
 if(h&&l&&h.i>l.i){const mid=(h.p+l.p)/2;if(x.close<mid&&mBull(x)&&x.close>prev.high)mEmit(out,'STRUCTURE_DISCOUNT_BUY','BUY',c,atr,'Bullish break from lower half of latest swing range');if(x.close>mid&&mBear(x)&&x.close<prev.low)mEmit(out,'STRUCTURE_PREMIUM_SELL','SELL',c,atr,'Bearish break from upper half of latest swing range');}
 // Supply/demand zones use prior opposite candle and displacement close.
 if(c.length>=3){const z=c[c.length-2];if(mBear(z)&&mBull(x)&&x.close>z.high&&mBody(x)>atr*.6)mEmit(out,'STRUCTURE_DEMAND_RECLAIM','BUY',c,atr,'Demand candidate reclaimed by bullish displacement');if(mBull(z)&&mBear(x)&&x.close<z.low&&mBody(x)>atr*.6)mEmit(out,'STRUCTURE_SUPPLY_REJECT','SELL',c,atr,'Supply candidate rejected by bearish displacement');}
 // Break-and-retest is a separate entry: a previously broken swing is touched and held now.
 if(h&&c.length>=4&&c.slice(-4,-1).some(z=>z.close>h.p)&&x.low<=h.p+atr*.15&&x.close>h.p&&mBull(x))mEmit(out,'STRUCTURE_BOS_BULL_RETEST','BUY',c,atr,'Prior swing-high breakout followed by held retest');
 if(l&&c.length>=4&&c.slice(-4,-1).some(z=>z.close<l.p)&&x.high>=l.p-atr*.15&&x.close<l.p&&mBear(x))mEmit(out,'STRUCTURE_BOS_BEAR_RETEST','SELL',c,atr,'Prior swing-low breakdown followed by held retest');
 // Inducement proxy: a local liquidity level is swept, then price closes back through it.
 if(l&&x.low<l.p&&x.close>l.p&&mBull(x)&&mLower(x)>mBody(x))mEmit(out,'STRUCTURE_INDUCEMENT_SSL','BUY',c,atr,'Sell-side liquidity sweep with strong lower-wick reclaim');
 if(h&&x.high>h.p&&x.close<h.p&&mBear(x)&&mUpper(x)>mBody(x))mEmit(out,'STRUCTURE_INDUCEMENT_BSL','SELL',c,atr,'Buy-side liquidity sweep with strong upper-wick rejection');
 // Mitigation-block retest: detect a recent opposite candle displaced through, then retested.
 for(let j=Math.max(0,c.length-8);j<c.length-2;j++){
   const ob=c[j],breakC=c[j+1];
   if(mBear(ob)&&mBull(breakC)&&breakC.close>ob.high&&x.low<=Math.max(ob.open,ob.close)&&x.close>ob.high&&mBull(x)){
     mEmit(out,'STRUCTURE_BULLISH_MITIGATION_BLOCK','BUY',c,atr,'Retest of previously displaced bearish candle zone');break;
   }
   if(mBull(ob)&&mBear(breakC)&&breakC.close<ob.low&&x.high>=Math.min(ob.open,ob.close)&&x.close<ob.low&&mBear(x)){
     mEmit(out,'STRUCTURE_BEARISH_MITIGATION_BLOCK','SELL',c,atr,'Retest of previously displaced bullish candle zone');break;
   }
 }
}

function mDetectCharts(c,atr,out){
 if(c.length<80||!atr)return;
 const x=last(c),p=c[c.length-2],recent=c.slice(-30,-1),hi=mMax(recent.map(z=>z.high)),lo=mMin(recent.map(z=>z.low));
 if(x.close>hi)mEmit(out,'CHART_RECTANGLE_BULL_BREAK','BUY',c,atr,'Closed break above 29-candle range');
 if(x.close<lo)mEmit(out,'CHART_RECTANGLE_BEAR_BREAK','SELL',c,atr,'Closed break below 29-candle range');
 const r1=c.slice(-13,-7),r2=c.slice(-7,-1),h1=mMax(r1.map(z=>z.high)),l1=mMin(r1.map(z=>z.low)),h2=mMax(r2.map(z=>z.high)),l2=mMin(r2.map(z=>z.low));
 if(h2<h1&&l2>l1&&x.close>h1)mEmit(out,'CHART_TRIANGLE_BULL_BREAK','BUY',c,atr,'Contracting range with bullish breakout');
 if(h2<h1&&l2>l1&&x.close<l1)mEmit(out,'CHART_TRIANGLE_BEAR_BREAK','SELL',c,atr,'Contracting range with bearish breakout');
 const impulse=c[c.length-7],cons=c.slice(-6,-1),ch=mMax(cons.map(z=>z.high)),cl=mMin(cons.map(z=>z.low));
 if(impulse.close-impulse.open>atr*1.5&&x.close>ch)mEmit(out,'CHART_BULL_FLAG_BREAK','BUY',c,atr,'Strong bullish impulse, short consolidation, close breakout');
 if(impulse.open-impulse.close>atr*1.5&&x.close<cl)mEmit(out,'CHART_BEAR_FLAG_BREAK','SELL',c,atr,'Strong bearish impulse, short consolidation, close breakout');
 if(h2<h1&&l2>l1&&x.close>h2)mEmit(out,'CHART_WEDGE_BULL_BREAK','BUY',c,atr,'Contracting wedge approximation breaks upward');
 if(h2<h1&&l2>l1&&x.close<l2)mEmit(out,'CHART_WEDGE_BEAR_BREAK','SELL',c,atr,'Contracting wedge approximation breaks downward');
 // Pivot-based double/triple tops/bottoms and H&S: the neckline must break on a closed candle.
 const {highs,lows}=mPivots(c,3,3),tol=atr*.35;
 function rangeMin(from,to){const a=c.slice(from+1,to);return a.length?mMin(a.map(z=>z.low)):null;}
 function rangeMax(from,to){const a=c.slice(from+1,to);return a.length?mMax(a.map(z=>z.high)):null;}
 if(highs.length>=2){const z=highs.slice(-2),neck=rangeMin(z[0].i,z[1].i);if(neck!==null&&mNear(z[0].p,z[1].p,tol)&&p.close>=neck&&x.close<neck)mEmit(out,'CHART_DOUBLE_TOP','SELL',c,atr,'Two similar confirmed peaks; neckline between peaks broken by closed candle',neck+atr*.1);}
 if(lows.length>=2){const z=lows.slice(-2),neck=rangeMax(z[0].i,z[1].i);if(neck!==null&&mNear(z[0].p,z[1].p,tol)&&p.close<=neck&&x.close>neck)mEmit(out,'CHART_DOUBLE_BOTTOM','BUY',c,atr,'Two similar confirmed troughs; neckline between troughs broken by closed candle',neck-atr*.1);}
 if(highs.length>=3){const z=highs.slice(-3),neck1=rangeMin(z[0].i,z[1].i),neck2=rangeMin(z[1].i,z[2].i);if(neck1!==null&&neck2!==null&&mNear(z[0].p,z[1].p,tol)&&mNear(z[1].p,z[2].p,tol)&&p.close>=Math.min(neck1,neck2)&&x.close<Math.min(neck1,neck2))mEmit(out,'CHART_TRIPLE_TOP','SELL',c,atr,'Three similar confirmed peaks; support neckline broken on close',Math.min(neck1,neck2)+atr*.1);
   if(z[1].p>z[0].p&&z[1].p>z[2].p&&mNear(z[0].p,z[2].p,tol)&&neck1!==null&&neck2!==null){const neck=Math.min(neck1,neck2);if(p.close>=neck&&x.close<neck)mEmit(out,'CHART_HEAD_SHOULDERS','SELL',c,atr,'Confirmed left shoulder, higher head, similar right shoulder; neckline close-break',neck+atr*.1);}}
 if(lows.length>=3){const z=lows.slice(-3),neck1=rangeMax(z[0].i,z[1].i),neck2=rangeMax(z[1].i,z[2].i);if(neck1!==null&&neck2!==null&&mNear(z[0].p,z[1].p,tol)&&mNear(z[1].p,z[2].p,tol)&&p.close<=Math.max(neck1,neck2)&&x.close>Math.max(neck1,neck2))mEmit(out,'CHART_TRIPLE_BOTTOM','BUY',c,atr,'Three similar confirmed troughs; resistance neckline broken on close',Math.max(neck1,neck2)-atr*.1);
   if(z[1].p<z[0].p&&z[1].p<z[2].p&&mNear(z[0].p,z[2].p,tol)&&neck1!==null&&neck2!==null){const neck=Math.max(neck1,neck2);if(p.close<=neck&&x.close>neck)mEmit(out,'CHART_INVERSE_HEAD_SHOULDERS','BUY',c,atr,'Confirmed inverse head-and-shoulders; neckline close-break',neck-atr*.1);}}
 // Separate ascending/descending/symmetrical triangle candidates from six-bar compression.
 const flatTol=atr*.30;
 if(mNear(h1,h2,flatTol)&&l2>l1&&x.close>h1)mEmit(out,'CHART_ASCENDING_TRIANGLE_BULL','BUY',c,atr,'Near-flat resistance with rising lows and close breakout');
 if(mNear(l1,l2,flatTol)&&h2<h1&&x.close<l1)mEmit(out,'CHART_DESCENDING_TRIANGLE_BEAR','SELL',c,atr,'Near-flat support with falling highs and close breakdown');
 if(h2<h1&&l2>l1&&x.close>h1)mEmit(out,'CHART_SYMMETRICAL_TRIANGLE_BULL','BUY',c,atr,'Lower highs and higher lows then upside breakout');
 if(h2<h1&&l2>l1&&x.close<l1)mEmit(out,'CHART_SYMMETRICAL_TRIANGLE_BEAR','SELL',c,atr,'Lower highs and higher lows then downside breakdown');
 // Pennant candidates require an impulse then a contracting consolidation.
 if(impulse.close-impulse.open>atr*1.5&&h2<h1&&l2>l1&&x.close>h1)mEmit(out,'CHART_BULL_PENNANT','BUY',c,atr,'Bull impulse then contracting pennant breakout');
 if(impulse.open-impulse.close>atr*1.5&&h2<h1&&l2>l1&&x.close<l1)mEmit(out,'CHART_BEAR_PENNANT','SELL',c,atr,'Bear impulse then contracting pennant breakdown');
 // Cup-and-handle and inverse cup-and-handle: rounded rim similarity, deep cup, shallow handle, then closed breakout.
 const cup=c.slice(-28,-1);
 if(cup.length===27){
   const leftRim=cup.slice(0,5),middle=cup.slice(8,20),rightRim=cup.slice(21,27),handle=c.slice(-6,-1);
   const leftAvg=leftRim.reduce((s,z)=>s+z.close,0)/leftRim.length,rightAvg=rightRim.reduce((s,z)=>s+z.close,0)/rightRim.length;
   const cupLow=mMin(middle.map(z=>z.low)),cupHigh=mMax(middle.map(z=>z.high));
   const handleHigh=mMax(handle.map(z=>z.high)),handleLow=mMin(handle.map(z=>z.low));
   const rimTol=atr*1.2;
   if(mNear(leftAvg,rightAvg,rimTol)&&cupLow<Math.min(leftAvg,rightAvg)-atr*1.5&&handleLow>cupLow+atr*.5&&x.close>handleHigh&&x.close>rightAvg)
     mEmit(out,'CHART_CUP_HANDLE','BUY',c,atr,'Rounded cup with similar rims, shallow handle and closed upside breakout');
   if(mNear(leftAvg,rightAvg,rimTol)&&cupHigh>Math.max(leftAvg,rightAvg)+atr*1.5&&handleHigh<cupHigh-atr*.5&&x.close<handleLow&&x.close<rightAvg)
     mEmit(out,'CHART_INVERSE_CUP_HANDLE','SELL',c,atr,'Rounded inverse cup with similar rims, shallow handle and closed downside breakdown');
 }
 // ORB: use first 15-minute-equivalent range of the UTC day on 5m bars.
 const day=x.time?String(x.time).slice(0,10):'';const todays=c.filter(z=>String(z.time).slice(0,10)===day);if(todays.length>=4){const opening=todays.slice(0,3),oh=mMax(opening.map(z=>z.high)),ol=mMin(opening.map(z=>z.low));if(todays.length>3&&x.close>oh&&p.close<=oh)mEmit(out,'CHART_ORB_BULL_BREAK','BUY',c,atr,'Close above first three 5m candles of UTC day');if(todays.length>3&&x.close<ol&&p.close>=ol)mEmit(out,'CHART_ORB_BEAR_BREAK','SELL',c,atr,'Close below first three 5m candles of UTC day');}
}

function formatCandleTimeIST(value){
 if(value===null||value===undefined||value==='')return 'N/A';
 let source=value;
 if(typeof source==='string'&&!/(Z|[+-]\d{2}:?\d{2})$/i.test(source.trim()))source=source.trim().replace(' ','T')+'Z';
 const date=new Date(source);
 if(!Number.isFinite(date.getTime()))return String(value);
 return new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(date)+' IST';
}
function masterTelegramText(s){
 const pattern=String(s.setupId||s.strategy||'UNKNOWN_PATTERN').replace(/^CANDLE_/,'').replace(/^CHART_/,'').replace(/_/g,' ');
 return ['━━━━━━━━━━━━━━━━━━━━','🚨 XAUUSD MASTER PATTERN SIGNAL','━━━━━━━━━━━━━━━━━━━━',`Pattern: ${pattern}`,`Direction: ${s.direction}`,`Entry: ${s.entry}`,`SL: ${s.sl}`,`TP: ${s.tp}`,`RR: ${s.rrText||('1:'+s.rr)}`,`Timeframe: ${s.timeframe||'5M'}`,`Candle Time: ${formatCandleTimeIST(s.candleTime)}`,`Reason: ${s.reason||'N/A'}`,'━━━━━━━━━━━━━━━━━━━━'].join('\n');
}
async function masterScan(){
 const [d1,h1,m15,m5]=await Promise.all([getCandles('1day',300),getCandles('1h',500),getCandles('15min',500),getCandles('5min',1000)]);
 if(m5.length<100)throw new Error('Insufficient closed 5M candles');
 const atr=mAtrLast(m5),raw=[];
 mDetectCandles(m5,atr,raw);mDetectStructure(m5,atr,raw);mDetectCharts(m5,atr,raw);
 const seen=new Set(),setups=[];
 for(const s of raw){if(!MASTER_ALLOWED_SIGNAL_IDS.has(String(s.setupId)))continue;if(seen.has(s.signalKey))continue;seen.add(s.signalKey);setups.push({...s,instrument:OUTPUT_SYMBOL,timeframe:'5M',candleTime:last(m5).time});}
 for(const s of setups){
   if(!MASTER_TELEGRAM_SENT_IDS.has(s.signalKey)){
     const sent=await sendTelegram('master',masterTelegramText(s));
     if(sent.sent)MASTER_TELEGRAM_SENT_IDS.add(s.signalKey);
   }
 }
 masterLastScan={generatedAt:new Date().toISOString(),closedCandleTime:last(m5).time,count:setups.length,setups};
 masterLastError=null;
 return {success:true,strategy:'MASTER_XAUUSD',instrument:OUTPUT_SYMBOL,generatedAt:masterLastScan.generatedAt,closedCandleTime:last(m5).time,
   timeframes:{D1:last(d1)?.close??null,H1:last(h1)?.close??null,M15:last(m15)?.close??null,M5:last(m5)?.close??null},rr:'1:2',maxRiskPercent:1,
   confirmationPolicy:{closedCandlesOnly:true,reversalNeedsConfirmedLocation:true,breakoutsNeedStrongClose:true,slBeyondSignalExtreme:true,complexChartPatternsAreHeuristic:true},
   executable:setups.length>0,executionAllowed:LIQUID_AUTO_TRADE&&setups.length>0,signal:setups.length?'MULTIPLE_SETUPS':'WAIT',setups,
   rrPolicy:{candlestickReversal:'1:1.5',candlestickContinuation:'1:2',chartReversal:'1:2.5',chartContinuation:'1:2',orb:'1:1.5',liquidityOrderBlockFVG:'1:1.5',marketStructureTrend:'1:2'},
   trailingPolicy:'At +0.5R SL to breakeven; at +1R lock +0.5R; thereafter each additional +0.5R locks another +0.5R',
   note:'Independent heuristic setup modules; all signals use closed candles. Complex chart formations are approximations and require backtesting before live use.'};
}


let masterPeriodicScanBusy = false;
async function periodicMasterScan(){
  if(masterPeriodicScanBusy)return;
  masterPeriodicScanBusy=true;
  try{
    const result=await masterScan();
    console.log('Master selected-signal scan:',result.count,'setups; Telegram:',telegramEnabledByStrategy.master?'ON':'OFF');
  }catch(e){
    masterLastError=e.message;
    console.error('Master periodic scan error:',e.message);
  }finally{
    masterPeriodicScanBusy=false;
  }
}

app.get('/master/decision', auth, async (req,res) => {
  try {
    res.json(await masterScan());
  } catch (e) {
    masterLastError = e.message;
    res.status(503).json({success:false,strategy:'MASTER_XAUUSD',instrument:OUTPUT_SYMBOL,
      executable:false,executionAllowed:false,signal:'WAIT',setups:[],error:e.message});
  }
});
app.get('/master/status', (req,res) => res.json({success:true,strategy:'MASTER_XAUUSD',
  status:'RUNNING',lastScan:masterLastScan,lastError:masterLastError,
  allowedSignals:[...MASTER_ALLOWED_SIGNAL_IDS],
  note:'Only the user-selected candlestick, chart and market-structure signals are enabled.'}));

/* =========================================================
   SECTION 9 — Common health/root routes and one server listener
   ========================================================= */
// Public lightweight health/status route used by Render/UptimeRobot.
// Never expose environment-variable values or secrets here.
app.get("/status", (req,res) => res.json({
  success:true,
  status:"ok",
  service:"XAUUSD Legacy Service Shell + 200 Strategy + 10 Pinpoint Engine",
  uptimeSeconds:Math.floor(process.uptime()),
  timestamp:new Date().toISOString(),
  googleSheetsWebhookConfigured:Boolean(GOOGLE_SHEETS_WEBHOOK_URL),
  telegramConfigured:Boolean(TELEGRAM_BOT_TOKEN && TELEGRAM_CHAT_ID),
  closedTradeReportsInMemory:dailyTradeReports.length,
  todayIST:istDateKey(),
  todayTradeReports:dailyTradeReports.filter(x => x.dateIST === istDateKey()).length,
  strategyCount:200, pe10Count:10, totalModels:210, fixedLotSize:0.15, engineStatusEndpoint:"/engine/status",
  marketPriceValidation:marketDataStatus,
  note:"A closed trade reaches Google Sheets only if the Liquid executor POSTs it to /report/trade or /risk/:strategy/result. Reports are currently held in memory and reset on restart."
}));

app.get("/", (req,res) => res.json({
  success:true,service:"XAUUSD 200 Strategy + 10 Pinpoint Entry Engine",port:PORT,
  strategies:["strategy5","p78","orderflow","master"],
  endpoints:[
    "/strategy5/decision","/strategy5/status","/p78/decision","/p78/status",
    "/orderflow/signal","/orderflow/execution-signal","/orderflow/status","/orderflow/footprint",
    "/master/decision","/master/status","/market/price",
    "/status","/health","/telegram/status","POST /telegram/:strategy","POST /risk/:strategy/result","POST /report/trade","/report/status","/risk/status"
  ]
}));
app.get("/market/price", async (req,res) => {
  try {
    const live=await getLiveGoldPrice();
    const candles=await getCandles(TF["5M"],5000);
    const latest=last(candles);
    res.json({success:true,instrument:OUTPUT_SYMBOL,livePrice:live.price,priceSource:live.source,
      lastClosed5MCandle:{time:latest.time,close:latest.close},
      deviation:Number(Math.abs(latest.close-live.price).toFixed(2)),validation:marketDataStatus});
  } catch(e) {
    res.status(503).json({success:false,instrument:OUTPUT_SYMBOL,validation:marketDataStatus,error:e.message});
  }
});

app.get("/health", (req,res) => res.json({
  success:true,status:"ok",service:"XAUUSD Legacy Service Shell + 200 Strategy + 10 Pinpoint Engine",
  masterPatternEngine:false,
  newStrategyEngineEndpoint:"/engine/status",
  newStrategyCount:200,
  newPinpointEntryCount:10,
  orderFlowWebSocketConnected:orderFlow.state.websocketConnected,
  orderFlowTicks:orderFlow.state.ticks,
  lastP78Error:lastError
}));



/* =====================================================================
   NEW STRATEGY ENGINE INTEGRATION
   The original 171226 server remains the host: its Telegram credentials,
   Google Sheets webhook, trade reporting, risk/report routes and service
   middleware remain intact. New engine internals are isolated in this
   function to avoid duplicate global names and are mounted under /engine.
   Legacy strategy scan timers are disabled; only the new 210-model engine
   is scheduled. No broker order execution is performed.
   ===================================================================== */
function installNewStrategyEngine(hostApp){
  const router=express.Router();
const PORT=process.env.PORT||10000;
const TWELVE_DATA_API_KEY=process.env.TWELVE_DATA_API_KEY||'';
const TIINGO_API_KEY=process.env.TIINGO_API_KEY||'';
const TELEGRAM_BOT_TOKEN=process.env.TELEGRAM_BOT_TOKEN||'';
const TELEGRAM_CHAT_ID=process.env.TELEGRAM_CHAT_ID||'';
const HF_SECRET=process.env.HF_SECRET||'';
const GOOGLE_SHEETS_WEBHOOK_URL=process.env.GOOGLE_SHEETS_WEBHOOK_URL||'';
const GOOGLE_SHEETS_READ_KEY=process.env.GOOGLE_SHEETS_READ_KEY||'';
const SYMBOL='XAU/USD',OUTPUT_SYMBOL='XAUUSD',LOT_SIZE=0.15;
const CACHE=new Map(),LIVE_PRICE_CACHE_MS=5000;
function candleCacheMs(interval){return interval==='1min'?5000:interval==='5min'?10000:interval==='15min'?30000:60000;}
let liveGoldPriceCache=null,twelveDataCooldownUntil=0,twelveDataLastError=null;
let tiingoLastError=null,tiingoQuoteCache=null;
const TIINGO_CANDLE_CACHE=new Map();
const TIINGO_QUOTE_CACHE_MS=90000,TIINGO_CANDLE_CACHE_MS=60000;
let marketDataStatus={status:'NOT_CHECKED',source:null,lastCandleTime:null,candleClose:null,livePrice:null,deviation:null,allowedDeviation:null,quoteAgeSeconds:null,checkedAt:null,error:null};
let lastEngineScan=null,lastEngineError=null;
const telegramEnabledByStrategy={};
const sentSignalIds=new Set(),attemptedSignalAt=new Map();
// Liquid Chart hand-off restored for the current 210-model engine.
// Render publishes confirmed signals; the Liquid Chart client remains responsible for broker orders.
const liquidPendingSignals=new Map();
const liquidConsumedSignalIds=new Set();
const LIQUID_SIGNAL_TTL_MS=90000;
function pruneLiquidSignals(){
 const now=Date.now();
 for(const [id,item] of liquidPendingSignals){if(now-item.queuedAt>LIQUID_SIGNAL_TTL_MS)liquidPendingSignals.delete(id);}
 while(liquidPendingSignals.size>250)liquidPendingSignals.delete(liquidPendingSignals.keys().next().value);
}
function publishLiquidSignals(signals){
 pruneLiquidSignals();
 for(const signal of signals||[]){
  if(!signal?.signalId||!signal.executable||liquidConsumedSignalIds.has(signal.signalId)||liquidPendingSignals.has(signal.signalId))continue;
  liquidPendingSignals.set(signal.signalId,{signal,queuedAt:Date.now()});
 }
}
function liquidExecutionSignal(){
 pruneLiquidSignals();
 const item=[...liquidPendingSignals.values()].sort((a,b)=>b.queuedAt-a.queuedAt)[0]||null;
 const signal=item?.signal||null;
 const enabled=LIQUID_AUTO_TRADE;
 return {success:true,instrument:OUTPUT_SYMBOL,sourceInstrument:SYMBOL,generatedAt:signal?.generatedAt||new Date().toISOString(),signalId:signal?.signalId||null,signal:signal?.direction||"WAIT",direction:signal?.direction||"WAIT",setup:signal?.strategyName||"NONE",strategy:signal?.setupId||null,executable:!!signal,autoTrade:enabled,dryRun:!enabled,lots:LOT_SIZE,lot:LOT_SIZE,currentPrice:signal?.entry??null,levels:signal?{entry:signal.entry,stopLoss:signal.stopLoss,takeProfit:signal.takeProfit}:null,entry:signal?.entry??null,stopLoss:signal?.stopLoss??null,takeProfit:signal?.takeProfit??null,priceSource:"Pinpoint Engine confirmed 1M candle close",candleTime:signal?.candleTime||null,diagnostic:signal||null,executionAllowed:enabled&&!!signal,pendingSignals:liquidPendingSignals.size};
}
function reserveLiquidSignal(req,res){
 const requestedKey=String(req.body?.signalKey||req.body?.signalId||"").trim();
 if(!requestedKey)return res.status(400).json({success:false,reservation:{accepted:false,reason:"signalKey or signalId is required"}});
 if(!LIQUID_AUTO_TRADE)return res.json({success:true,reservation:{accepted:false,reason:"LIQUID_AUTO_TRADE is disabled",signalKey:requestedKey}});
 pruneLiquidSignals();
 const item=liquidPendingSignals.get(requestedKey);
 if(!item||liquidConsumedSignalIds.has(requestedKey))return res.json({success:true,reservation:{accepted:false,reason:"Signal is no longer pending or was already consumed",signalKey:requestedKey}});
 if(Date.now()-item.queuedAt>LIQUID_SIGNAL_TTL_MS){liquidPendingSignals.delete(requestedKey);return res.json({success:true,reservation:{accepted:false,reason:"Signal expired",signalKey:requestedKey}});}
 liquidPendingSignals.delete(requestedKey);
 liquidConsumedSignalIds.add(requestedKey);
 return res.json({success:true,reservation:{accepted:true,signalKey:requestedKey,signal:item.signal,lots:LOT_SIZE}});
}
function liquidExecutionAuth(req,res,next){
 const expected=HF_SECRET||process.env.EXECUTION_SECRET||"";
 const supplied=String(req.headers["x-hf-secret"]||req.headers["x-execution-secret"]||"");
 if(expected&&supplied!==expected)return res.status(401).json({success:false,error:"Unauthorized"});
 next();
}

const PE10=[
 {id:'PE01_ICT_LIQUIDITY_SWEEP_FVG',name:'PE01 — ICT Liquidity Sweep + FVG'},
 {id:'PE02_ICT_SILVER_BULLET',name:'PE02 — ICT Silver Bullet'},
 {id:'PE03_SMC_ORDER_BLOCK_LIQUIDITY_GRAB',name:'PE03 — SMC Order Block + Liquidity Grab'},
 {id:'PE04_TURTLE_SOUP',name:'PE04 — Turtle Soup Reversal'},
 {id:'PE05_AMD_POWER_OF_THREE',name:'PE05 — AMD / Power of Three'},
 {id:'PE06_ICT_UNICORN',name:'PE06 — ICT Unicorn Model'},
 {id:'PE07_BREAKER_BLOCK_FVG',name:'PE07 — Breaker Block + FVG'},
 {id:'PE08_SMT_DIVERGENCE',name:'PE08 — SMT Divergence'},
 {id:'PE09_JUDAS_SWING',name:'PE09 — Judas Swing'},
 {id:'PE10_INDUCEMENT_CHOCH',name:'PE10 — Inducement + CHoCH'}
];
// 200 new rule variants: 20 distinct strategy families x 10 parameter sets each.
const STRATEGY_FAMILIES = [
 {family:'EMA_CROSS',name:'EMA Trend Crossover',params:Array.from({length:10},(_,i)=>({fast:[5,6,7,8,9,10,11,12,13,14][i],slow:[30,35,40,45,50,55,60,65,70,75][i]}))},
 {family:'EMA_PULLBACK',name:'EMA Trend Pullback',params:Array.from({length:10},(_,i)=>({fast:[8,9,10,12,13,14,15,18,20,21][i],slow:[21,24,26,30,34,40,45,50,55,60][i]}))},
 {family:'DONCHIAN_BREAK',name:'Donchian Range Breakout',params:Array.from({length:10},(_,i)=>({period:[8,10,12,14,16,18,20,22,24,26][i],vol:[0,1,1.1,1.2,1.3][i%5]}))},
 {family:'BB_RSI_REVERT',name:'Bollinger RSI Mean Reversion',params:Array.from({length:10},(_,i)=>({period:[14,14,18,18,20,20,22,22,24,24][i],dev:[1.5,1.8,2,2.2,2.4][i%5],rsi:[20,22,24,26,28,30,32,34,36,38][i%10]}))},
 {family:'RSI_MOMENTUM',name:'RSI Momentum Continuation',params:Array.from({length:10},(_,i)=>({period:[5,6,7,8,9,10,11,12,13,14][i],threshold:[50,52,54,55,56,58,60,62,64,65][i]}))},
 {family:'MACD_MOMENTUM',name:'MACD Momentum Cross',params:Array.from({length:10},(_,i)=>({fast:[5,6,7,8,9,10,11,12,13,14][i],slow:[17,19,21,24,26,28,30,32,34,36][i]}))},
 {family:'ATR_BREAKOUT',name:'ATR Volatility Expansion Breakout',params:Array.from({length:10},(_,i)=>({period:[8,10,12,14,16,18,20,22,24,26][i],expansion:[1,1.05,1.1,1.15,1.2,1.25,1.3,1.35,1.4,1.45][i]}))},
 {family:'FIB_PULLBACK',name:'Fibonacci Trend Retracement',params:Array.from({length:10},(_,i)=>({level:[.382,.5,.618,.705,.786,.382,.5,.618,.705,.786][i],trend:[20,34,50,75,100,20,34,50,75,100][i]}))},
 {family:'SWING_REJECTION',name:'Swing Liquidity Wick Rejection',params:Array.from({length:10},(_,i)=>({period:[8,10,12,14,16,18,20,22,24,26][i],wick:[.35,.4,.45,.5,.55,.6,.65,.7,.42,.62][i]}))},
 {family:'INSIDE_BAR',name:'Inside Bar Compression Breakout',params:Array.from({length:10},(_,i)=>({atrMax:[.5,.6,.7,.8,.9,1,1.1,1.2,1.3,1.4][i],trend:[20,34,50,100,20,34,50,100,20,34][i],lookback:[5,6,7,8,9,5,6,7,8,9][i]}))},
 {family:'DMI_TREND',name:'Directional Movement Trend',params:Array.from({length:10},(_,i)=>({period:[7,9,10,12,14,16,18,20,24,28][i],strength:[12,14,16,18,20,22,24,26,28,30][i]}))},
 {family:'STOCHASTIC_REVERSAL',name:'Stochastic Reversal Cross',params:Array.from({length:10},(_,i)=>({period:[5,7,9,10,12,14,16,18,20,21][i],edge:[15,18,20,22,25,75,78,80,82,85][i]}))},
 {family:'CCI_REVERSAL',name:'Commodity Channel Index Reversal',params:Array.from({length:10},(_,i)=>({period:[8,10,12,14,16,18,20,24,28,32][i],edge:[80,90,100,110,120,130,140,150,160,180][i]}))},
 {family:'VWAP_RECLAIM',name:'Rolling VWAP Reclaim',params:Array.from({length:10},(_,i)=>({period:[12,15,18,20,24,30,36,42,48,60][i],buffer:[0,.05,.1,.15,.2,.25,.3,.35,.4,.5][i]}))},
 {family:'SUPERTREND_FLIP',name:'ATR Trend Flip',params:Array.from({length:10},(_,i)=>({period:[7,8,9,10,11,12,14,16,18,20][i],mult:[1.5,1.7,1.9,2,2.2,2.4,2.6,2.8,3,3.2][i]}))},
 {family:'KELTNER_BREAK',name:'Keltner Channel Breakout',params:Array.from({length:10},(_,i)=>({period:[10,12,14,16,18,20,22,24,28,30][i],mult:[1,1.1,1.2,1.3,1.4,1.5,1.6,1.7,1.8,2][i]}))},
 {family:'BB_SQUEEZE',name:'Bollinger Squeeze Expansion',params:Array.from({length:10},(_,i)=>({period:[12,14,16,18,20,22,24,26,28,30][i],width:[.018,.02,.022,.024,.026,.028,.03,.032,.034,.036][i]}))},
 {family:'RSI_DIVERGENCE',name:'RSI Swing Divergence',params:Array.from({length:10},(_,i)=>({period:[7,8,9,10,11,12,14,16,18,21][i],lookback:[8,10,12,14,16,18,20,22,24,28][i]}))},
 {family:'PIVOT_RETEST',name:'Confirmed Pivot Break Retest',params:Array.from({length:10},(_,i)=>({left:[2,2,3,3,4,4,5,5,6,6][i],right:[2,3,2,3,2,3,2,3,2,3][i]}))},
 {family:'RANGE_FADE',name:'Low Trend Strength Range Fade',params:Array.from({length:10},(_,i)=>({period:[12,14,16,18,20,22,24,28,32,36][i],strength:[18,20,22,24,26,28,30,32,34,36][i]}))}
];
const STRATEGY_LIBRARY=STRATEGY_FAMILIES.flatMap(f=>f.params.map((params,i)=>({id:`NEW_${f.family}_${String(i+1).padStart(2,'0')}`,name:`${f.name} ${String(i+1).padStart(2,'0')}`,family:f.family,params}))); 
const STRATEGY_IDS=STRATEGY_LIBRARY.map(x=>x.id);
for(const model of STRATEGY_LIBRARY)telegramEnabledByStrategy[model.id]=true;
for(const model of PE10)telegramEnabledByStrategy[model.id]=true;
for(const id of STRATEGY_IDS)telegramEnabledByStrategy[id]=true;
for(const p of PE10)telegramEnabledByStrategy[p.id]=true;
const VIP15=[
 {id:'VIP_01_LIQUIDITY_SWEEP_REVERSAL',name:'VIP 01 — Liquidity Sweep Reversal'},
 {id:'VIP_02_BOS_RETEST',name:'VIP 02 — Break of Structure Retest'},
 {id:'VIP_03_CHOCH_REVERSAL',name:'VIP 03 — CHoCH Reversal'},
 {id:'VIP_04_ORDER_BLOCK_REJECTION',name:'VIP 04 — Order Block Rejection'},
 {id:'VIP_05_FAIR_VALUE_GAP_RETRACE',name:'VIP 05 — Fair Value Gap Retrace'},
 {id:'VIP_06_GOLD_SILVER_SMT',name:'VIP 06 — Gold Silver SMT Confirmation'},
 {id:'VIP_07_BREAKOUT_RETEST',name:'VIP 07 — Breakout Retest'},
 {id:'VIP_08_TREND_PULLBACK',name:'VIP 08 — Trend Pullback'},
 {id:'VIP_09_SUPPLY_DEMAND_REJECTION',name:'VIP 09 — Supply Demand Rejection'},
 {id:'VIP_10_EQUAL_HIGH_LOW_SWEEP',name:'VIP 10 — Equal High Low Sweep'},
 {id:'VIP_11_VWAP_RECLAIM',name:'VIP 11 — VWAP Reclaim'},
 {id:'VIP_12_SESSION_HIGH_LOW_SWEEP',name:'VIP 12 — Session High Low Sweep'},
 {id:'VIP_13_DISPLACEMENT_FOLLOW_THROUGH',name:'VIP 13 — Displacement Follow Through'},
 {id:'VIP_14_PREMIUM_DISCOUNT_REVERSAL',name:'VIP 14 — Premium Discount Reversal'},
 {id:'VIP_15_MULTI_TIMEFRAME_CONFLUENCE',name:'VIP 15 — Multi Timeframe Confluence'}
];
for(const model of VIP15)telegramEnabledByStrategy[model.id]=true;
const VIP50_NAMES=['Wyckoff Spring Reversal', 'Wyckoff Upthrust Reversal', 'Sign of Strength Breakout', 'Sign of Weakness Breakdown', 'Change of Character Retest', 'Failed Breakout Acceptance Reversal', 'Failed Breakdown Acceptance Reversal', 'Swing Failure Pattern', 'Market Structure Staircase Continuation', 'Protected Swing Continuation', 'Three-Bar Reversal', 'Three-Bar Continuation', 'Morning Star Reversal', 'Evening Star Reversal', 'Bullish Engulfing at Structural Support', 'Bearish Engulfing at Structural Resistance', 'Piercing Line Reversal', 'Dark Cloud Cover Reversal', 'Three White Soldiers', 'Three Black Crows', 'Opening Range Breakout Retest', 'Opening Range Failed Breakout', 'Range Midpoint Rejection', 'Range Edge Acceptance Breakout', 'Range Edge Rejection Reversal', 'Multi-Touch Resistance Breakout', 'Multi-Touch Support Breakdown', 'Narrow Range Day Expansion', 'NR7 Breakout Retest', 'Mother-Bar Outside Breakout', 'Flag Pattern Continuation', 'Bear Flag Breakdown', 'Bull Pennant Breakout', 'Bear Pennant Breakdown', 'Rising Wedge Breakdown', 'Falling Wedge Breakout', 'Ascending Triangle Breakout', 'Descending Triangle Breakdown', 'Symmetrical Triangle Resolution', 'Trendline Break and Retest', 'Previous Day High Acceptance Breakout', 'Previous Day Low Acceptance Breakdown', 'Previous Day Close Reclaim', 'Previous Day Close Rejection', 'London Opening Range Breakout', 'New York Opening Range Breakout', 'London Session Trend Continuation', 'New York Session Trend Continuation', 'Session Handover Reversal', 'Volatility Shock Recovery'];
const VIP50=VIP50_NAMES.map((name,i)=>({id:`VIP50_${String(i+1).padStart(2,'0')}_${name.toUpperCase().replace(/[^A-Z0-9]+/g,'_').replace(/^_|_$/g,'')}`,name:`VIP50 ${String(i+1).padStart(2,'0')} — ${name}`}));
for(const model of VIP50)telegramEnabledByStrategy[model.id]=true;
let vipSilverCache={at:0,data:[]};

function num(v,d=null){const n=Number(v);return Number.isFinite(n)?n:d;}
function round(v,d=3){return Number.isFinite(v)?Math.round(v*10**d)/10**d:null;}
function last(a){return a?.length?a[a.length-1]:null;}
function istDateKey(value=new Date()){const parts=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Kolkata',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(value);const p=Object.fromEntries(parts.map(x=>[x.type,x.value]));return `${p.year}-${p.month}-${p.day}`;}
function auth(req,res,next){if(HF_SECRET&&String(req.headers['x-hf-secret']||'')!==HF_SECRET)return res.status(401).json({success:false,error:'Unauthorized'});next();}
function resultAuth(req){const expected=HF_SECRET||process.env.EXECUTION_SECRET||'';const supplied=String(req.headers['x-hf-secret']||req.headers['x-execution-secret']||'');return !expected||supplied===expected;}

function emaSeries(values,period){const out=Array(values.length).fill(null);if(values.length<period)return out;let s=0;for(let i=0;i<period;i++)s+=values[i];let e=s/period;out[period-1]=e;const k=2/(period+1);for(let i=period;i<values.length;i++){e=values[i]*k+e*(1-k);out[i]=e;}return out;}
function rsiSeries(values,period=14){const out=Array(values.length).fill(null);if(values.length<=period)return out;let gain=0,loss=0;for(let i=1;i<=period;i++){const d=values[i]-values[i-1];if(d>=0)gain+=d;else loss-=d;}gain/=period;loss/=period;out[period]=loss===0?100:100-100/(1+gain/loss);for(let i=period+1;i<values.length;i++){const d=values[i]-values[i-1],g=Math.max(d,0),l=Math.max(-d,0);gain=(gain*(period-1)+g)/period;loss=(loss*(period-1)+l)/period;out[i]=loss===0?100:100-100/(1+gain/loss);}return out;}
function atrSeries(candles,period=14){const out=Array(candles.length).fill(null);if(candles.length<period+1)return out;const tr=candles.map((c,i)=>i===0?c.high-c.low:Math.max(c.high-c.low,Math.abs(c.high-candles[i-1].close),Math.abs(c.low-candles[i-1].close)));let a=0;for(let i=1;i<=period;i++)a+=tr[i];a/=period;out[period]=a;for(let i=period+1;i<candles.length;i++){a=(a*(period-1)+tr[i])/period;out[i]=a;}return out;}
function normalize(values){return values.map(x=>({time:x.datetime||x.openTime,open:num(x.open),high:num(x.high),low:num(x.low),close:num(x.close),volume:num(x.volume)||num(x.tickVolume)})).filter(x=>x.time&&[x.open,x.high,x.low,x.close].every(Number.isFinite)).sort((a,b)=>new Date(a.time)-new Date(b.time));}
function intervalDurationMs(interval){if(interval==='1day')return 86400000;if(interval==='1h')return 3600000;if(interval==='15min')return 900000;if(interval==='5min')return 300000;if(interval==='1min')return 60000;throw new Error('Unsupported candle interval: '+interval);}
function isTwelveDataCreditError(error){return /credits were used|current limit|run out of api credits|daily limit|api credits/i.test(String(error?.message||error||''));}
function noteTwelveDataError(error){twelveDataLastError=String(error?.message||error||'Twelve Data unavailable');twelveDataCooldownUntil=Date.now()+(isTwelveDataCreditError(error)?86400000:60000);}
async function getBiquoteLiveGoldPrice(){const r=await fetch('https://biquote.io/api/XAUUSD?allowStale=false',{signal:AbortSignal.timeout(10000)});const j=await r.json();const price=Number(j?.mid),qt=new Date(j?.timestamp||'').getTime(),reported=j?.quoteAgeSeconds===null||j?.quoteAgeSeconds===undefined?NaN:Number(j.quoteAgeSeconds),age=Number.isFinite(reported)?reported:(Date.now()-qt)/1000;if(!r.ok||!Number.isFinite(price)||price<=0||j?.stale===true||!Number.isFinite(qt)||!Number.isFinite(age)||age<0||age>120||String(j?.marketState||'').toLowerCase()==='closed')throw new Error(j?.message||`Biquote live quote invalid/stale (${age}s)`);return{price,checkedAt:Date.now(),source:'Biquote live XAUUSD mid',quoteTime:new Date(qt).toISOString(),quoteAgeSeconds:round(age,1)};}
async function getTwelveDataLiveGoldPrice(){if(!TWELVE_DATA_API_KEY)throw new Error('TWELVE_DATA_API_KEY not configured');if(Date.now()<twelveDataCooldownUntil)throw new Error('Twelve Data cooldown: '+twelveDataLastError);const r=await fetch(`https://api.twelvedata.com/price?symbol=${encodeURIComponent(SYMBOL)}&apikey=${encodeURIComponent(TWELVE_DATA_API_KEY)}`,{signal:AbortSignal.timeout(10000)});const j=await r.json();const price=Number(j?.price);if(!r.ok||j.status==='error'||!Number.isFinite(price)||price<=0){const e=new Error(j?.message||'Twelve Data live price unavailable');noteTwelveDataError(e);throw e;}return{price,checkedAt:Date.now(),source:'Twelve Data XAU/USD',quoteAgeSeconds:0};}
async function getTiingoLiveGoldPrice(){
 if(!TIINGO_API_KEY)throw new Error('TIINGO_API_KEY not configured');
 if(tiingoQuoteCache&&Date.now()-tiingoQuoteCache.checkedAt<TIINGO_QUOTE_CACHE_MS)return{...tiingoQuoteCache,quoteAgeSeconds:round((Date.now()-new Date(tiingoQuoteCache.quoteTime).getTime())/1000,1)};
 const u=`https://api.tiingo.com/tiingo/fx/xauusd/top?token=${encodeURIComponent(TIINGO_API_KEY)}`;
 const r=await fetch(u,{signal:AbortSignal.timeout(12000)}),j=await r.json();
 const q=Array.isArray(j)?j[0]:j,price=Number(q?.midPrice),qt=new Date(q?.quoteTimestamp||'').getTime(),age=(Date.now()-qt)/1000;
 if(!r.ok||!Number.isFinite(price)||price<=0||!Number.isFinite(qt)||!Number.isFinite(age)||age<0||age>120)throw new Error(q?.detail||q?.message||`Tiingo XAUUSD quote invalid/stale (${age}s)`);
 tiingoQuoteCache={price,checkedAt:Date.now(),source:'Tiingo FX Interbank XAUUSD mid',quoteTime:new Date(qt).toISOString(),quoteAgeSeconds:round(age,1)};
 return tiingoQuoteCache;
}
async function getLiveGoldPrice(){if(liveGoldPriceCache&&Date.now()-liveGoldPriceCache.checkedAt<LIVE_PRICE_CACHE_MS)return liveGoldPriceCache;let biError,tdError;try{liveGoldPriceCache=await getBiquoteLiveGoldPrice();return liveGoldPriceCache;}catch(e){biError=e;}try{liveGoldPriceCache=await getTwelveDataLiveGoldPrice();return liveGoldPriceCache;}catch(e){tdError=e;}try{liveGoldPriceCache=await getTiingoLiveGoldPrice();return liveGoldPriceCache;}catch(e){tiingoLastError=e.message;throw new Error(`Live quote unavailable. Biquote: ${biError?.message}; Twelve Data: ${tdError?.message}; Tiingo: ${e.message}`);}}
async function validateCandleFeed(candles,interval,source){if(!Array.isArray(candles)||candles.length===0)throw new Error(`No closed ${interval} candles from ${source}`);const newest=last(candles),start=new Date(newest.time).getTime(),dur=intervalDurationMs(interval),closeTime=start+dur,now=Date.now();const maxStale=interval==='1min'?90000:dur*2+120000;if(!Number.isFinite(start)||closeTime>now+60000||now-closeTime>maxStale)throw new Error(`${source}: stale/invalid ${interval} candles; latest ${newest.time}`);if(interval==='5min'){const live=await getLiveGoldPrice(),dev=Math.abs(newest.close-live.price),allowed=Math.max(10,live.price*.0035);marketDataStatus={status:dev<=allowed?'VALID':'REJECTED',source,livePriceSource:live.source,candleCount:candles.length,lastCandleTime:newest.time,candleClose:newest.close,livePrice:live.price,deviation:round(dev,2),allowedDeviation:round(allowed,2),quoteAgeSeconds:live.quoteAgeSeconds,checkedAt:new Date().toISOString(),error:null};if(dev>allowed)throw new Error(`5M/live quote deviation ${dev.toFixed(2)} exceeds ${allowed.toFixed(2)}; signals blocked`);}return candles;}
async function getCandles(interval,outputsize=150){
 const key=`${interval}-${outputsize}`,cached=CACHE.get(key),ttl=candleCacheMs(interval);if(cached&&Date.now()-cached.t<ttl)return cached.d;
 const bi={'1day':'1d','1h':'1h','15min':'15m','5min':'5m','1min':'1m'}[interval],dur=intervalDurationMs(interval),requested=Math.min(Math.max(Number(outputsize)||1,1),1000),to=Date.now(),from=to-requested*dur;
 let biError=null;
 // Biquote is tried first to avoid exhausting the user's Twelve Data daily credits.
 try{const u=`https://biquote.io/api/XAUUSD/ohlc?interval=${bi}&limit=${requested}&from=${encodeURIComponent(new Date(from).toISOString())}&to=${encodeURIComponent(new Date(to).toISOString())}`;const r=await fetch(u,{signal:AbortSignal.timeout(15000)}),j=await r.json();if(!r.ok||!Array.isArray(j.bars))throw new Error(j.message||`Biquote ${interval} OHLC unavailable`);const d=j.bars.filter(x=>!x.isOpen).map(x=>({time:x.openTime,open:num(x.open),high:num(x.high),low:num(x.low),close:num(x.close),volume:num(x.volume)||num(x.tickVolume)})).filter(x=>x.time&&[x.open,x.high,x.low,x.close].every(Number.isFinite)).sort((a,b)=>new Date(a.time)-new Date(b.time)).slice(-requested);await validateCandleFeed(d,interval,'Biquote');CACHE.set(key,{t:Date.now(),d});return d;}catch(e){biError=e;}
 let tdError=null;
 if(TWELVE_DATA_API_KEY&&Date.now()>=twelveDataCooldownUntil){try{const twelveOutputsize=Math.min(Math.max(Number(outputsize)||1,1),5000);const u=`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(SYMBOL)}&interval=${encodeURIComponent(interval)}&outputsize=${twelveOutputsize}&apikey=${encodeURIComponent(TWELVE_DATA_API_KEY)}&format=JSON`;const r=await fetch(u,{signal:AbortSignal.timeout(15000)}),j=await r.json();if(!r.ok||j.status==='error'||!j.values)throw new Error(j.message||'Twelve Data time_series failed');const d=normalize(j.values).filter(c=>new Date(c.time).getTime()+dur<=Date.now());await validateCandleFeed(d,interval,'Twelve Data');CACHE.set(key,{t:Date.now(),d});return d;}catch(e){noteTwelveDataError(e);tdError=e.message;}}else{tdError=TWELVE_DATA_API_KEY?(twelveDataLastError||'Twelve Data cooldown'):'TWELVE_DATA_API_KEY not configured';}
 let tiingoError=null;
 if(TIINGO_API_KEY){
  const tc=TIINGO_CANDLE_CACHE.get(interval);
  if(tc&&Date.now()-tc.t<TIINGO_CANDLE_CACHE_MS&&tc.d.length>0){
   try{await validateCandleFeed(tc.d,interval,'Tiingo');CACHE.set(key,{t:Date.now(),d:tc.d});return tc.d.slice(-outputsize);}catch(e){tiingoError=e.message;}
  }
  try{
   const tiingoFreq={'1min':'1min','5min':'5min','15min':'15min','1h':'1hour'}[interval];
   if(!tiingoFreq)throw new Error(`Tiingo does not support requested interval ${interval}`);
   const count=Math.min(Math.max(Number(outputsize)||1,1),1000),startDate=new Date(Date.now()-count*dur).toISOString().slice(0,10);
   const u=`https://api.tiingo.com/tiingo/fx/xauusd/prices?startDate=${encodeURIComponent(startDate)}&resampleFreq=${tiingoFreq}&token=${encodeURIComponent(TIINGO_API_KEY)}`;
   const r=await fetch(u,{signal:AbortSignal.timeout(20000)}),j=await r.json();
   if(!r.ok||!Array.isArray(j))throw new Error(j?.detail||j?.message||`Tiingo FX candles HTTP ${r.status}`);
   const d=j.map(x=>({time:x.date,open:num(x.open),high:num(x.high),low:num(x.low),close:num(x.close),volume:num(x.volume)||0})).filter(x=>x.time&&[x.open,x.high,x.low,x.close].every(Number.isFinite)).sort((a,b)=>new Date(a.time)-new Date(b.time)).filter(c=>new Date(c.time).getTime()+dur<=Date.now()).slice(-count);
   await validateCandleFeed(d,interval,'Tiingo');TIINGO_CANDLE_CACHE.set(interval,{t:Date.now(),d});CACHE.set(key,{t:Date.now(),d});return d.slice(-outputsize);
  }catch(e){tiingoError=e.message;tiingoLastError=e.message;}
 }else{tiingoError='TIINGO_API_KEY not configured';}
 const tdMessage=tdError||twelveDataLastError||'Twelve Data unavailable';
 marketDataStatus={...marketDataStatus,status:'BLOCKED',checkedAt:new Date().toISOString(),error:`Biquote: ${biError?.message}; Twelve Data: ${tdMessage}; Tiingo: ${tiingoError}`};
 throw new Error(`Candle feed validation failed. Biquote: ${biError?.message}; Twelve Data: ${tdMessage}; Tiingo: ${tiingoError}`);
}
async function getExternalCandles(symbol,interval='1min',outputsize=150){
 const biSymbol=String(symbol).replace('/','').toUpperCase(),biInterval={'1min':'1m','5min':'5m','15min':'15m','1h':'1h'}[interval];
 try{const u=`https://biquote.io/api/${biSymbol}/ohlc?interval=${biInterval}&limit=${Math.min(outputsize,300)}`;const r=await fetch(u,{signal:AbortSignal.timeout(12000)}),j=await r.json();if(!r.ok||!Array.isArray(j.bars))throw new Error(j.message||`${biSymbol} Biquote candles unavailable`);const d=j.bars.filter(x=>!x.isOpen).map(x=>({time:x.openTime,open:num(x.open),high:num(x.high),low:num(x.low),close:num(x.close),volume:num(x.volume)||num(x.tickVolume)})).filter(x=>x.time&&[x.open,x.high,x.low,x.close].every(Number.isFinite)).sort((a,b)=>new Date(a.time)-new Date(b.time)).slice(-outputsize);if(d.length>=50)return d;}catch(biquoteError){console.warn('Biquote comparison feed unavailable:',biquoteError.message);}
 if(!TWELVE_DATA_API_KEY)throw new Error(`${symbol} comparison feed unavailable; Twelve Data fallback key not configured`);
 const u=`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&outputsize=${outputsize}&apikey=${encodeURIComponent(TWELVE_DATA_API_KEY)}&format=JSON`,r=await fetch(u,{signal:AbortSignal.timeout(12000)}),j=await r.json();if(!r.ok||j.status==='error'||!j.values)throw new Error(j.message||`${symbol} comparison candles unavailable`);const d=normalize(j.values).filter(c=>new Date(c.time).getTime()+intervalDurationMs(interval)<=Date.now());if(d.length<50)throw new Error(`Insufficient ${symbol} candles for SMT`);return d;
}
async function sendTelegram(message){if(!TELEGRAM_BOT_TOKEN||!TELEGRAM_CHAT_ID)return{sent:false,error:'Telegram credentials not configured'};try{const r=await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:TELEGRAM_CHAT_ID,text:'Rahul prop firm\n\n'+message})});const j=await r.json();if(!r.ok||!j.ok)throw new Error(j.description||'Telegram send failed');return{sent:true};}catch(e){return{sent:false,error:e.message};}}
async function postSheets(payload){if(!GOOGLE_SHEETS_WEBHOOK_URL)return{saved:false,reason:'GOOGLE_SHEETS_WEBHOOK_URL not configured'};try{const r=await fetch(GOOGLE_SHEETS_WEBHOOK_URL,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),signal:AbortSignal.timeout(15000)});const t=await r.text();let j=null;try{j=JSON.parse(t);}catch{}if(!r.ok||(j&&j.success===false))throw new Error(`Sheets webhook ${r.status}: ${t.slice(0,250)}`);return{saved:true,response:j};}catch(e){console.error('Google Sheets webhook error:',e.message);return{saved:false,error:e.message};}}
function signalTelegramText(s){return ['━━━━━━━━━━━━━━━━━━━━','🚨 XAUUSD PINPOINT ENTRY SIGNAL','━━━━━━━━━━━━━━━━━━━━',`Strategy: ${s.strategyName}`,`Type: ${s.group}`,`Direction: ${s.direction}`,`Entry: ${s.entry}`,`SL: ${s.stopLoss}`,`TP: ${s.takeProfit}`,`RR: 1:${s.rr}`,`Lot: ${LOT_SIZE.toFixed(2)}`,`Context: H1 + M15`, `Setup TF: ${s.setupTimeframe||'5M'}`, `Entry TF: ${s.entryTimeframe}`,`Candle Time: ${s.candleTimeIST}`,`Reason: ${s.reason}`,'━━━━━━━━━━━━━━━━━━━━'].join('\n');}
async function dispatchSignal(s){const key=s.signalId;if(!key)return;if(telegramEnabledByStrategy[s.setupId]!==false&&(!attemptedSignalAt.has(key)||Date.now()-attemptedSignalAt.get(key)>60000)){attemptedSignalAt.set(key,Date.now());if(!sentSignalIds.has(key)){const tg=await sendTelegram(signalTelegramText(s));if(tg.sent)sentSignalIds.add(key);else console.error('Telegram signal failed:',s.strategyName,tg.error);}}}

// Google Sheets is deliberately NOT notified when a strategy signal is generated.
// Only a closed trade reported by the Liquid Chart execution bridge is recorded.
const closedTrades=[],closedTradeIds=new Set();
async function addClosedTrade(body={}){const tradeId=String(body.tradeId||'').trim();if(!tradeId)throw new Error('tradeId required');if(closedTradeIds.has(tradeId))return{duplicate:true,tradeId};const result=String(body.result||'UNKNOWN').toUpperCase();if(!['WIN','LOSS','BE','UNKNOWN'].includes(result))throw new Error('result must be WIN, LOSS, BE, or UNKNOWN');const rec={tradeId,strategy:String(body.strategy||'Unknown Strategy'),category:String(body.category||'XAUUSD'),pattern:String(body.pattern||body.strategy||'Unknown'),direction:String(body.direction||body.side||'-'),result,pnl:num(body.pnl),lots:num(body.lots,LOT_SIZE),entry:num(body.entry),exit:num(body.exit),stopLoss:num(body.stopLoss??body.sl),takeProfit:num(body.takeProfit??body.tp),openedAt:body.openedAt||null,closedAt:body.closedAt||new Date().toISOString(),dateIST:istDateKey(new Date(body.closedAt||Date.now()))};closedTradeIds.add(tradeId);closedTrades.push(rec);await postSheets({eventType:'CLOSED_TRADE',...rec});return{duplicate:false,record:rec};}

function analyzeTrend(c){if(c.length<30)return{bias:'NEUTRAL',reason:'not enough candles'};const closes=c.map(x=>x.close),e20=last(emaSeries(closes,20)),e50=last(emaSeries(closes,50)),x=last(c);if(e20>e50&&x.close>e20)return{bias:'BUY',ema20:round(e20),ema50:round(e50),close:round(x.close)};if(e20<e50&&x.close<e20)return{bias:'SELL',ema20:round(e20),ema50:round(e50),close:round(x.close)};return{bias:'NEUTRAL',ema20:round(e20),ema50:round(e50),close:round(x.close)};}
async function getHigherTimeframeBias(){const [h1r,m15r]=await Promise.allSettled([getCandles('1h',30),getCandles('15min',60)]);const h1=h1r.status==='fulfilled'?h1r.value:[],m15=m15r.status==='fulfilled'?m15r.value:[],a=analyzeTrend(h1),b=analyzeTrend(m15);return{bias:a.bias===b.bias?a.bias:'NEUTRAL',h1:a,m15:b,candles:{h1,m15},historyBars:{h1:h1.length,m15:m15.length},dataErrors:{h1:h1r.status==='rejected'?h1r.reason?.message:null,m15:m15r.status==='rejected'?m15r.reason?.message:null},historyPolicy:'Requests: H1 30 and M15 60 closed candles; partial valid history is allowed; unavailable timeframe falls back to NEUTRAL.'};}
function resolveTarget(side,entry,sl,candles,rrFallback=2){const risk=Math.abs(entry-sl);if(!Number.isFinite(risk)||risk<=0)return{tp:null,rr:null,targetType:'INVALID_RISK'};const piv=mPivots(candles.slice(0,-1),3,3),targets=side==='BUY'?piv.highs.map(x=>x.p).filter(x=>x>entry).sort((a,b)=>a-b):piv.lows.map(x=>x.p).filter(x=>x<entry).sort((a,b)=>b-a);const nearest=targets.length?targets[0]:null;if(nearest===null)return{tp:null,rr:null,targetType:'NO_CONFIRMED_LIQUIDITY_TARGET'};const rawRR=Math.abs(nearest-entry)/risk;if(!Number.isFinite(rawRR)||rawRR<2)return{tp:null,rr:round(rawRR,2),targetType:'INSUFFICIENT_2R_SPACE',liquidityTarget:round(nearest)};return{tp:round(nearest),rr:round(rawRR,2),targetType:'CONFIRMED_LIQUIDITY_TARGET_RR_2_PLUS',liquidityTarget:round(nearest)};}
function resolveVIPTarget(side,entry,sl,candles){const t=resolveTarget(side,entry,sl,candles,2);if(!t?.tp||!Number.isFinite(t.rr)||t.rr<2)return null;return t;}
function makePELevels(side,entry,extreme,candles,rrFallback=2){const atr=mAtrLast(candles);if(!Number.isFinite(atr)||atr<=0)return null;const buffer=Math.max(atr*.15,.15);const sl=side==='BUY'?extreme-buffer:extreme+buffer;const risk=Math.abs(entry-sl);if(!Number.isFinite(risk)||risk<Math.max(atr*.2,.15)||risk>atr*5)return null;const target=resolveTarget(side,entry,sl,candles,rrFallback);if(!target.tp||target.rr<1.5)return null;return{entry:round(entry),stopLoss:round(sl),takeProfit:target.tp,rr:target.rr,risk:round(risk),targetType:target.targetType};}
function newYorkParts(date){const p=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hour:'2-digit',minute:'2-digit',hourCycle:'h23',weekday:'short'}).formatToParts(date);return Object.fromEntries(p.map(x=>[x.type,x.value]));}
function inSilverBulletWindow(date){const p=newYorkParts(date),m=Number(p.hour)*60+Number(p.minute);return(m>=180&&m<240)||(m>=600&&m<660)||(m>=840&&m<900);}
function utcHour(date){return new Date(date).getUTCHours();}
function latestFVG(c){if(c.length<3)return null;const a=c[c.length-3],x=c[c.length-1];if(x.low>a.high)return{side:'BUY',low:a.high,high:x.low};if(x.high<a.low)return{side:'SELL',low:x.high,high:a.low};return null;}
function findOppositeBlock(c,side,lookback=12){for(let i=c.length-3;i>=Math.max(0,c.length-lookback);i--){const z=c[i];if(side==='BUY'&&mBear(z))return{index:i,low:z.low,high:z.open,extreme:z.low};if(side==='SELL'&&mBull(z))return{index:i,low:z.open,high:z.high,extreme:z.high};}return null;}
function makePECandidate(id,side,c,extreme,reason,rr=2){const x=last(c),levels=makePELevels(side,x.close,extreme,c,rr);if(!levels)return null;return{setupId:id,strategyName:PE10.find(p=>p.id===id)?.name||id,group:'PE10 PINPOINT ENTRY',direction:side,...levels,entryTimeframe:'1M',candleTime:x.time,reason};}
function scanPE10Core(c,bias,sessionCandles=[]){const out=[],x=last(c),p=c[c.length-2],atr=mAtrLast(c);if(!x||!p||!atr)return out;const hist=c.slice(0,-1),recent=hist.slice(-30),priorHigh=mMax(recent.map(z=>z.high)),priorLow=mMin(recent.map(z=>z.low)),piv=mPivots(hist,2,2),swingHigh=last(piv.highs),swingLow=last(piv.lows),fvg=latestFVG(c);const bullSweep=x.low<priorLow&&x.close>priorLow,bearSweep=x.high>priorHigh&&x.close<priorHigh;const bullDisp=mBull(x)&&mBody(x)>=atr*.8&&x.close>=x.low+mRange(x)*.72,bearDisp=mBear(x)&&mBody(x)>=atr*.8&&x.close<=x.high-mRange(x)*.72;const bullChoch=!!(swingHigh&&x.close>swingHigh.p),bearChoch=!!(swingLow&&x.close<swingLow.p);
 const add=(id,side,extreme,reason,rr=2)=>{const s=makePECandidate(id,side,c,extreme,reason,rr);if(s)out.push(s);};
 // PE01: sweep of a recent external liquidity level, displacement and same-direction FVG.
 if(bullSweep&&bullDisp&&fvg?.side==='BUY')add('PE01_ICT_LIQUIDITY_SWEEP_FVG','BUY',Math.min(x.low,priorLow),'Sell-side liquidity swept, bullish displacement and bullish three-candle FVG');
 if(bearSweep&&bearDisp&&fvg?.side==='SELL')add('PE01_ICT_LIQUIDITY_SWEEP_FVG','SELL',Math.max(x.high,priorHigh),'Buy-side liquidity swept, bearish displacement and bearish three-candle FVG');
 // PE02: Silver Bullet window plus liquidity raid, displacement and FVG.
 if(inSilverBulletWindow(new Date(x.time))&&bullSweep&&bullDisp&&fvg?.side==='BUY')add('PE02_ICT_SILVER_BULLET','BUY',x.low,'New York Silver Bullet time window + sell-side raid + displacement + FVG');
 if(inSilverBulletWindow(new Date(x.time))&&bearSweep&&bearDisp&&fvg?.side==='SELL')add('PE02_ICT_SILVER_BULLET','SELL',x.high,'New York Silver Bullet time window + buy-side raid + displacement + FVG');
 // PE03: liquidity raid then displacement through a recent opposing candle block.
 if(bullSweep&&bullChoch){const ob=findOppositeBlock(hist,'BUY');if(ob&&x.close>ob.high)add('PE03_SMC_ORDER_BLOCK_LIQUIDITY_GRAB','BUY',Math.min(x.low,ob.extreme),'Sell-side grab followed by bullish CHoCH through last bearish order-block');}
 if(bearSweep&&bearChoch){const ob=findOppositeBlock(hist,'SELL');if(ob&&x.close<ob.low)add('PE03_SMC_ORDER_BLOCK_LIQUIDITY_GRAB','SELL',Math.max(x.high,ob.extreme),'Buy-side grab followed by bearish CHoCH through last bullish order-block');}
 // PE04: Turtle Soup — take a prior 20-bar extreme and close back inside.
 const hi20=mMax(hist.slice(-20).map(z=>z.high)),lo20=mMin(hist.slice(-20).map(z=>z.low));if(x.low<lo20&&x.close>lo20)add('PE04_TURTLE_SOUP','BUY',x.low,'False breakdown below prior 20-bar low, close reclaimed the range');if(x.high>hi20&&x.close<hi20)add('PE04_TURTLE_SOUP','SELL',x.high,'False breakout above prior 20-bar high, close reclaimed the range');
 // PE05: accumulation compression followed by session manipulation and reclaim.
 const asia=sessionCandles.filter(z=>{const h=utcHour(z.time);return h>=0&&h<6;});if(asia.length>=20){const ah=mMax(asia.map(z=>z.high)),al=mMin(asia.map(z=>z.low)),sessionAtr=mAtrLast(sessionCandles)||atr,range=ah-al;if(range<=sessionAtr*6&&utcHour(x.time)>=7&&utcHour(x.time)<=16){if(x.low<al&&x.close>al&&bullDisp)add('PE05_AMD_POWER_OF_THREE','BUY',x.low,'Asia accumulation range swept below during London/NY active hours, then bullish expansion reclaimed range');if(x.high>ah&&x.close<ah&&bearDisp)add('PE05_AMD_POWER_OF_THREE','SELL',x.high,'Asia accumulation range swept above during London/NY active hours, then bearish expansion reclaimed range');}}
 // PE06: Unicorn approximation — bullish/bearish breaker overlap with a fresh FVG.
 if(fvg){const ob=findOppositeBlock(hist,fvg.side);if(ob){const overlap=fvg.low<=ob.high&&fvg.high>=ob.low;if(overlap&&((fvg.side==='BUY'&&x.close>ob.high)||(fvg.side==='SELL'&&x.close<ob.low)))add('PE06_ICT_UNICORN',fvg.side,fvg.side==='BUY'?Math.min(x.low,ob.extreme):Math.max(x.high,ob.extreme),'Breaker/order-block zone overlaps fresh FVG and displacement confirms direction');}}
 // PE07: breaker retest — close through prior opposite block, then retest its boundary with FVG.
 if(fvg){const ob=findOppositeBlock(hist,fvg.side);if(ob){const retest=fvg.side==='BUY'?x.low<=ob.high+atr*.1&&x.close>ob.high:x.high>=ob.low-atr*.1&&x.close<ob.low;if(retest)add('PE07_BREAKER_BLOCK_FVG',fvg.side,fvg.side==='BUY'?Math.min(x.low,ob.extreme):Math.max(x.high,ob.extreme),'Broken order-block boundary retested and held with aligned FVG');}}
 // PE09: Judas swing proxy — first 30 minutes of London/NY session raids Asia range and reclaims.
 if(asia.length>=20){const ah=mMax(asia.map(z=>z.high)),al=mMin(asia.map(z=>z.low)),ld=newYorkParts(new Date(x.time)),nyMin=Number(ld.hour)*60+Number(ld.minute),lon=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/London',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(x.time)),lp=Object.fromEntries(lon.map(z=>[z.type,z.value])),lonMin=Number(lp.hour)*60+Number(lp.minute),london=(lonMin>=480&&lonMin<510),ny=(nyMin>=570&&nyMin<600);if((london||ny)&&x.low<al&&x.close>al)add('PE09_JUDAS_SWING','BUY',x.low,'London/NY opening Judas-swing sell-side raid of Asia low and reclaim');if((london||ny)&&x.high>ah&&x.close<ah)add('PE09_JUDAS_SWING','SELL',x.high,'London/NY opening Judas-swing buy-side raid of Asia high and rejection');}
 // PE10: inducement sweep followed by micro-structure CHoCH.
 const last5=hist.slice(-5);if(last5.length===5&&x.low<mMin(last5.map(z=>z.low))&&bullChoch&&mBull(x))add('PE10_INDUCEMENT_CHOCH','BUY',x.low,'Internal sell-side inducement swept, then bullish micro CHoCH');if(last5.length===5&&x.high>mMax(last5.map(z=>z.high))&&bearChoch&&mBear(x))add('PE10_INDUCEMENT_CHOCH','SELL',x.high,'Internal buy-side inducement swept, then bearish micro CHoCH');
 return out;}
async function scanSMT(c,bias){try{const silver=await getExternalCandles('XAG/USD','1min',150),silverByTime=new Map(silver.map(z=>[new Date(z.time).getTime(),z])),pairs=c.map(g=>({g,s:silverByTime.get(new Date(g.time).getTime())})).filter(z=>z.s);if(pairs.length<50)return[];const prior=pairs.slice(-21,-1),current=last(pairs),goldLow=mMin(prior.map(z=>z.g.low)),silverLow=mMin(prior.map(z=>z.s.low)),goldHigh=mMax(prior.map(z=>z.g.high)),silverHigh=mMax(prior.map(z=>z.s.high));let side=null,extreme=null,reason='';if(current.g.low<goldLow&&current.s.low>=silverLow){side='BUY';extreme=current.g.low;reason='Gold makes a lower low while XAG/USD does not confirm (bullish SMT divergence)';}if(current.g.high>goldHigh&&current.s.high<=silverHigh){side='SELL';extreme=current.g.high;reason='Gold makes a higher high while XAG/USD does not confirm (bearish SMT divergence)';}if(!side)return[];const aligned=pairs.map(z=>z.g);const candidate=makePECandidate('PE08_SMT_DIVERGENCE',side,aligned,extreme,reason,2.5);return candidate?[candidate]:[];}catch(e){return[];}}

function formatIST(value){const d=new Date(value);if(!Number.isFinite(d.getTime()))return String(value);return new Intl.DateTimeFormat('en-IN',{timeZone:'Asia/Kolkata',day:'2-digit',month:'2-digit',year:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(d)+' IST';}
function mBody(c){ return Math.abs(c.close-c.open); }
function mRange(c){ return Math.max(c.high-c.low,1e-9); }
function mUpper(c){ return c.high-Math.max(c.open,c.close); }
function mLower(c){ return Math.min(c.open,c.close)-c.low; }
function mBull(c){ return c.close>c.open; }
function mBear(c){ return c.close<c.open; }
function mMid(c){ return (c.open+c.close)/2; }
function mNear(a,b,t){ return Math.abs(a-b)<=t; }
function mMax(a){ return Math.max(...a); }
function mMin(a){ return Math.min(...a); }
function mEmaLast(c,period){ const x=emaSeries(c.map(z=>z.close),period); return last(x); }
function mRsiLast(c){ return last(rsiSeries(c.map(z=>z.close),14)); }
function mAtrLast(c){ return last(atrSeries(c,14)); }

function mPivots(c,left=3,right=3){
  const highs=[],lows=[];
  // A pivot is only usable after its right-side confirmation candles exist.
  for(let i=left;i<c.length-right;i++){
    let hi=true,lo=true;
    for(let j=i-left;j<=i+right;j++) if(j!==i){
      if(c[j].high>=c[i].high)hi=false;
      if(c[j].low<=c[i].low)lo=false;
    }
    if(hi)highs.push({i,p:c[i].high});
    if(lo)lows.push({i,p:c[i].low});
  }
  return {highs,lows};
}
function sma(values,n){if(values.length<n)return null;const a=values.slice(-n);return a.reduce((x,y)=>x+y,0)/n;}
function stddev(values,n){if(values.length<n)return null;const a=values.slice(-n),m=a.reduce((x,y)=>x+y,0)/n;return Math.sqrt(a.reduce((x,y)=>x+(y-m)**2,0)/n);}
function macdLine(values,fast,slow){const ef=emaSeries(values,fast),es=emaSeries(values,slow);return values.map((_,i)=>Number.isFinite(ef[i])&&Number.isFinite(es[i])?ef[i]-es[i]:null);}
function dmiSnapshot(c,period){const w=c.slice(-(period+1));if(w.length<period+1)return null;let tr=0,plus=0,minus=0;for(let i=1;i<w.length;i++){const a=w[i-1],b=w[i];tr+=Math.max(b.high-b.low,Math.abs(b.high-a.close),Math.abs(b.low-a.close));const up=b.high-a.high,down=a.low-b.low;if(up>down&&up>0)plus+=up;if(down>up&&down>0)minus+=down;}if(!tr)return null;const p=plus/tr*100,m=minus/tr*100;return{plus:p,minus:m,dx:(Math.abs(p-m)/Math.max(p+m,1e-9))*100};}
function stochSnapshot(c,period){if(c.length<period+3)return null;const calc=i=>{const w=c.slice(i-period+1,i+1),hi=mMax(w.map(z=>z.high)),lo=mMin(w.map(z=>z.low));return hi===lo?50:(c[i].close-lo)/(hi-lo)*100;};const n=c.length,k=calc(n-1),kp=calc(n-2),d=(k+calc(n-2)+calc(n-3))/3,dp=(kp+calc(n-3)+calc(n-4))/3;return{k,kp,d,dp};}
function cciSnapshot(c,period){if(c.length<period+1)return null;const tp=c.map(z=>(z.high+z.low+z.close)/3),w=tp.slice(-period),mean=w.reduce((a,b)=>a+b,0)/period,dev=w.reduce((a,b)=>a+Math.abs(b-mean),0)/period;return dev? (tp.at(-1)-mean)/(.015*dev):0;}
function rollingVwap(c,period){const w=c.slice(-period);let pv=0,v=0;for(const z of w){const vol=Math.max(0,z.volume||0);pv+=((z.high+z.low+z.close)/3)*(vol||1);v+=(vol||1);}return v?pv/v:null;}
function supertrendDirection(c,period,mult){const a=atrSeries(c,period);let dir=0,upper=0,lower=0,prevDir=0;for(let i=period;i<c.length;i++){const mid=(c[i].high+c[i].low)/2,bu=mid+mult*a[i],bl=mid-mult*a[i];if(i===period){upper=bu;lower=bl;dir=c[i].close>=mid?1:-1;}else{upper=c[i-1].close>upper?Math.min(bu,upper):bu;lower=c[i-1].close<lower?Math.max(bl,lower):bl;prevDir=dir;if(dir===1&&c[i].close<lower)dir=-1;else if(dir===-1&&c[i].close>upper)dir=1;} }return{dir,prevDir,upper,lower};}
function strategyLookbackBars(strategy){const q=strategy.params;switch(strategy.family){case 'EMA_CROSS':return q.slow+3;case 'EMA_PULLBACK':return Math.max(q.fast,q.slow)+3;case 'DONCHIAN_BREAK':case 'ATR_BREAKOUT':case 'SWING_REJECTION':case 'DMI_TREND':case 'RANGE_FADE':return q.period+3;case 'BB_RSI_REVERT':case 'RSI_MOMENTUM':case 'STOCHASTIC_REVERSAL':case 'CCI_REVERSAL':case 'VWAP_RECLAIM':case 'SUPERTREND_FLIP':case 'KELTNER_BREAK':return q.period+5;case 'MACD_MOMENTUM':return q.slow+3;case 'FIB_PULLBACK':return Math.max(q.trend,100)+3;case 'INSIDE_BAR':return Math.max(q.trend,100)+3;case 'BB_SQUEEZE':return q.period+28;case 'RSI_DIVERGENCE':return Math.max(q.lookback,q.period)+4;case 'PIVOT_RETEST':return q.left+q.right+25;default:return 80;}}
function evaluateNewStrategy(strategy,c){
 const n=c.length;if(n<strategyLookbackBars(strategy))return null;const x=c[n-1],p=c[n-2],prev=c.slice(0,-1),cl=c.map(z=>z.close),atr=mAtrLast(c);if(!atr||atr<=0)return null;
 const q=strategy.params;let side=null,reason='';
 const trendFast=mEmaLast(c,Math.min(q.trend||20,50)),trendSlow=mEmaLast(c,Math.max(q.trend||50,100));
 if(strategy.family==='EMA_CROSS'){
  const f=emaSeries(cl,q.fast),sl=emaSeries(cl,q.slow),a=f[n-2],b=sl[n-2],aa=f[n-1],bb=sl[n-1];
  if([a,b,aa,bb].every(Number.isFinite)&&a<=b&&aa>bb&&x.close>aa){side='BUY';reason=`EMA ${q.fast}/${q.slow} bullish close crossover`;}
  if([a,b,aa,bb].every(Number.isFinite)&&a>=b&&aa<bb&&x.close<aa){side='SELL';reason=`EMA ${q.fast}/${q.slow} bearish close crossover`;}
 } else if(strategy.family==='EMA_PULLBACK'){
  const f=mEmaLast(c,q.fast),slow=mEmaLast(c,q.slow);
  if(f>slow&&x.low<=f&&x.close>f&&mBull(x)){side='BUY';reason=`Uptrend EMA ${q.fast}/${q.slow}; pullback reclaimed fast EMA`;}
  if(f<slow&&x.high>=f&&x.close<f&&mBear(x)){side='SELL';reason=`Downtrend EMA ${q.fast}/${q.slow}; pullback rejected fast EMA`;}
 } else if(strategy.family==='DONCHIAN_BREAK'){
  const w=prev.slice(-q.period),hi=mMax(w.map(z=>z.high)),lo=mMin(w.map(z=>z.low)),vavg=sma(prev.map(z=>z.volume||0),20),vok=!q.vol||!vavg||vavg===0||(x.volume||0)>=vavg*q.vol;
  if(x.close>hi&&p.close<=hi&&vok){side='BUY';reason=`${q.period}-bar Donchian high close breakout; volume factor ${q.vol}`;}
  if(x.close<lo&&p.close>=lo&&vok){side='SELL';reason=`${q.period}-bar Donchian low close breakdown; volume factor ${q.vol}`;}
 } else if(strategy.family==='BB_RSI_REVERT'){
  const mid=sma(cl,q.period),sd=stddev(cl,q.period),r=last(rsiSeries(cl,q.period));if(mid!==null&&sd!==null&&Number.isFinite(r)){const upper=mid+q.dev*sd,lower=mid-q.dev*sd;
   if(p.close<mid-q.dev*sd&&x.close>lower&&r<q.rsi&&mBull(x)){side='BUY';reason=`Bollinger ${q.period}/${q.dev} lower-band reclaim with RSI ${r.toFixed(1)}`;}
   if(p.close>mid+q.dev*sd&&x.close<upper&&r>100-q.rsi&&mBear(x)){side='SELL';reason=`Bollinger ${q.period}/${q.dev} upper-band rejection with RSI ${r.toFixed(1)}`;}}
 } else if(strategy.family==='RSI_MOMENTUM'){
  const r=rsiSeries(cl,q.period),a=r[n-2],b=r[n-1];if(Number.isFinite(a)&&Number.isFinite(b)&&a<=q.threshold&&b>q.threshold&&mBull(x)){side='BUY';reason=`RSI ${q.period} crossed up through ${q.threshold}`;}if(Number.isFinite(a)&&Number.isFinite(b)&&a>=100-q.threshold&&b<100-q.threshold&&mBear(x)){side='SELL';reason=`RSI ${q.period} crossed down through ${100-q.threshold}`;}
 } else if(strategy.family==='MACD_MOMENTUM'){
  const line=macdLine(cl,q.fast,q.slow),sig=emaSeries(line.map(z=>Number.isFinite(z)?z:0),9),a=line[n-2]-sig[n-2],b=line[n-1]-sig[n-1];if(Number.isFinite(a)&&Number.isFinite(b)&&a<=0&&b>0){side='BUY';reason=`MACD ${q.fast}/${q.slow}/9 bullish signal-line cross`;}if(Number.isFinite(a)&&Number.isFinite(b)&&a>=0&&b<0){side='SELL';reason=`MACD ${q.fast}/${q.slow}/9 bearish signal-line cross`;}
 } else if(strategy.family==='ATR_BREAKOUT'){
  const w=prev.slice(-q.period),hi=mMax(w.map(z=>z.high)),lo=mMin(w.map(z=>z.low)),atrPrev=mAtrLast(prev);if(atrPrev&&atr>=atrPrev*q.expansion&&x.close>hi){side='BUY';reason=`ATR expansion ${q.expansion}x with ${q.period}-bar high breakout`;}if(atrPrev&&atr>=atrPrev*q.expansion&&x.close<lo){side='SELL';reason=`ATR expansion ${q.expansion}x with ${q.period}-bar low breakdown`;}
 } else if(strategy.family==='FIB_PULLBACK'){
  const w=prev.slice(-80),hi=mMax(w.map(z=>z.high)),lo=mMin(w.map(z=>z.low)),range=hi-lo,fast=mEmaLast(c,q.trend),slow=mEmaLast(c,Math.min(q.trend*2,200)),level=q.level;
  if(range>atr*3&&fast>slow){const fib=hi-range*level;if(x.low<=fib+atr*.12&&x.close>fib&&mBull(x)){side='BUY';reason=`Bull trend Fibonacci ${level} retracement rejection; EMA ${q.trend} bias`;}}
  if(range>atr*3&&fast<slow){const fib=lo+range*level;if(x.high>=fib-atr*.12&&x.close<fib&&mBear(x)){side='SELL';reason=`Bear trend Fibonacci ${level} retracement rejection; EMA ${q.trend} bias`;}}
 } else if(strategy.family==='SWING_REJECTION'){
  const w=prev.slice(-q.period),hi=mMax(w.map(z=>z.high)),lo=mMin(w.map(z=>z.low)),range=mRange(x);
  if(x.low<lo&&x.close>lo&&mLower(x)/range>=q.wick&&mBull(x)){side='BUY';reason=`${q.period}-bar sell-side sweep; lower wick ${(mLower(x)/range).toFixed(2)} reclaimed support`;}
  if(x.high>hi&&x.close<hi&&mUpper(x)/range>=q.wick&&mBear(x)){side='SELL';reason=`${q.period}-bar buy-side sweep; upper wick ${(mUpper(x)/range).toFixed(2)} rejected resistance`;}
 } else if(strategy.family==='INSIDE_BAR'){
  const mother=c[n-3],insideCandle=p,inside=insideCandle.high<mother.high&&insideCandle.low>mother.low,range=mRange(insideCandle),ema=mEmaLast(c,q.trend),emaSlow=mEmaLast(c,Math.min(q.trend*2,200));
  if(inside&&range<=atr*q.atrMax&&ema>emaSlow&&x.close>mother.high){side='BUY';reason=`Inside-bar compression (${q.lookback} setting), bullish EMA trend and mother-bar break`;}
  if(inside&&range<=atr*q.atrMax&&ema<emaSlow&&x.close<mother.low){side='SELL';reason=`Inside-bar compression (${q.lookback} setting), bearish EMA trend and mother-bar break`;}
 }
 else if(strategy.family==='DMI_TREND'){
  const d=dmiSnapshot(c,q.period);if(d&&d.dx>=q.strength&&d.plus>d.minus&&mBull(x)){side='BUY';reason=`DMI ${q.period} directional strength ${d.dx.toFixed(1)}; +DI leads -DI`; }if(d&&d.dx>=q.strength&&d.minus>d.plus&&mBear(x)){side='SELL';reason=`DMI ${q.period} directional strength ${d.dx.toFixed(1)}; -DI leads +DI`;}
 } else if(strategy.family==='STOCHASTIC_REVERSAL'){
  const st=stochSnapshot(c,q.period);if(st&&st.kp<=q.edge&&st.k>st.d&&st.kp<=st.dp&&mBull(x)){side='BUY';reason=`Stochastic ${q.period} bullish K/D cross from oversold zone ${q.edge}`;}if(st&&st.kp>=q.edge&&st.k<st.d&&st.kp>=st.dp&&mBear(x)){side='SELL';reason=`Stochastic ${q.period} bearish K/D cross from overbought zone ${q.edge}`;}
 } else if(strategy.family==='CCI_REVERSAL'){
  const cciPrev=cciSnapshot(c.slice(0,-1),q.period),cci=cciSnapshot(c,q.period);if(cciPrev!==null&&cciPrev<=-q.edge&&cci>-q.edge&&mBull(x)){side='BUY';reason=`CCI ${q.period} recovered above -${q.edge}`;}if(cciPrev!==null&&cciPrev>=q.edge&&cci<q.edge&&mBear(x)){side='SELL';reason=`CCI ${q.period} fell below +${q.edge}`;}
 } else if(strategy.family==='VWAP_RECLAIM'){
  const v=rollingVwap(prev,q.period);if(v!==null&&p.close<=v-atr*q.buffer&&x.close>v&&mBull(x)){side='BUY';reason=`Rolling VWAP ${q.period} reclaimed with ${q.buffer} ATR offset`; }if(v!==null&&p.close>=v+atr*q.buffer&&x.close<v&&mBear(x)){side='SELL';reason=`Rolling VWAP ${q.period} rejected with ${q.buffer} ATR offset`;}
 } else if(strategy.family==='SUPERTREND_FLIP'){
  const st=supertrendDirection(c,q.period,q.mult);if(st&&st.dir===1&&st.prevDir===-1){side='BUY';reason=`ATR trend flip bullish; period ${q.period}, multiplier ${q.mult}`;}if(st&&st.dir===-1&&st.prevDir===1){side='SELL';reason=`ATR trend flip bearish; period ${q.period}, multiplier ${q.mult}`;}
 } else if(strategy.family==='KELTNER_BREAK'){
  const mid=mEmaLast(c,q.period),prevMid=mEmaLast(prev,q.period),upper=mid+atr*q.mult,lower=mid-atr*q.mult;if(p.close<=prevMid+(mAtrLast(prev)||atr)*q.mult&&x.close>upper){side='BUY';reason=`Keltner ${q.period} upper channel close breakout (${q.mult} ATR)`;}if(p.close>=prevMid-(mAtrLast(prev)||atr)*q.mult&&x.close<lower){side='SELL';reason=`Keltner ${q.period} lower channel close breakdown (${q.mult} ATR)`;}
 } else if(strategy.family==='BB_SQUEEZE'){
  const mid=sma(cl,q.period),sd=stddev(cl,q.period),width=mid?2*2*sd/mid:null,oldWidths=[];for(let j=Math.max(q.period,cl.length-25);j<cl.length-1;j++){const sub=cl.slice(0,j+1),m=sma(sub,q.period),d=stddev(sub,q.period);if(m&&d)oldWidths.push(4*d/m);}const squeeze=width!==null&&width<q.width&&oldWidths.length>0&&width<Math.min(...oldWidths);const hi=mMax(prev.slice(-12).map(z=>z.high)),lo=mMin(prev.slice(-12).map(z=>z.low));if(squeeze&&x.close>hi){side='BUY';reason=`Bollinger squeeze width ${width.toFixed(4)} expanded into upside breakout`; }if(squeeze&&x.close<lo){side='SELL';reason=`Bollinger squeeze width ${width.toFixed(4)} expanded into downside breakout`;}
 } else if(strategy.family==='RSI_DIVERGENCE'){
  const w=prev.slice(-q.lookback),rsi=rsiSeries(cl,q.period);if(w.length>=q.lookback){const low1=mMin(w.slice(0,Math.floor(w.length/2)).map(z=>z.low)),low2=mMin(w.slice(Math.floor(w.length/2)).map(z=>z.low)),high1=mMax(w.slice(0,Math.floor(w.length/2)).map(z=>z.high)),high2=mMax(w.slice(Math.floor(w.length/2)).map(z=>z.high));const r1=rsi.slice(-(q.lookback+1),-Math.ceil(q.lookback/2)).filter(Number.isFinite),r2=rsi.slice(-Math.ceil(q.lookback/2)-1,-1).filter(Number.isFinite);if(low2<low1&&r1.length&&r2.length&&Math.min(...r2)>Math.min(...r1)&&mBull(x)){side='BUY';reason=`Bullish RSI ${q.period} divergence across ${q.lookback} bars`; }if(high2>high1&&r1.length&&r2.length&&Math.max(...r2)<Math.max(...r1)&&mBear(x)){side='SELL';reason=`Bearish RSI ${q.period} divergence across ${q.lookback} bars`;}}
 } else if(strategy.family==='PIVOT_RETEST'){
  const piv=mPivots(prev,q.left,q.right),h=last(piv.highs),l=last(piv.lows);if(h&&p.close>h.p&&x.low<=h.p+atr*.15&&x.close>h.p&&mBull(x)){side='BUY';reason=`Confirmed pivot high retest held (${q.left}/${q.right})`; }if(l&&p.close<l.p&&x.high>=l.p-atr*.15&&x.close<l.p&&mBear(x)){side='SELL';reason=`Confirmed pivot low retest rejected (${q.left}/${q.right})`;}
 } else if(strategy.family==='RANGE_FADE'){
  const d=dmiSnapshot(c,q.period),w=prev.slice(-q.period),hi=mMax(w.map(z=>z.high)),lo=mMin(w.map(z=>z.low));if(d&&d.dx<q.strength&&x.low<=lo+atr*.15&&x.close>lo&&mBull(x)&&mLower(x)>mBody(x)){side='BUY';reason=`Range-bound market (DMI strength ${d.dx.toFixed(1)}); support wick reclaim`; }if(d&&d.dx<q.strength&&x.high>=hi-atr*.15&&x.close<hi&&mBear(x)&&mUpper(x)>mBody(x)){side='SELL';reason=`Range-bound market (DMI strength ${d.dx.toFixed(1)}); resistance wick rejection`;}
 }
 return side?{side,reason,extreme:side==='BUY'?Math.min(x.low,p.low):Math.max(x.high,p.high),atr}:null;
}
async function scanPatternLibrary(bias,one,five){
 const setup=last(five),entryCandle=last(one);if(five.length<2||one.length<1||!setup||!entryCandle||new Date(entryCandle.time)<=new Date(setup.time))return[];
 const out=[];for(const strategy of STRATEGY_LIBRARY){const requiredBars=strategyLookbackBars(strategy);if(five.length<requiredBars)continue;const strategyCandles=five.slice(-requiredBars);const hit=evaluateNewStrategy(strategy,strategyCandles);if(!hit)continue;
  const confirmed=hit.side==='BUY'?entryCandle.close>setup.high:entryCandle.close<setup.low;if(!confirmed)continue;
  const entry=entryCandle.close,buffer=Math.max(hit.atr*.18,.15),sl=hit.side==='BUY'?hit.extreme-buffer:hit.extreme+buffer;
  if((hit.side==='BUY'&&sl>=entry)||(hit.side==='SELL'&&sl<=entry))continue;
  const target=resolveTarget(hit.side,entry,sl,one,2);if(!target.tp||target.rr<1.5)continue;
  out.push({setupId:strategy.id,strategyName:strategy.name,group:`NEW ${strategy.family}`,direction:hit.side,entry:round(entry),stopLoss:round(sl),takeProfit:target.tp,rr:target.rr,entryTimeframe:'1M',setupTimeframe:'5M',candleTime:entryCandle.time,reason:hit.reason+' | 1M close confirmed beyond completed 5M setup candle'});
 }
 return out;
}
// VIP 15: independent institutional-style setup models. Each requires a completed
// 5M setup candle AND a later completed 1M directional confirmation candle.
// Stops are beyond the structural invalidation point with a volatility buffer. No artificial minimum stop distance is imposed; every published trade must have a confirmed target of at least 2R, with no upper RR cap.
async function scanVIP15(biasData,one,five){
 if(!Array.isArray(one)||one.length<20||!Array.isArray(five)||five.length<55)return[];
 const x=last(five),hist=five.slice(0,-1),entryCandle=last(one),atr5=mAtrLast(five),atr1=mAtrLast(one);
 if(!x||!entryCandle||!Number.isFinite(atr5)||atr5<=0||!Number.isFinite(atr1)||atr1<=0)return[];
 const setupTime=new Date(x.time).getTime(),entryTime=new Date(entryCandle.time).getTime();
 // Avoid using a 1M candle that closed before the 5M setup candle was complete.
 if(!Number.isFinite(setupTime)||!Number.isFinite(entryTime)||entryTime<setupTime+4*60000)return[];
 const prior=hist.slice(-30),hi20=mMax(hist.slice(-20).map(z=>z.high)),lo20=mMin(hist.slice(-20).map(z=>z.low));
 const piv=mPivots(hist,2,2),ph=last(piv.highs),pl=last(piv.lows),ema20=mEmaLast(five,20),ema50=mEmaLast(five,50);
 const h1=biasData?.h1?.bias||'NEUTRAL',m15=biasData?.m15?.bias||'NEUTRAL',bias=biasData?.bias||'NEUTRAL';
 const bull=mBull(x),bear=mBear(x),range=mRange(x),body=mBody(x),fvg=latestFVG(five),out=[];
 const bullConfirm=mBull(entryCandle)&&entryCandle.close>x.close&&entryCandle.close>entryCandle.open+(mRange(entryCandle)*.15);
 const bearConfirm=mBear(entryCandle)&&entryCandle.close<x.close&&entryCandle.close<entryCandle.open-(mRange(entryCandle)*.15);
 const add=(id,side,extreme,reason,rr=2)=>{
  if((side==='BUY'&&!bullConfirm)||(side==='SELL'&&!bearConfirm))return;
  if(!Number.isFinite(extreme))return;
  const buffer=Math.max(atr5*.35,atr1*.5,.20);
  const sl=side==='BUY'?extreme-buffer:extreme+buffer,entry=entryCandle.close,risk=Math.abs(entry-sl);
  // Avoid both fragile micro-stops and excessively wide stops; invalid setups are WAIT.
  if(!Number.isFinite(risk)||risk<=0||risk>atr5*3.5)return;
  const target=resolveVIPTarget(side,entry,sl,five);
  if(!target?.tp||!Number.isFinite(target.rr)||target.rr<2)return;
  const meta=VIP15.find(z=>z.id===id);
  out.push({setupId:id,strategyName:meta?.name||id,group:'VIP 15 INSTITUTIONAL SETUPS',direction:side,entry:round(entry),stopLoss:round(sl),takeProfit:target.tp,rr:target.rr,risk:round(risk),targetType:target.targetType,entryTimeframe:'1M',setupTimeframe:'5M',candleTime:entryCandle.time,reason:reason+' | completed 5M setup + later 1M follow-through confirmation | structural SL + ATR buffer'});
 };
 // VIP 01 — sweep of external liquidity, reclaim, and reversal confirmation.
 if(x.low<lo20&&x.close>lo20&&bull&&mLower(x)>=body*.65)add('VIP_01_LIQUIDITY_SWEEP_REVERSAL','BUY',Math.min(x.low,lo20),'Prior 20-bar sell-side liquidity swept and reclaimed with rejection wick');
 if(x.high>hi20&&x.close<hi20&&bear&&mUpper(x)>=body*.65)add('VIP_01_LIQUIDITY_SWEEP_REVERSAL','SELL',Math.max(x.high,hi20),'Prior 20-bar buy-side liquidity swept and rejected with upper wick');
 // VIP 02 — confirmed structure break followed by a boundary retest.
 if(ph&&hist.length-ph.i>=2&&x.close>ph.p&&x.low<=ph.p+atr5*.20&&x.close>ph.p&&bull&&bias!=='SELL')add('VIP_02_BOS_RETEST','BUY',Math.min(x.low,ph.p-atr5*.05),'Confirmed swing-high BOS, retest held above broken resistance');
 if(pl&&hist.length-pl.i>=2&&x.close<pl.p&&x.high>=pl.p-atr5*.20&&x.close<pl.p&&bear&&bias!=='BUY')add('VIP_02_BOS_RETEST','SELL',Math.max(x.high,pl.p+atr5*.05),'Confirmed swing-low BOS, retest rejected below broken support');
 // VIP 03 — change of character after an opposing local move.
 const priorTrendUp=ema20>ema50,priorTrendDown=ema20<ema50;
 if(ph&&priorTrendDown&&x.close>ph.p&&bull&&body>=atr5*.45)add('VIP_03_CHOCH_REVERSAL','BUY',Math.min(x.low,pl?.p??x.low),'Bullish CHoCH breaks confirmed swing high after bearish EMA structure');
 if(pl&&priorTrendUp&&x.close<pl.p&&bear&&body>=atr5*.45)add('VIP_03_CHOCH_REVERSAL','SELL',Math.max(x.high,ph?.p??x.high),'Bearish CHoCH breaks confirmed swing low after bullish EMA structure');
 // VIP 04 — last opposing candle block retest and rejection.
 const obBuy=findOppositeBlock(hist,'BUY',16),obSell=findOppositeBlock(hist,'SELL',16);
 if(obBuy&&x.low<=obBuy.high+atr5*.15&&x.close>obBuy.high&&bull)add('VIP_04_ORDER_BLOCK_REJECTION','BUY',Math.min(x.low,obBuy.extreme),'Demand-side last bearish order block retested and reclaimed');
 if(obSell&&x.high>=obSell.low-atr5*.15&&x.close<obSell.low&&bear)add('VIP_04_ORDER_BLOCK_REJECTION','SELL',Math.max(x.high,obSell.extreme),'Supply-side last bullish order block retested and rejected');
 // VIP 05 — fresh FVG zone retrace with close back in intended direction.
 if(fvg?.side==='BUY'&&x.low<=fvg.high&&x.close>fvg.high&&bull)add('VIP_05_FAIR_VALUE_GAP_RETRACE','BUY',Math.min(x.low,fvg.low),'Bullish FVG retrace held and closed back above imbalance');
 if(fvg?.side==='SELL'&&x.high>=fvg.low&&x.close<fvg.low&&bear)add('VIP_05_FAIR_VALUE_GAP_RETRACE','SELL',Math.max(x.high,fvg.high),'Bearish FVG retrace rejected and closed back below imbalance');
 // VIP 06 — Gold must make a fresh extreme while Silver fails to confirm; then price confirms.
 try{if(Date.now()-vipSilverCache.at>60000||!vipSilverCache.data.length){vipSilverCache={at:Date.now(),data:await getExternalCandles('XAG/USD','5min',90)};}const silver=vipSilverCache.data,map=new Map(silver.map(z=>[new Date(z.time).getTime(),z])),pairs=five.map(g=>({g,s:map.get(new Date(g.time).getTime())})).filter(z=>z.s);if(pairs.length>=25){const q=pairs.slice(-21,-1),cur=last(pairs),glo=mMin(q.map(z=>z.g.low)),slo=mMin(q.map(z=>z.s.low)),ghi=mMax(q.map(z=>z.g.high)),shi=mMax(q.map(z=>z.s.high));if(cur.g.low<glo&&cur.s.low>=slo&&bull)add('VIP_06_GOLD_SILVER_SMT','BUY',x.low,'Gold swept a lower low while Silver held its low (bullish SMT)');if(cur.g.high>ghi&&cur.s.high<=shi&&bear)add('VIP_06_GOLD_SILVER_SMT','SELL',x.high,'Gold swept a higher high while Silver failed to confirm (bearish SMT)');}}catch{}
 // VIP 07 — breakout beyond a 20-bar boundary, then boundary retest.
 if(x.high>hi20&&x.low<=hi20+atr5*.18&&x.close>hi20&&bull&&bias!=='SELL')add('VIP_07_BREAKOUT_RETEST','BUY',Math.min(x.low,hi20-atr5*.05),'20-bar range breakout retested and held as support');
 if(x.low<lo20&&x.high>=lo20-atr5*.18&&x.close<lo20&&bear&&bias!=='BUY')add('VIP_07_BREAKOUT_RETEST','SELL',Math.max(x.high,lo20+atr5*.05),'20-bar range breakdown retested and held as resistance');
 // VIP 08 — EMA trend pullback, not an extended candle chase.
 if(ema20>ema50&&x.low<=ema20+atr5*.15&&x.close>ema20&&bull&&body<=atr5*1.5&&bias!=='SELL')add('VIP_08_TREND_PULLBACK','BUY',x.low,'Bull trend pullback to EMA20 reclaimed without an overextended setup candle');
 if(ema20<ema50&&x.high>=ema20-atr5*.15&&x.close<ema20&&bear&&body<=atr5*1.5&&bias!=='BUY')add('VIP_08_TREND_PULLBACK','SELL',x.high,'Bear trend pullback to EMA20 rejected without an overextended setup candle');
 // VIP 09 — rejection at established 30-bar supply/demand edge.
 const edge=hist.slice(-30),supply=mMax(edge.map(z=>z.high)),demand=mMin(edge.map(z=>z.low));
 if(x.low<=demand+atr5*.12&&x.close>demand+atr5*.20&&bull&&mLower(x)>body)add('VIP_09_SUPPLY_DEMAND_REJECTION','BUY',x.low,'Demand zone tested and rejected with lower-wick dominance');
 if(x.high>=supply-atr5*.12&&x.close<supply-atr5*.20&&bear&&mUpper(x)>body)add('VIP_09_SUPPLY_DEMAND_REJECTION','SELL',x.high,'Supply zone tested and rejected with upper-wick dominance');
 // VIP 10 — equal highs/lows raid (tolerance tied to volatility) and reclaim.
 const eqTol=Math.max(atr5*.12,.10),recentEq=hist.slice(-25),equalHighs=recentEq.filter(z=>Math.abs(z.high-hi20)<=eqTol).length,equalLows=recentEq.filter(z=>Math.abs(z.low-lo20)<=eqTol).length;
 if(equalLows>=2&&x.low<lo20&&x.close>lo20&&bull)add('VIP_10_EQUAL_HIGH_LOW_SWEEP','BUY',x.low,'Clustered equal lows swept and reclaimed (sell-side liquidity)');
 if(equalHighs>=2&&x.high>hi20&&x.close<hi20&&bear)add('VIP_10_EQUAL_HIGH_LOW_SWEEP','SELL',x.high,'Clustered equal highs swept and rejected (buy-side liquidity)');
 // VIP 11 — rolling VWAP reclaim/rejection with trend and close confirmation.
 const vwap=rollingVwap(hist,24);
 if(vwap!==null&&hist.at(-1).close<=vwap&&x.close>vwap&&bull&&ema20>=ema50)add('VIP_11_VWAP_RECLAIM','BUY',Math.min(x.low,vwap-atr5*.1),'Price reclaimed rolling VWAP in aligned bullish EMA structure');
 if(vwap!==null&&hist.at(-1).close>=vwap&&x.close<vwap&&bear&&ema20<=ema50)add('VIP_11_VWAP_RECLAIM','SELL',Math.max(x.high,vwap+atr5*.1),'Price lost rolling VWAP in aligned bearish EMA structure');
 // VIP 12 — Asia session high/low raid and reclaim (UTC session proxy).
 const asia=hist.filter(z=>utcHour(z.time)>=0&&utcHour(z.time)<6);
 if(asia.length>=12){const ah=mMax(asia.map(z=>z.high)),al=mMin(asia.map(z=>z.low)),h=utcHour(x.time);if(h>=7&&h<=17&&x.low<al&&x.close>al&&bull)add('VIP_12_SESSION_HIGH_LOW_SWEEP','BUY',x.low,'Active-session sweep of Asia low followed by reclaim');if(h>=7&&h<=17&&x.high>ah&&x.close<ah&&bear)add('VIP_12_SESSION_HIGH_LOW_SWEEP','SELL',x.high,'Active-session sweep of Asia high followed by rejection');}
 // VIP 13 — true displacement candle with range expansion and follow-through.
 const prevAtr=mAtrLast(hist);
 if(prevAtr&&body>=atr5*.9&&range>=prevAtr*1.25&&bull&&x.close>=x.low+range*.78&&bias!=='SELL')add('VIP_13_DISPLACEMENT_FOLLOW_THROUGH','BUY',x.low,'Bullish displacement: body expansion, strong close near high, follow-through required');
 if(prevAtr&&body>=atr5*.9&&range>=prevAtr*1.25&&bear&&x.close<=x.high-range*.78&&bias!=='BUY')add('VIP_13_DISPLACEMENT_FOLLOW_THROUGH','SELL',x.high,'Bearish displacement: body expansion, strong close near low, follow-through required');
 // VIP 14 — premium/discount half of a confirmed 50-bar dealing range.
 const dealing=hist.slice(-50),dh=mMax(dealing.map(z=>z.high)),dl=mMin(dealing.map(z=>z.low)),mid=(dh+dl)/2;
 if(x.low<=dl+(dh-dl)*.35&&x.close>mid&&bull&&mLower(x)>body*.5)add('VIP_14_PREMIUM_DISCOUNT_REVERSAL','BUY',x.low,'Discount-side sweep/reclaim with bullish close through dealing-range equilibrium');
 if(x.high>=dh-(dh-dl)*.35&&x.close<mid&&bear&&mUpper(x)>body*.5)add('VIP_14_PREMIUM_DISCOUNT_REVERSAL','SELL',x.high,'Premium-side sweep/rejection with bearish close through dealing-range equilibrium');
 // VIP 15 — strict H1 + M15 + 5M alignment, then 1M continuation close.
 if(h1==='BUY'&&m15==='BUY'&&bias==='BUY'&&ema20>ema50&&x.close>ema20&&bull&&body>=atr5*.35)add('VIP_15_MULTI_TIMEFRAME_CONFLUENCE','BUY',Math.min(x.low,ema20-atr5*.1),'H1, M15 and 5M bullish alignment with pullback/continuation structure');
 if(h1==='SELL'&&m15==='SELL'&&bias==='SELL'&&ema20<ema50&&x.close<ema20&&bear&&body>=atr5*.35)add('VIP_15_MULTI_TIMEFRAME_CONFLUENCE','SELL',Math.max(x.high,ema20+atr5*.1),'H1, M15 and 5M bearish alignment with pullback/continuation structure');
 return out;
}

// VIP50: fifty separate price-action / auction / session detectors (not parameter variants).
// All detections use the already-fetched XAUUSD candles only; no additional feed calls.
// Every setup is evaluated on a completed 5M candle and must be followed by a later
// completed 1M confirmation. Higher-timeframe context, structural invalidation and 2R target are mandatory.
async function scanVIP50(biasData,one,five){
 if(!Array.isArray(one)||one.length<25||!Array.isArray(five)||five.length<80)return[];
 const x=last(five),hist=five.slice(0,-1),p=last(hist),entryCandle=last(one),atr5=mAtrLast(five),atr1=mAtrLast(one);
 if(!x||!p||!entryCandle||!Number.isFinite(atr5)||atr5<=0||!Number.isFinite(atr1)||atr1<=0)return[];
 const setupTime=new Date(x.time).getTime(),entryTime=new Date(entryCandle.time).getTime();
 if(!Number.isFinite(setupTime)||!Number.isFinite(entryTime)||entryTime<setupTime+4*60000)return[];
 const body=mBody(x),range=mRange(x),bull=mBull(x),bear=mBear(x),ema20=mEmaLast(five,20),ema50=mEmaLast(five,50);
 const h1=biasData?.h1?.bias||'NEUTRAL',m15=biasData?.m15?.bias||'NEUTRAL';
 const bullConfirm=mBull(entryCandle)&&entryCandle.close>x.high&&entryCandle.close>entryCandle.open+mRange(entryCandle)*.20;
 const bearConfirm=mBear(entryCandle)&&entryCandle.close<x.low&&entryCandle.close<entryCandle.open-mRange(entryCandle)*.20;
 const out=[],detectors=[];
 const contextOK=(side,reversal=false)=>{
  const a=side==='BUY'?h1==='BUY':h1==='SELL',b=side==='BUY'?m15==='BUY':m15==='SELL';
  const oppositeA=side==='BUY'?h1==='SELL':h1==='BUY',oppositeB=side==='BUY'?m15==='SELL':m15==='BUY';
  if(reversal)return !(oppositeA&&oppositeB) && (a||b||h1==='NEUTRAL'||m15==='NEUTRAL');
  return (a||b)&&!oppositeA&&!oppositeB;
 };
 const emit=(i,side,extreme,reason,reversal=false)=>{
  if(!Number.isFinite(extreme)||!contextOK(side,reversal))return;
  if((side==='BUY'&&!bullConfirm)||(side==='SELL'&&!bearConfirm))return;
  // Reject late/chased 1M entries and weak 5M signal candles.
  if(Math.abs(entryCandle.close-x.close)>atr1*2.5)return;
  const closePos=side==='BUY'?(x.close-x.low)/range:(x.high-x.close)/range;
  if(closePos<.62||body<atr5*.22)return;
  const buffer=Math.max(atr5*.35,atr1*.5,.20),sl=side==='BUY'?extreme-buffer:extreme+buffer,entry=entryCandle.close,risk=Math.abs(entry-sl);
  if(!Number.isFinite(risk)||risk<=Math.max(.05,atr1*.15)||risk>atr5*3.5)return;
  const target=resolveVIPTarget(side,entry,sl,five);
  if(!target?.tp||!Number.isFinite(target.rr)||target.rr<2)return;
  const meta=VIP50[i];
  out.push({setupId:meta.id,strategyName:meta.name,group:'VIP50 HIGH CONFIRMATION',direction:side,entry:round(entry),stopLoss:round(sl),takeProfit:target.tp,rr:target.rr,risk:round(risk),targetType:target.targetType,entryTimeframe:'1M',setupTimeframe:'5M',candleTime:entryCandle.time,reason:reason+' | H1/M15 context + closed 5M setup + later 1M close confirmation | structural SL + ATR buffer'});
 };
 const w=(n)=>hist.slice(-n),hi=(a)=>mMax(a.map(z=>z.high)),lo=(a)=>mMin(a.map(z=>z.low));
 const piv=mPivots(hist,3,3),ph=last(piv.highs),pl=last(piv.lows),recent20=w(20),hi20=hi(recent20),lo20=lo(recent20);
 const prev10=w(10),prev20=w(20),prev30=w(30),prev40=w(40);
 const bullDisp=bull&&body>=atr5*.65&&(x.close-x.low)/range>=.72,bearDisp=bear&&body>=atr5*.65&&(x.high-x.close)/range>=.72;
 const localTrendUp=ema20>ema50,localTrendDown=ema20<ema50;
 // 01 Wyckoff spring: range excursion, reclaim and bullish displacement.
 detectors.push(()=>{const base=w(30),floor=lo(base),top=hi(base);if(x.low<floor-atr5*.08&&x.close>floor+atr5*.12&&bullDisp&&x.close<(floor+top)/2+atr5*2)emit(0,'BUY',x.low,'Wyckoff spring: range-floor penetration, reclaim and bullish displacement',true);});
 // 02 Wyckoff upthrust: distribution-range high raid and bearish displacement.
 detectors.push(()=>{const base=w(30),floor=lo(base),top=hi(base);if(x.high>top+atr5*.08&&x.close<top-atr5*.12&&bearDisp&&x.close>(floor+top)/2-atr5*2)emit(1,'SELL',x.high,'Wyckoff upthrust: range-ceiling failure and bearish displacement',true);});
 // 03 Sign of Strength: bullish break of established base after a low-volatility test.
 detectors.push(()=>{const base=w(24),top=hi(base),avg=base.reduce((a,z)=>a+mRange(z),0)/base.length;if(p.close<=top&&x.close>top&&bullDisp&&avg<atr5*1.25)emit(2,'BUY',Math.min(x.low,top),'Sign of Strength: base compression, close above range and displacement');});
 // 04 Sign of Weakness: bearish break of established distribution floor.
 detectors.push(()=>{const base=w(24),floor=lo(base),avg=base.reduce((a,z)=>a+mRange(z),0)/base.length;if(p.close>=floor&&x.close<floor&&bearDisp&&avg<atr5*1.25)emit(3,'SELL',Math.max(x.high,floor),'Sign of Weakness: distribution floor lost with bearish displacement');});
 // 05 CHoCH retest: confirmed swing break followed by a retest of the broken swing.
 detectors.push(()=>{if(ph&&hist.length-ph.i>=3&&p.close>ph.p&&x.low<=ph.p+atr5*.12&&x.close>ph.p&&bull)emit(4,'BUY',Math.min(x.low,ph.p-atr5*.05),'Bullish CHoCH swing break followed by defended retest');if(pl&&hist.length-pl.i>=3&&p.close<pl.p&&x.high>=pl.p-atr5*.12&&x.close<pl.p&&bear)emit(4,'SELL',Math.max(x.high,pl.p+atr5*.05),'Bearish CHoCH swing break followed by rejected retest');});
 // 06 Failed upside breakout accepted back inside the range.
 detectors.push(()=>{const base=w(26).slice(0,-1),top=hi(base),failed=p.high>top&&p.close<=top;if(failed&&x.close<top&&bear&&mUpper(x)>body*.45)emit(5,'SELL',x.high,'Failed upside auction returned below range ceiling',true);});
 // 07 Failed downside breakdown accepted back above range floor.
 detectors.push(()=>{const base=w(26).slice(0,-1),floor=lo(base),failed=p.low<floor&&p.close>=floor;if(failed&&x.close>floor&&bull&&mLower(x)>body*.45)emit(6,'BUY',x.low,'Failed downside auction reclaimed range floor',true);});
 // 08 Swing failure pattern against the last confirmed pivot.
 detectors.push(()=>{if(ph&&x.high>ph.p&&x.close<ph.p&&bear&&mUpper(x)>body*.55)emit(7,'SELL',x.high,'Confirmed swing-high failure: sweep, close back below pivot and rejection',true);if(pl&&x.low<pl.p&&x.close>pl.p&&bull&&mLower(x)>body*.55)emit(7,'BUY',x.low,'Confirmed swing-low failure: sweep, close back above pivot and rejection',true);});
 // 09 Staircase continuation: two confirmed higher lows / lower highs then range break.
 detectors.push(()=>{const a=w(36),q=mPivots(a,2,2),hs=q.highs.slice(-2),ls=q.lows.slice(-2);if(hs.length===2&&ls.length===2&&hs[1].p>hs[0].p&&ls[1].p>ls[0].p&&x.close>hs[1].p&&bullDisp)emit(8,'BUY',Math.min(x.low,ls[1].p),'Bullish staircase: higher highs/higher lows and expansion break');if(hs.length===2&&ls.length===2&&hs[1].p<hs[0].p&&ls[1].p<ls[0].p&&x.close<ls[1].p&&bearDisp)emit(8,'SELL',Math.max(x.high,hs[1].p),'Bearish staircase: lower highs/lower lows and expansion break');});
 // 10 Protected swing continuation: latest protected pivot survives a pullback.
 detectors.push(()=>{if(localTrendUp&&pl&&hist.length-pl.i<=12&&x.low>pl.p&&x.close>p.high&&bull)emit(9,'BUY',Math.min(x.low,pl.p),'Protected bullish swing held through pullback; continuation close');if(localTrendDown&&ph&&hist.length-ph.i<=12&&x.high<ph.p&&x.close<p.low&&bear)emit(9,'SELL',Math.max(x.high,ph.p),'Protected bearish swing held through pullback; continuation close');});
 // 11 Three-bar reversal at a confirmed outer range boundary.
 detectors.push(()=>{const a=hist.at(-2),b=hist.at(-1),edge=w(30);if(a&&b&&a.close<a.open&&b.close<=a.close&&x.close>b.high&&bull&&x.low<=lo(edge)+atr5*.35)emit(10,'BUY',Math.min(x.low,a.low,b.low),'Three-bar bullish reversal at established range support',true);if(a&&b&&a.close>a.open&&b.close>=a.close&&x.close<b.low&&bear&&x.high>=hi(edge)-atr5*.35)emit(10,'SELL',Math.max(x.high,a.high,b.high),'Three-bar bearish reversal at established range resistance',true);});
 // 12 Three-bar continuation after a shallow countertrend pullback.
 detectors.push(()=>{const a=hist.at(-2),b=hist.at(-1);if(a&&b&&localTrendUp&&a.close<a.open&&b.close>b.open&&x.close>b.high&&bullDisp)emit(11,'BUY',Math.min(a.low,b.low,x.low),'Three-bar bullish continuation after shallow pullback');if(a&&b&&localTrendDown&&a.close>a.open&&b.close<b.open&&x.close<b.low&&bearDisp)emit(11,'SELL',Math.max(a.high,b.high,x.high),'Three-bar bearish continuation after shallow pullback');});
 // 13 Morning-star style reversal with level and follow-through filters.
 detectors.push(()=>{const a=hist.at(-2),b=hist.at(-1);if(a&&b&&a.close<a.open&&mBody(b)<mBody(a)*.45&&bull&&x.close>(a.open+a.close)/2&&x.low<=lo(w(30))+atr5*.4)emit(12,'BUY',Math.min(a.low,b.low,x.low),'Morning-star recovery above first candle midpoint at support',true);});
 // 14 Evening-star style reversal with level and follow-through filters.
 detectors.push(()=>{const a=hist.at(-2),b=hist.at(-1);if(a&&b&&a.close>a.open&&mBody(b)<mBody(a)*.45&&bear&&x.close<(a.open+a.close)/2&&x.high>=hi(w(30))-atr5*.4)emit(13,'SELL',Math.max(a.high,b.high,x.high),'Evening-star failure below first candle midpoint at resistance',true);});
 // 15 Bullish engulfing only at a confirmed swing/support area.
 detectors.push(()=>{const a=p;if(a.close<a.open&&bull&&x.open<=a.close&&x.close>=a.open&&pl&&Math.abs(x.low-pl.p)<=atr5*.5)emit(14,'BUY',Math.min(x.low,pl.p),'Bullish engulfing at confirmed structural support',true);});
 // 16 Bearish engulfing only at a confirmed swing/resistance area.
 detectors.push(()=>{const a=p;if(a.close>a.open&&bear&&x.open>=a.close&&x.close<=a.open&&ph&&Math.abs(x.high-ph.p)<=atr5*.5)emit(15,'SELL',Math.max(x.high,ph.p),'Bearish engulfing at confirmed structural resistance',true);});
 // 17 Piercing line plus swing support and next-candle confirmation.
 detectors.push(()=>{const a=p;if(a.close<a.open&&bull&&x.open<a.low&&x.close>a.close+(a.open-a.close)*.5&&pl&&Math.abs(x.low-pl.p)<=atr5*.45)emit(16,'BUY',Math.min(x.low,pl.p),'Piercing-line reversal at confirmed support',true);});
 // 18 Dark cloud cover plus swing resistance and next-candle confirmation.
 detectors.push(()=>{const a=p;if(a.close>a.open&&bear&&x.open>a.high&&x.close<a.close+(a.open-a.close)*.5&&ph&&Math.abs(x.high-ph.p)<=atr5*.45)emit(17,'SELL',Math.max(x.high,ph.p),'Dark-cloud-cover reversal at confirmed resistance',true);});
 // 19 Three white soldiers with measured body progression and trend context.
 detectors.push(()=>{const a=hist.at(-2),b=hist.at(-1);if(a&&b&&mBull(a)&&mBull(b)&&bull&&mBody(a)>atr5*.35&&mBody(b)>atr5*.35&&body>atr5*.35&&x.close>b.close&&b.close>a.close&&localTrendUp)emit(18,'BUY',Math.min(a.low,b.low,x.low),'Three bullish expansion candles with rising closes and aligned trend');});
 // 20 Three black crows with measured body progression and trend context.
 detectors.push(()=>{const a=hist.at(-2),b=hist.at(-1);if(a&&b&&mBear(a)&&mBear(b)&&bear&&mBody(a)>atr5*.35&&mBody(b)>atr5*.35&&body>atr5*.35&&x.close<b.close&&b.close<a.close&&localTrendDown)emit(19,'SELL',Math.max(a.high,b.high,x.high),'Three bearish expansion candles with falling closes and aligned trend');});
 // Session helpers use exchange-local wall-clock time and the candles already in memory.
 const clock=(date,tz)=>{const q=new Intl.DateTimeFormat('en-CA',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(date));return Object.fromEntries(q.map(z=>[z.type,z.value]));};
 const rangeForSession=(tz,startMinute,duration)=>{const cur=clock(x.time,tz),day=`${cur.year}-${cur.month}-${cur.day}`,bars=hist.filter(z=>{const q=clock(z.time,tz);return `${q.year}-${q.month}-${q.day}`===day&&Number(q.hour)*60+Number(q.minute)>=startMinute&&Number(q.hour)*60+Number(q.minute)<startMinute+duration;});return bars.length>=3?{high:hi(bars),low:lo(bars),bars}:null;};
 // 21 Asia-opening range breakout/retest proxy (00:00-00:30 UTC).
 detectors.push(()=>{const r=rangeForSession('UTC',0,30);if(r&&x.close>r.high&&p.close<=r.high&&bullDisp)emit(20,'BUY',Math.min(x.low,r.high),'UTC opening range breakout and retest hold');if(r&&x.close<r.low&&p.close>=r.low&&bearDisp)emit(20,'SELL',Math.max(x.high,r.low),'UTC opening range breakdown and retest rejection');});
 // 22 Failed opening-range breakout: outside poke then close accepted back inside.
 detectors.push(()=>{const r=rangeForSession('UTC',0,30);if(r&&p.high>r.high&&p.close<=r.high&&x.close<r.high&&bear&&mUpper(x)>body*.45)emit(21,'SELL',x.high,'Failed UTC opening-range upside break returned inside range',true);if(r&&p.low<r.low&&p.close>=r.low&&x.close>r.low&&bull&&mLower(x)>body*.45)emit(21,'BUY',x.low,'Failed UTC opening-range downside break reclaimed range',true);});
 // 23 Range midpoint rejection in a verified low-trend-strength balance area.
 detectors.push(()=>{const r=w(32),top=hi(r),floor=lo(r),mid=(top+floor)/2,d=mRsiLast(five);if(top-floor>atr5*2.5&&top-floor<atr5*9&&x.low<=mid+atr5*.12&&x.close>mid+atr5*.2&&bull&&d>50)emit(22,'BUY',x.low,'Balanced range midpoint reclaimed with bullish momentum',true);if(top-floor>atr5*2.5&&top-floor<atr5*9&&x.high>=mid-atr5*.12&&x.close<mid-atr5*.2&&bear&&d<50)emit(22,'SELL',x.high,'Balanced range midpoint rejected with bearish momentum',true);});
 // 24 Range-edge acceptance: two consecutive closes outside the prior boundary.
 detectors.push(()=>{const r=w(26).slice(0,-1),top=hi(r),floor=lo(r);if(p.close>top&&x.close>top&&bullDisp)emit(23,'BUY',Math.min(x.low,top),'Two-close acceptance above established range edge');if(p.close<floor&&x.close<floor&&bearDisp)emit(23,'SELL',Math.max(x.high,floor),'Two-close acceptance below established range edge');});
 // 25 Range-edge rejection reversal, requiring wick rejection and return to value.
 detectors.push(()=>{const r=w(25),top=hi(r),floor=lo(r);if(x.high>=top-atr5*.1&&x.close<top-atr5*.2&&bear&&mUpper(x)>body*.65)emit(24,'SELL',x.high,'Range ceiling rejected with dominant upper wick',true);if(x.low<=floor+atr5*.1&&x.close>floor+atr5*.2&&bull&&mLower(x)>body*.65)emit(24,'BUY',x.low,'Range floor rejected with dominant lower wick',true);});
 // 26 Multi-touch resistance: three separated tests, then confirmed break.
 detectors.push(()=>{const r=w(40),top=hi(r),tol=atr5*.18,touches=r.filter((z,i)=>z.high>=top-tol&&z.high<=top+tol&&i>2&&i<r.length-2);if(touches.length>=3&&x.close>top&&bullDisp)emit(25,'BUY',Math.min(x.low,top),'Three separated resistance tests followed by displacement breakout');});
 // 27 Multi-touch support: three separated tests, then confirmed breakdown.
 detectors.push(()=>{const r=w(40),floor=lo(r),tol=atr5*.18,touches=r.filter((z,i)=>z.low<=floor+tol&&z.low>=floor-tol&&i>2&&i<r.length-2);if(touches.length>=3&&x.close<floor&&bearDisp)emit(26,'SELL',Math.max(x.high,floor),'Three separated support tests followed by displacement breakdown');});
 // 28 Narrow-range contraction then expansion beyond the full contraction box.
 detectors.push(()=>{const r=w(12),avg=r.reduce((a,z)=>a+mRange(z),0)/r.length,top=hi(r),floor=lo(r);if(avg<atr5*.62&&x.close>top&&bullDisp)emit(27,'BUY',Math.min(x.low,top),'Narrow-range volatility contraction expanded upward');if(avg<atr5*.62&&x.close<floor&&bearDisp)emit(27,'SELL',Math.max(x.high,floor),'Narrow-range volatility contraction expanded downward');});
 // 29 NR7: smallest of last seven completed ranges, then breakout and retest.
 detectors.push(()=>{const r=hist.slice(-8,-1),candidate=p,nr=Math.min(...r.map(mRange)),top=candidate.high,floor=candidate.low;if(r.length===7&&mRange(candidate)<nr&&x.close>top&&x.low<=top+atr5*.08&&bull)emit(28,'BUY',Math.min(x.low,floor),'NR7 mother-range breakout retested and held');if(r.length===7&&mRange(candidate)<nr&&x.close<floor&&x.high>=floor-atr5*.08&&bear)emit(28,'SELL',Math.max(x.high,top),'NR7 mother-range breakdown retested and rejected');});
 // 30 Mother-bar breakout: inside bar sequence resolves beyond mother range.
 detectors.push(()=>{const mother=hist.at(-3),inside=hist.at(-2),inside2=hist.at(-1);if(mother&&inside&&inside2&&inside.high<mother.high&&inside.low>mother.low&&inside2.high<mother.high&&inside2.low>mother.low&&x.close>mother.high&&bullDisp)emit(29,'BUY',Math.min(x.low,mother.low),'Two-bar compression inside mother candle resolved upward');if(mother&&inside&&inside2&&inside.high<mother.high&&inside.low>mother.low&&inside2.high<mother.high&&inside2.low>mother.low&&x.close<mother.low&&bearDisp)emit(29,'SELL',Math.max(x.high,mother.high),'Two-bar compression inside mother candle resolved downward');});
 // 31 Bull flag: impulse, compact countertrend channel, then breakout.
 detectors.push(()=>{const impulse=w(12).slice(0,5),flag=w(7).slice(0,6),rise=last(impulse).close-impulse[0].open,fh=hi(flag),fl=lo(flag);if(rise>atr5*2.2&&fh-fl<Math.abs(rise)*.55&&flag.at(-1).close<flag[0].close&&x.close>fh&&bullDisp)emit(30,'BUY',Math.min(fl,x.low),'Bull flag: measured impulse, contracting pullback and breakout');});
 // 32 Bear flag mirror.
 detectors.push(()=>{const impulse=w(12).slice(0,5),flag=w(7).slice(0,6),fall=impulse[0].open-last(impulse).close,fh=hi(flag),fl=lo(flag);if(fall>atr5*2.2&&fh-fl<Math.abs(fall)*.55&&flag.at(-1).close>flag[0].close&&x.close<fl&&bearDisp)emit(31,'SELL',Math.max(fh,x.high),'Bear flag: measured impulse, contracting pullback and breakdown');});
 // 33 Bull pennant: strong impulse plus converging highs/lows.
 detectors.push(()=>{const imp=w(15).slice(0,6),q=w(8),phs=mPivots(q,1,1).highs,pls=mPivots(q,1,1).lows;if(last(imp).close-imp[0].open>atr5*2.4&&phs.length>=2&&pls.length>=2&&phs.at(-1).p<phs[0].p&&pls.at(-1).p>pls[0].p&&x.close>hi(q)&&bullDisp)emit(32,'BUY',lo(q),'Bull pennant compression resolved with displacement');});
 // 34 Bear pennant mirror.
 detectors.push(()=>{const imp=w(15).slice(0,6),q=w(8),phs=mPivots(q,1,1).highs,pls=mPivots(q,1,1).lows;if(imp[0].open-last(imp).close>atr5*2.4&&phs.length>=2&&pls.length>=2&&phs.at(-1).p<phs[0].p&&pls.at(-1).p>pls[0].p&&x.close<lo(q)&&bearDisp)emit(33,'SELL',hi(q),'Bear pennant compression resolved with displacement');});
 // 35 Rising wedge breakdown: rising but converging swing structure.
 detectors.push(()=>{const q=w(35),a=mPivots(q,2,2),hs=a.highs.slice(-3),ls=a.lows.slice(-3);if(hs.length===3&&ls.length===3&&hs[2].p>hs[0].p&&ls[2].p>ls[0].p&&(hs[2].p-hs[0].p)<(ls[2].p-ls[0].p)*1.4&&x.close<ls[2].p&&bearDisp)emit(34,'SELL',Math.max(x.high,hs[2].p),'Rising wedge support trendline broken with bearish displacement');});
 // 36 Falling wedge breakout mirror.
 detectors.push(()=>{const q=w(35),a=mPivots(q,2,2),hs=a.highs.slice(-3),ls=a.lows.slice(-3);if(hs.length===3&&ls.length===3&&hs[2].p<hs[0].p&&ls[2].p<ls[0].p&&(ls[0].p-ls[2].p)<(hs[0].p-hs[2].p)*1.4&&x.close>hs[2].p&&bullDisp)emit(35,'BUY',Math.min(x.low,ls[2].p),'Falling wedge resistance trendline broken with bullish displacement');});
 // 37 Ascending triangle: flat highs with rising lows and breakout.
 detectors.push(()=>{const q=w(36),a=mPivots(q,2,2),hs=a.highs.slice(-3),ls=a.lows.slice(-3);if(hs.length===3&&ls.length===3&&Math.max(...hs.map(z=>z.p))-Math.min(...hs.map(z=>z.p))<=atr5*.35&&ls[2].p>ls[0].p&&x.close>Math.max(...hs.map(z=>z.p))&&bullDisp)emit(36,'BUY',Math.min(x.low,ls[2].p),'Ascending triangle: flat resistance, rising support and breakout');});
 // 38 Descending triangle mirror.
 detectors.push(()=>{const q=w(36),a=mPivots(q,2,2),hs=a.highs.slice(-3),ls=a.lows.slice(-3);if(hs.length===3&&ls.length===3&&Math.max(...ls.map(z=>z.p))-Math.min(...ls.map(z=>z.p))<=atr5*.35&&hs[2].p<hs[0].p&&x.close<Math.min(...ls.map(z=>z.p))&&bearDisp)emit(37,'SELL',Math.max(x.high,hs[2].p),'Descending triangle: flat support, falling resistance and breakdown');});
 // 39 Symmetrical triangle resolution: converging confirmed swing boundaries.
 detectors.push(()=>{const q=w(36),a=mPivots(q,2,2),hs=a.highs.slice(-3),ls=a.lows.slice(-3);if(hs.length===3&&ls.length===3&&hs[2].p<hs[0].p&&ls[2].p>ls[0].p){if(x.close>hs[2].p&&bullDisp)emit(38,'BUY',Math.min(x.low,ls[2].p),'Symmetrical triangle upper boundary break');if(x.close<ls[2].p&&bearDisp)emit(38,'SELL',Math.max(x.high,hs[2].p),'Symmetrical triangle lower boundary break');}});
 // 40 Trendline break/retest using three confirmed swing points.
 detectors.push(()=>{const q=w(45),a=mPivots(q,2,2),hs=a.highs.slice(-3),ls=a.lows.slice(-3);if(hs.length===3&&hs[2].p<hs[0].p&&p.close>hs[2].p&&x.close>hs[2].p&&bull&&x.low<=hs[2].p+atr5*.12)emit(39,'BUY',Math.min(x.low,hs[2].p-atr5*.05),'Descending swing trendline break and successful retest');if(ls.length===3&&ls[2].p>ls[0].p&&p.close<ls[2].p&&x.close<ls[2].p&&bear&&x.high>=ls[2].p-atr5*.12)emit(39,'SELL',Math.max(x.high,ls[2].p+atr5*.05),'Ascending swing trendline break and successful retest');});
 // Previous-day levels are derived from already-fetched H1 candles; require a full prior IST day.
 const h1bars=biasData?.candles?.h1||[],today=istDateKey(new Date(x.time)),priorDays=h1bars.filter(z=>istDateKey(new Date(z.time))!==today),priorDayKey=priorDays.length?istDateKey(new Date(priorDays.at(-1).time)):null,priorDay=priorDayKey?priorDays.filter(z=>istDateKey(new Date(z.time))===priorDayKey):[];
 const priorCoverage=priorDay.length>=20&&Number(clock(priorDay[0].time,'Asia/Kolkata').hour)<=2&&Number(clock(priorDay.at(-1).time,'Asia/Kolkata').hour)>=21;
 const pdh=priorCoverage?hi(priorDay):null,pdl=priorCoverage?lo(priorDay):null,pdc=priorCoverage?priorDay.at(-1).close:null;
 // 41 Previous-day high acceptance breakout.
 detectors.push(()=>{if(priorCoverage&&p.close<=pdh&&x.close>pdh&&bullDisp)emit(40,'BUY',Math.min(x.low,pdh),'Previous-day high accepted above with displacement');});
 // 42 Previous-day low acceptance breakdown.
 detectors.push(()=>{if(priorCoverage&&p.close>=pdl&&x.close<pdl&&bearDisp)emit(41,'SELL',Math.max(x.high,pdl),'Previous-day low accepted below with displacement');});
 // 43 Previous-day close reclaim.
 detectors.push(()=>{if(priorCoverage&&p.close<pdc&&x.close>pdc&&bull&&mLower(x)>body*.25)emit(42,'BUY',Math.min(x.low,pdc-atr5*.05),'Previous-day close reclaimed with bullish rejection');});
 // 44 Previous-day close rejection.
 detectors.push(()=>{if(priorCoverage&&p.close>pdc&&x.close<pdc&&bear&&mUpper(x)>body*.25)emit(43,'SELL',Math.max(x.high,pdc+atr5*.05),'Previous-day close rejected with bearish rejection');});
 // 45 London opening range breakout, 08:00-08:30 Europe/London local time.
 detectors.push(()=>{const r=rangeForSession('Europe/London',480,30);if(r&&p.close<=r.high&&x.close>r.high&&bullDisp)emit(44,'BUY',Math.min(x.low,r.high),'London 08:00 opening range breakout and acceptance');if(r&&p.close>=r.low&&x.close<r.low&&bearDisp)emit(44,'SELL',Math.max(x.high,r.low),'London 08:00 opening range breakdown and acceptance');});
 // 46 New York opening range breakout, 09:30-10:00 New York local time.
 detectors.push(()=>{const r=rangeForSession('America/New_York',570,30);if(r&&p.close<=r.high&&x.close>r.high&&bullDisp)emit(45,'BUY',Math.min(x.low,r.high),'New York 09:30 opening range breakout and acceptance');if(r&&p.close>=r.low&&x.close<r.low&&bearDisp)emit(45,'SELL',Math.max(x.high,r.low),'New York 09:30 opening range breakdown and acceptance');});
 // 47 London trend continuation only during the London active window.
 detectors.push(()=>{const t=clock(x.time,'Europe/London'),mins=Number(t.hour)*60+Number(t.minute);if(mins>=510&&mins<690&&h1==='BUY'&&m15==='BUY'&&localTrendUp&&x.low<=ema20+atr5*.12&&x.close>ema20&&bull)emit(46,'BUY',x.low,'London active-session pullback held above EMA20 with H1/M15 agreement');if(mins>=510&&mins<690&&h1==='SELL'&&m15==='SELL'&&localTrendDown&&x.high>=ema20-atr5*.12&&x.close<ema20&&bear)emit(46,'SELL',x.high,'London active-session pullback rejected below EMA20 with H1/M15 agreement');});
 // 48 New York trend continuation only during the New York active window.
 detectors.push(()=>{const t=clock(x.time,'America/New_York'),mins=Number(t.hour)*60+Number(t.minute);if(mins>=600&&mins<780&&h1==='BUY'&&m15==='BUY'&&localTrendUp&&x.low<=ema20+atr5*.12&&x.close>ema20&&bull)emit(47,'BUY',x.low,'New York active-session pullback held above EMA20 with H1/M15 agreement');if(mins>=600&&mins<780&&h1==='SELL'&&m15==='SELL'&&localTrendDown&&x.high>=ema20-atr5*.12&&x.close<ema20&&bear)emit(47,'SELL',x.high,'New York active-session pullback rejected below EMA20 with H1/M15 agreement');});
 // 49 Session handover: prior session extreme swept after transition and reclaimed.
 detectors.push(()=>{const prevDay=clock(p.time,'UTC'),curDay=clock(x.time,'UTC'),prevHour=Number(prevDay.hour),curHour=Number(curDay.hour);if(prevHour<8&&curHour>=8&&x.low<mMin(w(18).map(z=>z.low))&&x.close>mMin(w(18).map(z=>z.low))&&bull)emit(48,'BUY',x.low,'Session handover sell-side probe reclaimed at transition',true);if(prevHour<13&&curHour>=13&&x.high>mMax(w(18).map(z=>z.high))&&x.close<mMax(w(18).map(z=>z.high))&&bear)emit(48,'SELL',x.high,'Session handover buy-side probe rejected at transition',true);});
 // 50 Volatility shock recovery: extreme impulse fails, then price reclaims its midpoint.
 detectors.push(()=>{const shock=hist.at(-1),shockRange=mRange(shock),shockBody=mBody(shock),mid=mMid(shock);if(shockRange>=atr5*1.8&&shockBody>=atr5*1.2&&shock.close<shock.open&&x.close>mid&&bull&&x.close>shock.high-atr5*.35)emit(49,'BUY',Math.min(shock.low,x.low),'Bearish volatility shock failed; price reclaimed shock midpoint and upper range',true);if(shockRange>=atr5*1.8&&shockBody>=atr5*1.2&&shock.close>shock.open&&x.close<mid&&bear&&x.close<shock.low+atr5*.35)emit(49,'SELL',Math.max(shock.high,x.high),'Bullish volatility shock failed; price lost shock midpoint and lower range',true);});
 if(detectors.length!==50)throw new Error(`VIP50 detector registration error: ${detectors.length}/50`);
 for(const detect of detectors){try{detect();}catch(error){console.error('VIP50 detector skipped:',error?.message||error);}}
 return out;
}

async function scanEngine(){const [biasData,onerm,fiverm]=await Promise.all([getHigherTimeframeBias(),getCandles('1min',60).then(data=>({data,error:null})).catch(error=>({data:[],error:error.message})),getCandles('5min',150).then(data=>({data,error:null})).catch(error=>({data:[],error:error.message}))]);const one=onerm.data,five=fiverm.data,bias=biasData.bias;if(fiverm.error&&/stale\/invalid|deviation|Live quote unavailable|quote invalid\/stale|market closed|price mismatch/i.test(fiverm.error))throw new Error('5M market-data safety check failed; signal scan blocked: '+fiverm.error);let pe=one.length>=31?scanPE10Core(one,bias,five):[],library=[];if(one.length>=50)pe.push(...await scanSMT(one,bias));library=await scanPatternLibrary(bias,one,five);const vip=await scanVIP15(biasData,one,five);const vip50=await scanVIP50(biasData,one,five);const all=[...pe,...library,...vip,...vip50],dedup=new Set(),signals=[];for(const s of all){if(!Number.isFinite(Number(s.rr))||Number(s.rr)<2)continue;const signalId=[s.setupId,s.direction,s.candleTime,round(s.entry,3)].join('|');if(dedup.has(signalId))continue;dedup.add(signalId);signals.push({...s,signalId,instrument:OUTPUT_SYMBOL,lots:LOT_SIZE,contextTimeframes:['1H','15M'],entryTimeframe:'1M',generatedAt:new Date().toISOString(),candleTimeIST:formatIST(s.candleTime),higherTimeframeBias:bias,higherTimeframeAnalysis:biasData,executable:true});}lastEngineScan={generatedAt:new Date().toISOString(),bias,biasData,dataAvailability:{oneMinute:one.length,fiveMinute:five.length,hourly:biasData.historyBars.h1,fifteenMinute:biasData.historyBars.m15,oneMinuteError:onerm.error,fiveMinuteError:fiverm.error},signalCount:signals.length,signals};lastEngineError=null;publishLiquidSignals(signals);for(const s of signals)await dispatchSignal(s);return lastEngineScan;}
let scanBusy=false;async function periodicScan(){if(scanBusy)return;scanBusy=true;try{const r=await scanEngine();console.log('Pinpoint Engine scan:',r.signalCount,'signals; bias:',r.bias);}catch(e){lastEngineError=e.message;console.error('Pinpoint Engine scan error:',e.message);}finally{scanBusy=false;}}

async function getDailyClosedTrades(dateKey=istDateKey()){if(GOOGLE_SHEETS_WEBHOOK_URL&&GOOGLE_SHEETS_READ_KEY){try{const u=new URL(GOOGLE_SHEETS_WEBHOOK_URL);u.searchParams.set('action','report');u.searchParams.set('date',dateKey);u.searchParams.set('key',GOOGLE_SHEETS_READ_KEY);const r=await fetch(u.toString(),{signal:AbortSignal.timeout(15000)}),j=await r.json();if(r.ok&&j.success===true&&Array.isArray(j.trades))return j.trades;}catch(e){console.error('Google Sheets daily read error:',e.message);}}return closedTrades.filter(x=>x.dateIST===dateKey);}
async function sendDailyReport(dateKey=istDateKey()){
 const rows=await getDailyClosedTrades(dateKey),wins=rows.filter(x=>x.result==='WIN').length,losses=rows.filter(x=>x.result==='LOSS').length,be=rows.filter(x=>x.result==='BE').length,net=rows.reduce((a,x)=>a+(Number(x.pnl??x.profitLoss)||0),0);
 const lines=['📊 XAUUSD PINPOINT ENGINE REPORT',`Date: ${dateKey} IST`,`Closed trades: ${rows.length} | W ${wins} | L ${losses} | BE ${be}`,`Win rate: ${wins+losses?round(wins/(wins+losses)*100,2)+'%':'N/A'}`,`Net P/L: ${round(net,2)}`,'BY STRATEGY'];
 const groups=new Map();for(const r of rows){if(!groups.has(r.strategy))groups.set(r.strategy,[]);groups.get(r.strategy).push(r);}for(const [name,g] of groups){const w=g.filter(x=>x.result==='WIN').length,l=g.filter(x=>x.result==='LOSS').length,p=g.reduce((a,x)=>a+(x.pnl||0),0);lines.push(`${name}: ${g.length} trades | W${w}/L${l} | Net ${round(p,2)}`);}await sendTelegram(lines.join('\n'));
}
async function pollTelegramCommands(){
 if(!TELEGRAM_BOT_TOKEN||!TELEGRAM_CHAT_ID||pollTelegramCommands.busy)return;
 pollTelegramCommands.busy=true;
 try{
  const u=`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?offset=${pollTelegramCommands.offset||0}&timeout=0`;
  const r=await fetch(u,{signal:AbortSignal.timeout(10000)}),j=await r.json();
  if(!r.ok||!j.ok||!Array.isArray(j.result))return;
  const legacy210=[...STRATEGY_LIBRARY,...PE10].map(x=>x.id);
  const higherConfirm=VIP15.map(x=>x.id);
  const vip50Ids=VIP50.map(x=>x.id);
  const setGroup=(ids,enabled)=>{for(const id of ids)telegramEnabledByStrategy[id]=enabled;};
  const countGroup=ids=>ids.filter(id=>telegramEnabledByStrategy[id]===true).length;
  for(const up of j.result){
   pollTelegramCommands.offset=Math.max(pollTelegramCommands.offset||0,Number(up.update_id)+1);
   const m=up.message;
   if(!m?.text||String(m.chat?.id)!==String(TELEGRAM_CHAT_ID))continue;
   const cmd=m.text.trim().split(/\s+/)[0].toLowerCase().split('@')[0];
   if(cmd==='/rahulreport'){
    await sendDailyReport(istDateKey());
   }else if(cmd==='/stop_all'){
    for(const k of Object.keys(telegramEnabledByStrategy))telegramEnabledByStrategy[k]=false;
    await sendTelegram('All strategy Telegram signals OFF (210 + Higher Confirm 15 + VIP50 50)');
   }else if(cmd==='/start_all'){
    for(const k of Object.keys(telegramEnabledByStrategy))telegramEnabledByStrategy[k]=true;
    await sendTelegram('All strategy Telegram signals ON (210 + Higher Confirm 15 + VIP50 50)');
   }else if(cmd==='/stop_210'){
    setGroup(legacy210,false);await sendTelegram('210 strategies Telegram signals OFF (200 + PE10). Higher Confirm 15 + VIP50 50 unchanged.');
   }else if(cmd==='/start_210'){
    setGroup(legacy210,true);await sendTelegram('210 strategies Telegram signals ON (200 + PE10). Higher Confirm 15 + VIP50 50 unchanged.');
   }else if(cmd==='/stop_higher'){
    setGroup(higherConfirm,false);await sendTelegram('Higher Confirm VIP15 Telegram signals OFF. 210 strategies and VIP50 unchanged.');
   }else if(cmd==='/start_higher'){
    setGroup(higherConfirm,true);await sendTelegram('Higher Confirm VIP15 Telegram signals ON. 210 strategies and VIP50 unchanged.');
   }else if(cmd==='/stop_vip50'){
    setGroup(vip50Ids,false);await sendTelegram('VIP50 Telegram signals OFF. Existing 210 + VIP15 unchanged.');
   }else if(cmd==='/start_vip50'){
    setGroup(vip50Ids,true);await sendTelegram('VIP50 Telegram signals ON. Existing 210 + VIP15 unchanged.');
   }else if(cmd==='/status_vip50'){
    await sendTelegram(`VIP50 Status: ${countGroup(vip50Ids)}/50 ON`);
   }else if(cmd==='/status_all'){
    const total=Object.keys(telegramEnabledByStrategy).length,on=Object.values(telegramEnabledByStrategy).filter(Boolean).length;
    await sendTelegram(`Telegram Status\n210 Strategies: ${countGroup(legacy210)}/210 ON\nHigher Confirm VIP15: ${countGroup(higherConfirm)}/15 ON\nVIP50: ${countGroup(vip50Ids)}/50 ON\nTotal: ${on}/${total} ON\nFixed lot: ${LOT_SIZE}`);
   }
  }
 }catch(e){console.error('Telegram command poll error:',e.message);}
 finally{pollTelegramCommands.busy=false;}
}
function scheduleDailyReport(){const now=Date.now(),ist=new Date(now+330*60000),hour=ist.getUTCHours(),targetHour=hour<22?22:0;let targetLocal=Date.UTC(ist.getUTCFullYear(),ist.getUTCMonth(),ist.getUTCDate(),targetHour,0,0);if(targetHour===0)targetLocal+=86400000;const delay=Math.max(1000,targetLocal-330*60000-now);setTimeout(async()=>{try{const reportDate=targetHour===0?new Date(Date.now()-330*60000-86400000):new Date();await sendDailyReport(istDateKey(reportDate));}catch(e){console.error('Daily report error:',e.message);}scheduleDailyReport();},delay);}


router.get('/status',(req,res)=>res.json({success:true,status:'ok',service:'XAUUSD Pinpoint Entry Engine',uptimeSeconds:Math.floor(process.uptime()),timestamp:new Date().toISOString(),telegramConfigured:!!(TELEGRAM_BOT_TOKEN&&TELEGRAM_CHAT_ID),googleSheetsWebhookConfigured:!!GOOGLE_SHEETS_WEBHOOK_URL,googleSheetsReadConfigured:!!GOOGLE_SHEETS_READ_KEY,lotSize:LOT_SIZE,strategyCount:STRATEGY_LIBRARY.length,pe10Count:PE10.length,vip15Count:VIP15.length,vip50Count:VIP50.length,totalModels:STRATEGY_LIBRARY.length+PE10.length+VIP15.length+VIP50.length,smtDataAvailable:true,smtDataSource:'Biquote XAGUSD with Twelve Data fallback',marketPriceValidation:marketDataStatus,lastScan:lastEngineScan?.generatedAt||null,lastError:lastEngineError}));
router.get('/health',(req,res)=>res.json({success:true,status:'ok',service:'XAUUSD Pinpoint Entry Engine',lastError:lastEngineError}));
router.get('/',(req,res)=>res.json({success:true,service:'XAUUSD Pinpoint Entry Engine',symbol:OUTPUT_SYMBOL,lotSize:LOT_SIZE,contextTimeframes:['1H','15M'],setupTimeframe:'5M',entryTimeframe:'1M',strategyCount:STRATEGY_LIBRARY.length,pe10Count:PE10.length,vip15Count:VIP15.length,vip50Count:VIP50.length,totalModels:STRATEGY_LIBRARY.length+PE10.length+VIP15.length+VIP50.length,pe10:PE10,vip15:VIP15,vip50:VIP50,strategies:STRATEGY_LIBRARY.map(({id,name,family})=>({id,name,family})),signalEndpoint:'/engine/signals/decision',statusEndpoint:'/engine/signals/status'}));
router.get('/market/price',async(req,res)=>{try{const live=await getLiveGoldPrice(),c=await getCandles('5min',150);res.json({success:true,instrument:OUTPUT_SYMBOL,livePrice:live.price,priceSource:live.source,lastClosed5MCandle:{time:last(c).time,close:last(c).close},validation:marketDataStatus});}catch(e){res.status(503).json({success:false,error:e.message,validation:marketDataStatus});}});
router.get('/signals/decision',auth,async(req,res)=>{try{res.json(await scanEngine());}catch(e){res.status(503).json({success:false,error:e.message,bias:'NEUTRAL',signals:[]});}});
router.get('/signals/status',(req,res)=>res.json({success:true,service:'XAUUSD Pinpoint Entry Engine',lastScan:lastEngineScan,lastError:lastEngineError,lotSize:LOT_SIZE,smtDataAvailable:true,smtDataSource:'Biquote XAGUSD with Twelve Data fallback',telegramEnabled:telegramEnabledByStrategy}));
// Current Liquid Chart execution endpoints, plus legacy path aliases.
router.get('/liquid/execution-signal',liquidExecutionAuth,(req,res)=>res.json(liquidExecutionSignal()));
router.post('/liquid/consume',liquidExecutionAuth,(req,res)=>reserveLiquidSignal(req,res));
router.get('/liquid/status',liquidExecutionAuth,(req,res)=>res.json({success:true,autoTrade:LIQUID_AUTO_TRADE,pendingSignals:liquidPendingSignals.size,consumedSignals:liquidConsumedSignalIds.size,lotSize:LOT_SIZE,signalEndpoint:'/engine/liquid/execution-signal',consumeEndpoint:'/engine/liquid/consume'}));
hostApp.get('/orderflow/execution-signal',liquidExecutionAuth,(req,res)=>res.json(liquidExecutionSignal()));
hostApp.post('/p78/consume',liquidExecutionAuth,(req,res)=>reserveLiquidSignal(req,res));
router.get('/strategies',(req,res)=>res.json({success:true,strategyCount:STRATEGY_LIBRARY.length,pe10Count:PE10.length,vip15Count:VIP15.length,vip50Count:VIP50.length,totalModels:STRATEGY_LIBRARY.length+PE10.length+VIP15.length+VIP50.length,pe10:PE10,vip15:VIP15,vip50:VIP50,strategies:STRATEGY_LIBRARY.map(({id,name,family,params})=>({id,name,family,params})),lotSize:LOT_SIZE}));
router.post('/telegram/:strategy',auth,(req,res)=>{const key=String(req.params.strategy||'').toUpperCase();if(!Object.prototype.hasOwnProperty.call(telegramEnabledByStrategy,key))return res.status(404).json({success:false,error:'Unknown strategy ID'});telegramEnabledByStrategy[key]=!!req.body?.enabled;res.json({success:true,strategy:key,telegramEnabled:telegramEnabledByStrategy[key]});});
router.get('/telegram/status',(req,res)=>res.json({success:true,configured:!!(TELEGRAM_BOT_TOKEN&&TELEGRAM_CHAT_ID),strategies:telegramEnabledByStrategy}));
router.post('/report/trade',auth,async(req,res)=>{try{res.json({success:true,...await addClosedTrade(req.body||{})});}catch(e){res.status(400).json({success:false,error:e.message});}});
router.post('/risk/:strategy/result',async(req,res)=>{if(!resultAuth(req))return res.status(401).json({success:false,error:'Unauthorized'});try{res.json({success:true,...await addClosedTrade({...req.body,strategy:req.body?.strategy||req.params.strategy})});}catch(e){res.status(400).json({success:false,error:e.message});}});
router.get('/report/status',auth,async(req,res)=>{const d=istDateKey(),rows=await getDailyClosedTrades(d),wins=rows.filter(x=>x.result==='WIN').length,losses=rows.filter(x=>x.result==='LOSS').length;res.json({success:true,dateIST:d,trades:rows.length,wins,losses,breakeven:rows.filter(x=>x.result==='BE').length,winRate:wins+losses?round(wins/(wins+losses)*100,2):null,net:round(rows.reduce((a,x)=>a+(Number(x.pnl??x.profitLoss)||0),0),2),records:rows});});
router.get('/risk/status',(req,res)=>res.json({success:true,fixedLotSize:LOT_SIZE,compounding:false,strategies:Object.keys(telegramEnabledByStrategy).length}));
  hostApp.use('/engine', router);
  return {scan:periodicScan,dailyReport:sendDailyReport,scheduleDailyReport,pollTelegramCommands};
}

/* Legacy Strategy #5 / P78 / Order Flow / Master scan schedules are disabled. */
setInterval(() => newStrategyEngine.pollTelegramCommands(), 4000);
const newStrategyEngine = installNewStrategyEngine(app);
setTimeout(() => newStrategyEngine.scan(), 15000);
setInterval(() => newStrategyEngine.scan(), 15000);
newStrategyEngine.scheduleDailyReport();

app.listen(PORT,"0.0.0.0", () => {
  console.log(`XAUUSD Legacy Server Shell + 200 Strategy + 10 Pinpoint + VIP15 + VIP50 Engine listening on ${PORT}`);
});

/* =============================================================
   XAUUSD COMPLETE SERVER — 200 STRATEGY VARIANTS + 10 PINPOINT ENTRY MODELS
   Base integration: original server old 171226.mjs Telegram + Google Sheets reporting contract
   Old Strategy #5 / P78 / Order Flow / old Master detector modules removed
   Telegram heading preserved: Rahul prop firm
   Google Sheets webhook URL and closed-trade payload schema preserved
   200 independently parameterized strategy rules + 10 Pinpoint Entry models.
   H1/M15 context; 5M setup; 1M close confirmation and entry.
   Fixed lot 0.15. Signals only — no broker execution.
   Old Strategy #5 / P78 / Order Flow / legacy candle-chart detector library removed.
   ============================================================= */
import express from 'express';
const app=express();
app.use(express.json({limit:'1mb'}));
app.use((req,res,next)=>{res.setHeader('Access-Control-Allow-Origin','*');res.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');res.setHeader('Access-Control-Allow-Headers','Content-Type,X-HF-Secret,X-Execution-Secret');if(req.method==='OPTIONS')return res.status(204).end();next();});

const PORT=process.env.PORT||10000;
const TWELVE_DATA_API_KEY=process.env.TWELVE_DATA_API_KEY||'';
const TELEGRAM_BOT_TOKEN=process.env.TELEGRAM_BOT_TOKEN||'';
const TELEGRAM_CHAT_ID=process.env.TELEGRAM_CHAT_ID||'';
const HF_SECRET=process.env.HF_SECRET||'';
const GOOGLE_SHEETS_WEBHOOK_URL=process.env.GOOGLE_SHEETS_WEBHOOK_URL||'';
const SYMBOL='XAU/USD',OUTPUT_SYMBOL='XAUUSD',LOT_SIZE=0.15;
const CACHE=new Map(),LIVE_PRICE_CACHE_MS=5000;
function candleCacheMs(interval){return interval==='1min'?5000:interval==='5min'?10000:interval==='15min'?30000:60000;}
let liveGoldPriceCache=null,twelveDataCooldownUntil=0,twelveDataLastError=null;
let marketDataStatus={status:'NOT_CHECKED',source:null,lastCandleTime:null,candleClose:null,livePrice:null,deviation:null,allowedDeviation:null,quoteAgeSeconds:null,checkedAt:null,error:null};
let lastEngineScan=null,lastEngineError=null;
const telegramEnabledByStrategy={};
const sentSignalIds=new Set(),attemptedSignalAt=new Map();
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
for(const id of STRATEGY_IDS)telegramEnabledByStrategy[id]=true;
for(const p of PE10)telegramEnabledByStrategy[p.id]=true;

// Original server's IST closed-trade reporting store; reports reset on process restart.
const dailyTradeReports=[];
const dailyTradeReportIds=new Set();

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
async function getLiveGoldPrice(){if(liveGoldPriceCache&&Date.now()-liveGoldPriceCache.checkedAt<LIVE_PRICE_CACHE_MS)return liveGoldPriceCache;try{liveGoldPriceCache=await getBiquoteLiveGoldPrice();}catch(a){try{liveGoldPriceCache=await getTwelveDataLiveGoldPrice();}catch(b){throw new Error(`Live quote unavailable. Biquote: ${a.message}; Twelve Data: ${b.message}`);}}return liveGoldPriceCache;}
async function validateCandleFeed(candles,interval,source){const minimumCandles=(interval==='1h'||interval==='15min')?60:100;if(!Array.isArray(candles)||candles.length<minimumCandles)throw new Error(`Insufficient ${interval} candles from ${source}: received ${Array.isArray(candles)?candles.length:0}, required ${minimumCandles}`);const newest=last(candles),start=new Date(newest.time).getTime(),dur=intervalDurationMs(interval),closeTime=start+dur,now=Date.now();const maxStale=interval==='1min'?90000:dur*2+120000;if(!Number.isFinite(start)||closeTime>now+60000||now-closeTime>maxStale)throw new Error(`${source}: stale/invalid ${interval} candles; latest ${newest.time}`);if(interval==='5min'){const live=await getLiveGoldPrice(),dev=Math.abs(newest.close-live.price),allowed=Math.max(10,live.price*.0035);marketDataStatus={status:dev<=allowed?'VALID':'REJECTED',source,livePriceSource:live.source,lastCandleTime:newest.time,candleClose:newest.close,livePrice:live.price,deviation:round(dev,2),allowedDeviation:round(allowed,2),quoteAgeSeconds:live.quoteAgeSeconds,checkedAt:new Date().toISOString(),error:null};if(dev>allowed)throw new Error(`5M/live quote deviation ${dev.toFixed(2)} exceeds ${allowed.toFixed(2)}; signals blocked`);}return candles;}
async function getCandles(interval,outputsize=150){
 const key=`${interval}-${outputsize}`,cached=CACHE.get(key),ttl=candleCacheMs(interval);if(cached&&Date.now()-cached.t<ttl)return cached.d;
 const bi={'1day':'1d','1h':'1h','15min':'15m','5min':'5m','1min':'1m'}[interval],dur=intervalDurationMs(interval),requested=Math.min(Math.max(outputsize,100),1000),to=Date.now(),from=to-requested*dur;
 let biError=null;
 // Biquote is tried first to avoid exhausting the user's Twelve Data daily credits.
 try{const u=`https://biquote.io/api/XAUUSD/ohlc?interval=${bi}&limit=${requested}&from=${encodeURIComponent(new Date(from).toISOString())}&to=${encodeURIComponent(new Date(to).toISOString())}`;const r=await fetch(u,{signal:AbortSignal.timeout(15000)}),j=await r.json();if(!r.ok||!Array.isArray(j.bars))throw new Error(j.message||`Biquote ${interval} OHLC unavailable`);const d=j.bars.filter(x=>!x.isOpen).map(x=>({time:x.openTime,open:num(x.open),high:num(x.high),low:num(x.low),close:num(x.close),volume:num(x.volume)||num(x.tickVolume)})).filter(x=>x.time&&[x.open,x.high,x.low,x.close].every(Number.isFinite)).sort((a,b)=>new Date(a.time)-new Date(b.time)).slice(-requested);await validateCandleFeed(d,interval,'Biquote');CACHE.set(key,{t:Date.now(),d});return d;}catch(e){biError=e;}
 if(TWELVE_DATA_API_KEY&&Date.now()>=twelveDataCooldownUntil){try{const u=`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(SYMBOL)}&interval=${encodeURIComponent(interval)}&outputsize=${Math.min(outputsize,5000)}&apikey=${encodeURIComponent(TWELVE_DATA_API_KEY)}&format=JSON`;const r=await fetch(u,{signal:AbortSignal.timeout(15000)}),j=await r.json();if(!r.ok||j.status==='error'||!j.values)throw new Error(j.message||'Twelve Data time_series failed');const d=normalize(j.values).filter(c=>new Date(c.time).getTime()+dur<=Date.now());await validateCandleFeed(d,interval,'Twelve Data');CACHE.set(key,{t:Date.now(),d});return d;}catch(e){noteTwelveDataError(e);}}
 const tdError=TWELVE_DATA_API_KEY?(twelveDataLastError||'Twelve Data unavailable'):'TWELVE_DATA_API_KEY not configured';marketDataStatus={...marketDataStatus,status:'BLOCKED',checkedAt:new Date().toISOString(),error:`Biquote: ${biError?.message}; Twelve Data: ${tdError}`};throw new Error(`Candle feed validation failed. Biquote: ${biError?.message}; Twelve Data: ${tdError}`);
}
async function getExternalCandles(symbol,interval='1min',outputsize=150){
 const biSymbol=String(symbol).replace('/','').toUpperCase(),biInterval={'1min':'1m','5min':'5m','15min':'15m','1h':'1h'}[interval];
 try{const u=`https://biquote.io/api/${biSymbol}/ohlc?interval=${biInterval}&limit=${Math.min(outputsize,300)}`;const r=await fetch(u,{signal:AbortSignal.timeout(12000)}),j=await r.json();if(!r.ok||!Array.isArray(j.bars))throw new Error(j.message||`${biSymbol} Biquote candles unavailable`);const d=j.bars.filter(x=>!x.isOpen).map(x=>({time:x.openTime,open:num(x.open),high:num(x.high),low:num(x.low),close:num(x.close),volume:num(x.volume)||num(x.tickVolume)})).filter(x=>x.time&&[x.open,x.high,x.low,x.close].every(Number.isFinite)).sort((a,b)=>new Date(a.time)-new Date(b.time)).slice(-outputsize);if(d.length>=50)return d;}catch(biquoteError){console.warn('Biquote comparison feed unavailable:',biquoteError.message);}
 if(!TWELVE_DATA_API_KEY)throw new Error(`${symbol} comparison feed unavailable; Twelve Data fallback key not configured`);
 const u=`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=${encodeURIComponent(interval)}&outputsize=${outputsize}&apikey=${encodeURIComponent(TWELVE_DATA_API_KEY)}&format=JSON`,r=await fetch(u,{signal:AbortSignal.timeout(12000)}),j=await r.json();if(!r.ok||j.status==='error'||!j.values)throw new Error(j.message||`${symbol} comparison candles unavailable`);const d=normalize(j.values).filter(c=>new Date(c.time).getTime()+intervalDurationMs(interval)<=Date.now());if(d.length<50)throw new Error(`Insufficient ${symbol} candles for SMT`);return d;
}
async function sendTelegram(strategy,message){
 if(telegramEnabledByStrategy[strategy]===false)return{sent:false,reason:'Telegram disabled for '+strategy};
 if(!TELEGRAM_BOT_TOKEN||!TELEGRAM_CHAT_ID)return{sent:false,reason:'Telegram not configured'};
 try{const r=await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:TELEGRAM_CHAT_ID,text:'Rahul prop firm\n\n'+String(message)})});const j=await r.json();if(!r.ok||!j.ok)throw new Error(j.description||'Telegram send failed');return{sent:true};}
 catch(e){return{sent:false,error:e.message};}
}
async function sendTelegramRaw(message){
 if(!TELEGRAM_BOT_TOKEN||!TELEGRAM_CHAT_ID)return{sent:false,reason:'Telegram not configured'};
 try{const r=await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:TELEGRAM_CHAT_ID,text:String(message)})});const j=await r.json();return{sent:!!(r.ok&&j.ok),error:j.description||null};}
 catch(e){return{sent:false,error:e.message};}
}
function signalTelegramText(s){return ['━━━━━━━━━━━━━━━━━━━━','🚨 XAUUSD PINPOINT ENTRY SIGNAL','━━━━━━━━━━━━━━━━━━━━',`Strategy: ${s.strategyName}`,`Type: ${s.group}`,`Direction: ${s.direction}`,`Entry: ${s.entry}`,`SL: ${s.stopLoss}`,`TP: ${s.takeProfit}`,`RR: 1:${s.rr}`,`Lot: ${LOT_SIZE.toFixed(2)}`,`Context: H1 + M15`, `Setup TF: ${s.setupTimeframe||'5M'}`, `Entry TF: ${s.entryTimeframe}`,`Candle Time: ${s.candleTimeIST}`,`Reason: ${s.reason}`,'━━━━━━━━━━━━━━━━━━━━'].join('\n');}
async function dispatchSignal(s){
 const key=s.signalId;if(!key)return;
 if(telegramEnabledByStrategy[s.setupId]!==false&&!sentSignalIds.has(key)){
  const lastAttempt=attemptedSignalAt.get(key)||0;
  if(Date.now()-lastAttempt>=60000){
   attemptedSignalAt.set(key,Date.now());
   const result=await sendTelegram(s.setupId,signalTelegramText(s));
   if(result.sent)sentSignalIds.add(key);else console.error('Telegram signal failed:',s.strategyName,result.error||result.reason);
  }
 }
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



function analyzeTrend(c){if(c.length<60)return{bias:'NEUTRAL',reason:'not enough candles'};const closes=c.map(x=>x.close),e20=last(emaSeries(closes,20)),e50=last(emaSeries(closes,50)),x=last(c);if(e20>e50&&x.close>e20)return{bias:'BUY',ema20:round(e20),ema50:round(e50),close:round(x.close)};if(e20<e50&&x.close<e20)return{bias:'SELL',ema20:round(e20),ema50:round(e50),close:round(x.close)};return{bias:'NEUTRAL',ema20:round(e20),ema50:round(e50),close:round(x.close)};}
async function getHigherTimeframeBias(){let [h1,m15]=await Promise.all([getCandles('1h',100),getCandles('15min',100)]);let a=analyzeTrend(h1),b=analyzeTrend(m15),expanded=false;if(a.bias==='NEUTRAL'||b.bias==='NEUTRAL'||a.bias!==b.bias){[h1,m15]=await Promise.all([getCandles('1h',150),getCandles('15min',150)]);a=analyzeTrend(h1);b=analyzeTrend(m15);expanded=true;}return{bias:a.bias===b.bias?a.bias:'NEUTRAL',h1:a,m15:b,expandedTo150CandlesWhenNeeded:expanded,historyBars:{h1:h1.length,m15:m15.length}};}
function resolveTarget(side,entry,sl,candles,rrFallback=2){const risk=Math.abs(entry-sl);if(!risk)return{tp:null,rr:null,targetType:'INVALID_RISK'};const piv=mPivots(candles.slice(0,-1),3,3),targets=side==='BUY'?piv.highs.map(x=>x.p).filter(x=>x>entry).sort((a,b)=>a-b):piv.lows.map(x=>x.p).filter(x=>x<entry).sort((a,b)=>b-a);const nearest=targets.length?targets[0]:null;if(nearest!==null&&Math.abs(nearest-entry)<risk*1.5)return{tp:null,rr:null,targetType:'BLOCKED_BY_NEAR_LIQUIDITY',liquidityTarget:round(nearest)};let tp=side==='BUY'?entry+risk*rrFallback:entry-risk*rrFallback,type='RR_FALLBACK';if(nearest!==null){const cap=side==='BUY'?entry+risk*10:entry-risk*10;tp=side==='BUY'?Math.min(nearest,cap):Math.max(nearest,cap);type='LIQUIDITY_TARGET';}return{tp:round(tp),rr:round(Math.abs(tp-entry)/risk,2),targetType:type,liquidityTarget:nearest===null?null:round(nearest)};}
function makePELevels(side,entry,extreme,candles,rrFallback=2){const atr=mAtrLast(candles);if(!Number.isFinite(atr)||atr<=0)return null;const buffer=Math.max(atr*.15,.15);const sl=side==='BUY'?extreme-buffer:extreme+buffer;const risk=Math.abs(entry-sl);if(!Number.isFinite(risk)||risk<Math.max(atr*.2,.15)||risk>atr*5)return null;const target=resolveTarget(side,entry,sl,candles,rrFallback);if(!target.tp||target.rr<1.5)return null;return{entry:round(entry),stopLoss:round(sl),takeProfit:target.tp,rr:target.rr,risk:round(risk),targetType:target.targetType};}
function newYorkParts(date){const p=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',hour:'2-digit',minute:'2-digit',hourCycle:'h23',weekday:'short'}).formatToParts(date);return Object.fromEntries(p.map(x=>[x.type,x.value]));}
function inSilverBulletWindow(date){const p=newYorkParts(date),m=Number(p.hour)*60+Number(p.minute);return(m>=180&&m<240)||(m>=600&&m<660)||(m>=840&&m<900);}
function utcHour(date){return new Date(date).getUTCHours();}
function latestFVG(c){if(c.length<3)return null;const a=c[c.length-3],x=c[c.length-1];if(x.low>a.high)return{side:'BUY',low:a.high,high:x.low};if(x.high<a.low)return{side:'SELL',low:x.high,high:a.low};return null;}
function findOppositeBlock(c,side,lookback=12){for(let i=c.length-3;i>=Math.max(0,c.length-lookback);i--){const z=c[i];if(side==='BUY'&&mBear(z))return{index:i,low:z.low,high:z.open,extreme:z.low};if(side==='SELL'&&mBull(z))return{index:i,low:z.open,high:z.high,extreme:z.high};}return null;}
function makePECandidate(id,side,c,extreme,reason,rr=2){const x=last(c),levels=makePELevels(side,x.close,extreme,c,rr);if(!levels)return null;return{setupId:id,strategyName:PE10.find(p=>p.id===id)?.name||id,group:'PE10 PINPOINT ENTRY',direction:side,...levels,entryTimeframe:'1M',candleTime:x.time,reason};}
function scanPE10Core(c,bias,sessionCandles=[]){const out=[],x=last(c),p=c[c.length-2],atr=mAtrLast(c);if(!x||!p||!atr||bias==='NEUTRAL')return out;const hist=c.slice(0,-1),recent=hist.slice(-30),priorHigh=mMax(recent.map(z=>z.high)),priorLow=mMin(recent.map(z=>z.low)),piv=mPivots(hist,2,2),swingHigh=last(piv.highs),swingLow=last(piv.lows),fvg=latestFVG(c);const bullSweep=x.low<priorLow&&x.close>priorLow,bearSweep=x.high>priorHigh&&x.close<priorHigh;const bullDisp=mBull(x)&&mBody(x)>=atr*.8&&x.close>=x.low+mRange(x)*.72,bearDisp=mBear(x)&&mBody(x)>=atr*.8&&x.close<=x.high-mRange(x)*.72;const bullChoch=!!(swingHigh&&x.close>swingHigh.p),bearChoch=!!(swingLow&&x.close<swingLow.p);
 const add=(id,side,extreme,reason,rr=2)=>{if(side!==bias)return;const s=makePECandidate(id,side,c,extreme,reason,rr);if(s)out.push(s);};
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
async function scanSMT(c,bias){if(bias==='NEUTRAL')return[];try{const silver=await getExternalCandles('XAG/USD','1min',150),silverByTime=new Map(silver.map(z=>[new Date(z.time).getTime(),z])),pairs=c.map(g=>({g,s:silverByTime.get(new Date(g.time).getTime())})).filter(z=>z.s);if(pairs.length<50)return[];const prior=pairs.slice(-21,-1),current=last(pairs),goldLow=mMin(prior.map(z=>z.g.low)),silverLow=mMin(prior.map(z=>z.s.low)),goldHigh=mMax(prior.map(z=>z.g.high)),silverHigh=mMax(prior.map(z=>z.s.high));let side=null,extreme=null,reason='';if(current.g.low<goldLow&&current.s.low>=silverLow&&bias==='BUY'){side='BUY';extreme=current.g.low;reason='Gold makes a lower low while XAG/USD does not confirm (bullish SMT divergence)';}if(current.g.high>goldHigh&&current.s.high<=silverHigh&&bias==='SELL'){side='SELL';extreme=current.g.high;reason='Gold makes a higher high while XAG/USD does not confirm (bearish SMT divergence)';}if(!side)return[];const aligned=pairs.map(z=>z.g);const candidate=makePECandidate('PE08_SMT_DIVERGENCE',side,aligned,extreme,reason,2.5);return candidate?[candidate]:[];}catch(e){return[];}}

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
function evaluateNewStrategy(strategy,c){
 const n=c.length;if(n<80)return null;const x=c[n-1],p=c[n-2],prev=c.slice(0,-1),cl=c.map(z=>z.close),atr=mAtrLast(c);if(!atr||atr<=0)return null;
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
 if(five.length<80||one.length<60)return[];const setup=last(five),entryCandle=last(one);if(!setup||!entryCandle||new Date(entryCandle.time)<=new Date(setup.time))return[];
 const out=[];for(const strategy of STRATEGY_LIBRARY){const hit=evaluateNewStrategy(strategy,five);if(!hit||hit.side!==bias)continue;
  const confirmed=hit.side==='BUY'?entryCandle.close>setup.high:entryCandle.close<setup.low;if(!confirmed)continue;
  const entry=entryCandle.close,buffer=Math.max(hit.atr*.18,.15),sl=hit.side==='BUY'?hit.extreme-buffer:hit.extreme+buffer;
  if((hit.side==='BUY'&&sl>=entry)||(hit.side==='SELL'&&sl<=entry))continue;
  const target=resolveTarget(hit.side,entry,sl,one,2);if(!target.tp||target.rr<1.5)continue;
  out.push({setupId:strategy.id,strategyName:strategy.name,group:`NEW ${strategy.family}`,direction:hit.side,entry:round(entry),stopLoss:round(sl),takeProfit:target.tp,rr:target.rr,entryTimeframe:'1M',setupTimeframe:'5M',candleTime:entryCandle.time,reason:hit.reason+' | 1M close confirmed beyond completed 5M setup candle'});
 }
 return out;
}
async function scanEngine(){const [biasData,one,five]=await Promise.all([getHigherTimeframeBias(),getCandles('1min',400),getCandles('5min',150)]);if(one.length<60)throw new Error('Insufficient 1M entry candles');const bias=biasData.bias;let pe=[],library=[];if(bias!=='NEUTRAL'){pe=scanPE10Core(one,bias,five);const smt=await scanSMT(one,bias);pe.push(...smt);library=await scanPatternLibrary(bias,one,five);}const all=[...pe,...library],dedup=new Set(),signals=[];for(const s of all){const signalId=[s.setupId,s.direction,s.candleTime,round(s.entry,3)].join('|');if(dedup.has(signalId))continue;dedup.add(signalId);signals.push({...s,signalId,instrument:OUTPUT_SYMBOL,lots:LOT_SIZE,contextTimeframes:['1H','15M'],entryTimeframe:'1M',generatedAt:new Date().toISOString(),candleTimeIST:formatIST(s.candleTime),higherTimeframeBias:bias,higherTimeframeAnalysis:biasData,executable:true});}lastEngineScan={generatedAt:new Date().toISOString(),bias,biasData,oneMinuteCandle:last(one).time,signalCount:signals.length,signals};lastEngineError=null;for(const s of signals)await dispatchSignal(s);return lastEngineScan;}
let scanBusy=false;async function periodicScan(){if(scanBusy)return;scanBusy=true;try{const r=await scanEngine();console.log('Pinpoint Engine scan:',r.signalCount,'signals; bias:',r.bias);}catch(e){lastEngineError=e.message;console.error('Pinpoint Engine scan error:',e.message);}finally{scanBusy=false;}}

let telegramCommandOffset=0;
let telegramPollingBusy=false;
async function pollTelegramCommands(){
 if(!TELEGRAM_BOT_TOKEN||!TELEGRAM_CHAT_ID||telegramPollingBusy)return;
 telegramPollingBusy=true;
 try{
  const u=`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates?offset=${telegramCommandOffset}&timeout=0`;
  const r=await fetch(u,{signal:AbortSignal.timeout(10000)}),j=await r.json();
  if(!r.ok||!j.ok||!Array.isArray(j.result))return;
  for(const update of j.result){
   telegramCommandOffset=Math.max(telegramCommandOffset,Number(update.update_id)+1);
   const m=update.message;if(!m?.text||String(m.chat?.id)!==String(TELEGRAM_CHAT_ID))continue;
   const cmd=m.text.trim().split(/\s+/)[0].toLowerCase().split('@')[0];
   if(cmd==='/rahulreport'){await sendTelegramRaw('📊 तुमचा ताजा XAUUSD सर्व Strategy चा रिपोर्ट तयार करत आहे...');await sendDailyTradeReport(istDateKey());}
   else if(cmd==='/stop_all'){for(const k of Object.keys(telegramEnabledByStrategy))telegramEnabledByStrategy[k]=false;await sendTelegramRaw('All XAUUSD strategy Telegram signals OFF');}
   else if(cmd==='/start_all'){for(const k of Object.keys(telegramEnabledByStrategy))telegramEnabledByStrategy[k]=true;await sendTelegramRaw('All XAUUSD strategy Telegram signals ON');}
   else if(cmd==='/status_all'){const on=Object.values(telegramEnabledByStrategy).filter(Boolean).length;await sendTelegramRaw(`Telegram strategies ON: ${on}/${Object.keys(telegramEnabledByStrategy).length} | Fixed lot: ${LOT_SIZE.toFixed(2)}`);}
  }
 }catch(e){console.error('Telegram command poll error:',e.message);}finally{telegramPollingBusy=false;}
}

// =============================================================
// ROUTES — all 200 strategy variants + 10 Pinpoint Entry models
// Original Telegram heading, closed-trade Google Sheets contract and report routes retained.
// =============================================================
app.get('/status',(req,res)=>res.json({
 success:true,status:'ok',service:'XAUUSD 200 Strategy + 10 Pinpoint Entry Engine',
 uptimeSeconds:Math.floor(process.uptime()),timestamp:new Date().toISOString(),
 telegramConfigured:Boolean(TELEGRAM_BOT_TOKEN&&TELEGRAM_CHAT_ID),
 googleSheetsWebhookConfigured:Boolean(GOOGLE_SHEETS_WEBHOOK_URL),
 closedTradeReportsInMemory:dailyTradeReports.length,todayIST:istDateKey(),
 todayTradeReports:dailyTradeReports.filter(x=>x.dateIST===istDateKey()).length,
 strategyCount:STRATEGY_LIBRARY.length,pe10Count:PE10.length,totalModels:STRATEGY_LIBRARY.length+PE10.length,
 fixedLotSize:LOT_SIZE,marketPriceValidation:marketDataStatus,
 lastScan:lastEngineScan?.generatedAt||null,lastError:lastEngineError
}));
app.get('/health',(req,res)=>res.json({success:true,status:'ok',service:'XAUUSD 200 Strategy + 10 Pinpoint Entry Engine',lastError:lastEngineError}));
app.get('/',(req,res)=>res.json({
 success:true,service:'XAUUSD 200 Strategy + 10 Pinpoint Entry Engine',symbol:OUTPUT_SYMBOL,
 fixedLotSize:LOT_SIZE,contextTimeframes:['1H','15M'],setupTimeframe:'5M',entryTimeframe:'1M',
 strategyCount:STRATEGY_LIBRARY.length,pe10Count:PE10.length,totalModels:STRATEGY_LIBRARY.length+PE10.length,
 endpoints:['/status','/health','/market/price','/signals/decision','/signals/status','/strategies','/telegram/status','POST /telegram/:strategy','POST /report/trade','POST /risk/:strategy/result','/report/status','/risk/status']
}));
app.get('/market/price',async(req,res)=>{
 try{const live=await getLiveGoldPrice(),c=await getCandles('5min',150),latest=last(c);
  res.json({success:true,instrument:OUTPUT_SYMBOL,livePrice:live.price,priceSource:live.source,
   lastClosed5MCandle:{time:latest?.time,close:latest?.close},
   deviation:latest?round(Math.abs(latest.close-live.price),2):null,validation:marketDataStatus});
 }catch(e){res.status(503).json({success:false,instrument:OUTPUT_SYMBOL,validation:marketDataStatus,error:e.message});}
});
app.get('/signals/decision',auth,async(req,res)=>{try{res.json(await scanEngine());}catch(e){res.status(503).json({success:false,error:e.message,bias:'NEUTRAL',signals:[]});}});
app.get('/signals/status',(req,res)=>res.json({success:true,service:'XAUUSD 200 Strategy + 10 Pinpoint Entry Engine',lastScan:lastEngineScan,lastError:lastEngineError,fixedLotSize:LOT_SIZE,strategyCount:STRATEGY_LIBRARY.length,pe10Count:PE10.length,telegramEnabled:telegramEnabledByStrategy}));
app.get('/strategies',(req,res)=>res.json({success:true,strategyCount:STRATEGY_LIBRARY.length,pe10Count:PE10.length,totalModels:STRATEGY_LIBRARY.length+PE10.length,pe10:PE10,strategies:STRATEGY_LIBRARY.map(({id,name,family,params})=>({id,name,family,params})),fixedLotSize:LOT_SIZE}));
app.post('/telegram/:strategy',auth,(req,res)=>{const key=String(req.params.strategy||'').toUpperCase();if(!Object.prototype.hasOwnProperty.call(telegramEnabledByStrategy,key))return res.status(404).json({success:false,error:'Unknown strategy ID'});telegramEnabledByStrategy[key]=!!req.body?.enabled;res.json({success:true,strategy:key,telegramEnabled:telegramEnabledByStrategy[key]});});
app.get('/telegram/status',(req,res)=>res.json({success:true,configured:Boolean(TELEGRAM_BOT_TOKEN&&TELEGRAM_CHAT_ID),enabledCount:Object.values(telegramEnabledByStrategy).filter(Boolean).length,totalCount:Object.keys(telegramEnabledByStrategy).length,strategies:telegramEnabledByStrategy}));
app.post('/report/trade',auth,(req,res)=>{try{res.json({success:true,...addClosedTradeReport(req.body||{})});}catch(e){res.status(400).json({success:false,error:e.message});}});
app.post('/risk/:strategy/result',(req,res)=>{if(!resultAuth(req))return res.status(401).json({success:false,error:'Unauthorized'});try{res.json({success:true,...addClosedTradeReport({...req.body,strategy:req.body?.strategy||req.params.strategy})});}catch(e){res.status(400).json({success:false,error:e.message});}});
app.get('/report/status',auth,(req,res)=>{const d=istDateKey(),rows=dailyTradeReports.filter(x=>x.dateIST===d),s=summarizeTradeRecords(rows);res.json({success:true,dateIST:d,...s,records:rows});});
app.get('/risk/status',(req,res)=>res.json({success:true,fixedLotSize:LOT_SIZE,compounding:false,strategyCount:STRATEGY_LIBRARY.length,pe10Count:PE10.length,totalModels:STRATEGY_LIBRARY.length+PE10.length}));

// One periodic scan loop. All strategy checks run from closed candles; no broker orders are placed here.
setTimeout(periodicScan,15000);
setInterval(periodicScan,15000);
setInterval(pollTelegramCommands,5000);
scheduleDailyTradeReport();
app.listen(PORT,'0.0.0.0',()=>{
 console.log(`XAUUSD 200 Strategy + 10 Pinpoint Entry Engine listening on ${PORT}`);
 console.log(`Loaded ${STRATEGY_LIBRARY.length} strategy variants + ${PE10.length} Pinpoint Entry models; fixed lot ${LOT_SIZE.toFixed(2)}`);
});

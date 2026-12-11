// Track Agent Stock - agent fleet worker.
// Real market data in, real Base Sepolia swaps out. Every decision is written
// into the swap transaction's event log, so the reasoning trail is on-chain.
import { createWalletClient, createPublicClient, http, parseUnits, formatUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { baseSepolia } from 'viem/chains';
import { Attribution } from 'ox/erc8021';
import { emptyBook, upgradeBook, lotsOf, qtyOf, basisOf as lotBasis, addLot, sellFifo, stats as ledgerStats } from './ledger.mjs';
import fs from 'fs';
import { execFileSync } from 'child_process';

const RPC = process.env.RPC || 'https://sepolia.base.org';
const pub = createPublicClient({ chain: baseSepolia, transport: http(RPC) });
const art = JSON.parse(fs.readFileSync('artifacts.json','utf8'));
const dep = JSON.parse(fs.readFileSync('deployment.json','utf8'));
const dexMeta = JSON.parse(fs.readFileSync('dex.json','utf8'));
dep.dex = dexMeta.dex; dep.deployTx = dexMeta.deployTx;
const { agents } = JSON.parse(fs.readFileSync('agents.json','utf8'));
const DATA_SUFFIX = Attribution.toDataSuffix({ codes: ['bc_zqjbfvs3'] });
const UDEC = dep.usdDecimals ?? 6;
const SDEC = (sym) => dep.tokens[sym].decimals ?? 6;
const usdRaw = (v) => parseUnits(String(v), UDEC);
const sharesFor = (usdRawAmt, px, sDec) => (usdRawAmt * 10n**BigInt(sDec) * 10n**18n) / (px * 10n**BigInt(UDEC));
const CYCLE_MS = Number(process.env.CYCLE_MS || 20000);
// Exit sizing. Off by default so the fleet behaves exactly as before unless asked:
//   STAGED_EXIT=1 EXIT_CLIP=5 EXIT_CLIPS_PER_CYCLE=1 node worker.mjs
const STAGED_EXIT = process.env.STAGED_EXIT === '1';
const EXIT_CLIP = Number(process.env.EXIT_CLIP || 5);              // stock tokens sold per tx
const EXIT_CLIPS_PER_CYCLE = Math.max(1, Number(process.env.EXIT_CLIPS_PER_CYCLE || 1));
const DRY_RUN = process.env.DRY_RUN === '1';
const BOOK_FILE = process.env.BOOK_FILE || 'book.json';
if (DRY_RUN && !/\.test\.json$/.test(BOOK_FILE)) {
  throw new Error('DRY_RUN refuses to run against the live book: set BOOK_FILE=book.<name>.test.json');
}
const E18 = 10n**18n;

const NAMES = { tNVDA:'NVIDIA', tAAPL:'Apple', tTSLA:'Tesla', tCOIN:'Coinbase' };
const SYMS = Object.keys(dep.tokens);

// ---------- market data (real) ----------
const cache = { quotes:{}, news:{}, at:0 };
const CACHE_FILE = 'market-cache.json';
// Yahoo rate-limits Node's fetch fingerprint from this host but serves curl fine,
// so the quote request goes out over curl and falls back to fetch.
function getJson(url) {
  try {
    const out = execFileSync('curl', ['-sS','-m','20','-A','Mozilla/5.0','-H','accept: application/json', url], { encoding:'utf8', maxBuffer: 8*1024*1024 });
    return JSON.parse(out);
  } catch (e) { return null; }
}
function loadCache() { try { return JSON.parse(fs.readFileSync(CACHE_FILE,'utf8')); } catch { return {}; } }
async function yahooChart(sym, interval='5m', range='1d') {
  const hosts = ['https://query1.finance.yahoo.com', 'https://query2.finance.yahoo.com'];
  let j = null, lastErr;
  for (const host of hosts) {
    j = getJson(`${host}/v8/finance/chart/${sym}?interval=${interval}&range=${range}`);
    if (j && j.chart && j.chart.result) break;
    j = null;
    await new Promise(res => setTimeout(res, 500));
  }
  if (!j) {
    const cached = loadCache()[sym];
    if (cached) { console.warn('yahoo unavailable, using cached snapshot for', sym); return cached; }
    throw lastErr || new Error('yahoo '+sym+' failed');
  }
  const res = j.chart?.result?.[0];
  if (!res) throw new Error('yahoo empty '+sym);
  const q = res.indicators.quote[0];
  const candles = [];
  for (let i=0;i<res.timestamp.length;i++) {
    if (q.close[i]==null) continue;
    candles.push({ t:res.timestamp[i]*1000, o:q.open[i], h:q.high[i], l:q.low[i], c:q.close[i], v:q.volume[i]||0 });
  }
  const out = { symbol:sym, price:res.meta.regularMarketPrice ?? candles.at(-1).c, prevClose:res.meta.chartPreviousClose ?? res.meta.previousClose, candles, fetchedAt: Date.now() };
  const c = loadCache(); c[sym] = out; try { fs.writeFileSync(CACHE_FILE, JSON.stringify(c)); } catch {}
  return out;
}
function sma(cs, n){ const s=cs.slice(-n); return s.reduce((a,c)=>a+c.c,0)/s.length; }
function atr(cs, n=14){ const s=cs.slice(-n-1); let t=0; for(let i=1;i<s.length;i++){ t+=Math.max(s[i].h-s[i].l, Math.abs(s[i].h-s[i-1].c), Math.abs(s[i].l-s[i-1].c)); } return t/n; }

const POS=['beat','beats','surge','surges','rally','rallies','record','growth','upgrade','upgraded','strong','soar','soars','jump','jumps','gain','gains','bullish','buy','outperform','profit','profits','tops'];
const NEG=['miss','misses','plunge','plunges','fall','falls','drop','drops','downgrade','downgraded','weak','slump','slumps','crash','lawsuit','probe','warning','warns','bearish','sell','underperform','loss','losses','cut','cuts','tank','tanks','hike','hikes'];
async function newsSentiment() {
  const out = {};
  for (const sym of SYMS) {
    const q = encodeURIComponent(NAMES[sym]+' stock');
    try {
      const r = await fetch(`https://news.google.com/rss/search?q=${q}&hl=en-US&gl=US&ceid=US:en`, { headers:{ 'user-agent':'Mozilla/5.0' }});
      const xml = await r.text();
      const titles = [...xml.matchAll(/<title>(?:<!\[CDATA\[)?([^<\]]+)/g)].map(m=>m[1]).slice(1, 26);
      let pos=0, neg=0, hits=[];
      for (const t of titles) {
        const w = t.toLowerCase();
        const p = POS.filter(k=>w.includes(k)).length, n = NEG.filter(k=>w.includes(k)).length;
        pos+=p; neg+=n; if (p||n) hits.push({ t, score:p-n });
      }
      const total = pos+neg || 1;
      out[sym] = { score:(pos-neg)/total, pos, neg, headlines: titles.slice(0,6), scored: hits.slice(0,4), sample: titles.length };
    } catch(e) { out[sym] = { score:0, pos:0, neg:0, headlines:[], scored:[], sample:0, err:String(e).slice(0,80) }; }
  }
  return out;
}

async function refreshMarket() {
  if (Date.now() - cache.at < 180000 && cache.quotes.tNVDA) return;
  const map = { tNVDA:'NVDA', tAAPL:'AAPL', tTSLA:'TSLA', tCOIN:'COIN' };
  for (const sym of SYMS) cache.quotes[sym] = await yahooChart(map[sym]);
  cache.news = await newsSentiment();
  cache.at = Date.now();
}

// ---------- chain helpers ----------
async function poolPrice(sym) { return pub.readContract({ address: dep.dex, abi: art.StockDEX.abi, functionName:'price', args:[dep.tokens[sym].address] }); }
async function balances(addr) {
  const usd = await pub.readContract({ address: dep.usd, abi: art.MockToken.abi, functionName:'balanceOf', args:[addr] });
  const st = {};
  for (const sym of SYMS) st[sym] = await pub.readContract({ address: dep.tokens[sym].address, abi: art.MockToken.abi, functionName:'balanceOf', args:[addr] });
  return { usd, st };
}

// ---------- strategies (real logic over real data) ----------
function decide(agent, ctx) {
  const { quotes, news, prices } = ctx;
  const sym = agent.targets[0];
  const q = quotes[sym], p = prices[sym];
  const mkt = q.price;
  const poolUsd = Number(formatUnits(p,18));
  const dev = (poolUsd - mkt)/mkt;
  const cs = q.candles;
  const last = cs.at(-1).c;
  const ma20 = sma(cs, 20);
  const hi20 = Math.max(...cs.slice(-20).map(c=>c.h));
  const lo20 = Math.min(...cs.slice(-20).map(c=>c.l));
  const a = atr(cs, 14);
  const vol = a/last;
  const s = news[sym].score;

  switch (agent.strategy) {
    case 'sentiment': {
      const t = sym; // trade the symbol the score was computed on
      const qq = quotes[t];
      if (Math.abs(s) < 0.15) return { act:'hold', sym:t, reason:`headline sentiment neutral for ${t} (score ${s.toFixed(2)}, ${news[t].sample} headlines); no edge` };
      return s > 0
        ? { act:'buy', sym:t, usd: 250 + Math.round(Math.abs(s)*600), reason:`news sentiment ${s>0?'bullish':'bearish'} for ${t}: score ${s.toFixed(2)} across ${news[t].pos} positive / ${news[t].neg} negative keyword hits; pool ${poolUsd.toFixed(2)} vs spot ${qq.price.toFixed(2)}` }
        : { act:'sell', sym:t, usd: 200, reason:`negative headline flow on ${t}: score ${s.toFixed(2)} (${news[t].neg} negative hits); de-risking into pool at ${poolUsd.toFixed(2)}` };
    }
    case 'momentum': {
      const breakout = last >= hi20*0.9995;
      const breakdown = last <= lo20*1.0005;
      if (breakout) return { act:'buy', sym, usd: 400, reason:`${sym} broke 20-bar high ${hi20.toFixed(2)} (last ${last.toFixed(2)}, MA20 ${ma20.toFixed(2)}); momentum entry` };
      if (breakdown) return { act:'sell', sym, usd: 350, reason:`${sym} lost 20-bar low ${lo20.toFixed(2)} (last ${last.toFixed(2)}); cutting momentum long` };
      return { act:'hold', sym, reason:`${sym} inside 20-bar range ${lo20.toFixed(2)}-${hi20.toFixed(2)}, last ${last.toFixed(2)} vs MA20 ${ma20.toFixed(2)}; waiting for breakout` };
    }
    case 'macro': {
      const t = agent.targets.includes('tCOIN') ? 'tCOIN' : sym;
      const qq = quotes[t];
      const gap = (qq.price - qq.prevClose)/qq.prevClose;
      if (gap < -0.01) return { act:'sell', sym:t, usd:300, reason:`macro risk-off: ${t} gapped ${(gap*100).toFixed(2)}% vs prior close; trimming beta` };
      if (gap > 0.01) return { act:'buy', sym:t, usd:350, reason:`macro risk-on: ${t} +${(gap*100).toFixed(2)}% vs prior close; adding beta` };
      return { act:'hold', sym:t, reason:`macro regime flat: ${t} ${(gap*100).toFixed(2)}% vs prior close, pool ${poolUsd.toFixed(2)}` };
    }
    case 'arb': {
      if (dev < -0.004) return { act:'buy', sym, usd: 500, reason:`pool ${poolUsd.toFixed(2)} is ${(dev*100).toFixed(2)}% under spot ${mkt.toFixed(2)}; buying the discount` };
      if (dev > 0.004) return { act:'sell', sym, usd: 400, reason:`pool ${poolUsd.toFixed(2)} is ${(dev*100).toFixed(2)}% over spot ${mkt.toFixed(2)}; selling the premium` };
      return { act:'hold', sym, reason:`pool tracks spot within ${(dev*100).toFixed(2)}% (pool ${poolUsd.toFixed(2)} vs ${mkt.toFixed(2)}); no arb` };
    }
    case 'vol': {
      const size = Math.round(Math.min(900, Math.max(150, (vol*100)*8000)));
      if (vol > 0.004 && last > ma20) return { act:'buy', sym, usd: size, reason:`ATR ${a.toFixed(2)} = ${(vol*100).toFixed(2)}% of price, above 0.40% threshold with price over MA20; sizing $${size} by volatility` };
      if (vol > 0.004 && last < ma20) return { act:'sell', sym, usd: Math.round(size*0.8), reason:`high volatility ${(vol*100).toFixed(2)}% with price under MA20 ${ma20.toFixed(2)}; scaling out $${Math.round(size*0.8)}` };
      return { act:'hold', sym, reason:`realised vol ${(vol*100).toFixed(2)}% below 0.40% trigger; no trade` };
    }
    case 'mm': {
      // Two-sided maker: quotes a bid and an ask 1 bp either side of fair on every
      // symbol it carries, and takes whichever side the pool crosses. It earns the
      // spread when flow is balanced and holds inventory risk when it is not.
      const HALF = 0.0001; // 1 bp each side = 2 bp quoted spread
      let best = null;
      for (const t of agent.targets) {
        const fair = quotes[t].price;
        const pool = Number(formatUnits(prices[t], 18));
        const d2 = (pool - fair) / fair;
        if (!best || Math.abs(d2) > Math.abs(best.dev)) best = { t, fair, pool, dev: d2 };
      }
      const { t, fair, pool, dev: d2 } = best;
      const bid = fair * (1 - HALF), ask = fair * (1 + HALF);
      if (pool <= bid) return { act:'buy', sym:t, usd: 400, reason:`bid $${bid.toFixed(2)} (1bp under fair $${fair.toFixed(2)}) crossed by pool $${pool.toFixed(2)} at ${(d2*100).toFixed(3)}%; maker takes the offer` };
      if (pool >= ask) return { act:'sell', sym:t, usd: 400, reason:`ask $${ask.toFixed(2)} (1bp over fair $${fair.toFixed(2)}) crossed by pool $${pool.toFixed(2)} at ${(d2*100).toFixed(3)}%; maker lifts the bid` };
      return { act:'hold', sym:t, reason:`quoting ${t} bid $${bid.toFixed(2)} / ask $${ask.toFixed(2)} around fair $${fair.toFixed(2)}; pool $${pool.toFixed(2)} inside the 2bp spread` };
    }
  }
  return { act:'hold', sym, reason:'no signal' };
}

// ---------- execution ----------
const clients = new Map(agents.map(a => [a.id, createWalletClient({ account: privateKeyToAccount(a.key), chain: baseSepolia, transport: http(RPC), dataSuffix: DATA_SUFFIX })]));
const lastTrade = {};
const logLines = [];

// ---------- position book: FIFO lots, realised fills, completed round trips ----------
// Every entry is recorded at the price it actually filled at, never at a quote.
let book = fs.existsSync(BOOK_FILE) ? upgradeBook(JSON.parse(fs.readFileSync(BOOK_FILE,'utf8'))) : emptyBook();
const TP = Number(process.env.TP || 0.045), SL = Number(process.env.SL || 0.02);
const MAX_HOLD_MS = Number(process.env.MAX_HOLD_MS || 6*3600*1000);
const saveBook = () => { if (DRY_RUN) return; fs.writeFileSync(BOOK_FILE, JSON.stringify({ ...book, closed: book.closed.slice(-2000), roundTrips: book.roundTrips.slice(-500) }, null, 1)); };
const basisOf = (agentId, sym) => lotBasis(book, agentId, sym);
const realisedStats = () => ledgerStats(book);
const exitState = {}; // { 'A1:tNVDA': { reason, startedAt } } — an exit in progress, per position
function pushLog(agent, text, extra={}) {
  const line = { ts: Date.now(), agent: agent.id, text, ...extra };
  logLines.push(line);
  if (logLines.length > 400) logLines.shift();
  fs.appendFileSync('trades.jsonl', JSON.stringify(line)+'\n');
  console.log(new Date(line.ts).toISOString(), agent.id, text);
}

let dryCount = 0;
// Dry run: same sizing rules and the same constant-product quote the DEX would
// return, but nothing is signed or sent. Reserves do not move between clips in a
// dry run, so every clip prices off the same pool state.
async function dryExecute(agent, d) {
  const sym = d.sym || agent.targets[0];
  const isBuy = d.act === 'buy';
  const bal = await balances(agent.address);
  if (isBuy) {
    const want = usdRaw(d.usd);
    if (bal.usd < want) return { skipped:`insufficient tUSD (${formatUnits(bal.usd,UDEC)})` };
    const out = await pub.readContract({ address: dep.dex, abi: art.StockDEX.abi, functionName:'quote', args:[dep.tokens[sym].address, true, want] });
    if (out === 0n) return { skipped:'quote returned 0' };
    return { hash:`dry-${++dryCount}`, amountIn: want, isBuy, sym, sharesDelta: out, usdDelta: -want };
  }
  let shares = d.shares ? BigInt(d.shares) : sharesFor(usdRaw(d.usd), await poolPrice(sym), SDEC(sym));
  if (shares > bal.st[sym]) shares = bal.st[sym];
  if (shares === 0n) return { skipped:'no inventory to sell' };
  const out = await pub.readContract({ address: dep.dex, abi: art.StockDEX.abi, functionName:'quote', args:[dep.tokens[sym].address, false, shares] });
  if (out === 0n) return { skipped:'quote returned 0' };
  return { hash:`dry-${++dryCount}`, amountIn: shares, isBuy, sym, sharesDelta: -shares, usdDelta: out };
}

async function execute(agent, d) {
  const sym = d.sym || agent.targets[0];
  const isBuy = d.act === 'buy';
  if (DRY_RUN) return dryExecute(agent, d);
  const bal = await balances(agent.address);
  let amountIn;
  if (isBuy) {
    const want = usdRaw(d.usd);
    if (bal.usd < want) return { skipped:`insufficient tUSD (${formatUnits(bal.usd,UDEC)})` };
    amountIn = want;
    const h = await clients.get(agent.id).writeContract({ address: dep.usd, abi: art.MockToken.abi, functionName:'approve', args:[dep.dex, amountIn] });
    await pub.waitForTransactionReceipt({ hash:h });
  } else {
    let shares;
    if (d.shares) {
      shares = BigInt(d.shares);
      if (shares > bal.st[sym]) shares = bal.st[sym];
    } else {
      const want = usdRaw(d.usd);
      const px = await poolPrice(sym);
      shares = sharesFor(want, px, SDEC(sym));
      if (shares > bal.st[sym]) shares = bal.st[sym];
    }
    if (shares === 0n) return { skipped:'no inventory to sell' };
    amountIn = shares;
    const h = await clients.get(agent.id).writeContract({ address: dep.tokens[sym].address, abi: art.MockToken.abi, functionName:'approve', args:[dep.dex, amountIn] });
    await pub.waitForTransactionReceipt({ hash:h });
  }
  const before = await balances(agent.address);
  const hash = await clients.get(agent.id).writeContract({
    address: dep.dex, abi: art.StockDEX.abi, functionName:'swap',
    args:[dep.tokens[sym].address, isBuy, amountIn, d.reason],
  });
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== 'success') throw new Error('swap reverted '+hash);
  const after = await balances(agent.address);
  const sharesDelta = after.st[sym] - before.st[sym];  // + on buy, - on sell
  const usdDelta = after.usd - before.usd;              // - on buy, + on sell
  return { hash, amountIn, isBuy, sym, sharesDelta, usdDelta };
}

// ---------- main loop ----------
const state = { startedAt: Date.now(), agents:{}, market:{}, lastCycle:0, cycles:0 };
function writeState() {
  if (DRY_RUN) return;
  state.realised = realisedStats();
  state.positions = Object.fromEntries(agents.map(a => [a.id, Object.fromEntries(
    SYMS.map(sym => [sym, basisOf(a.id, sym)]).filter(([, p]) => p.qty > 1e-9))]));
  state.lastCycle = Date.now();
  fs.writeFileSync('web/data/state.json', JSON.stringify(state, null, 1));
  const hist = fs.existsSync('web/data/history.json') ? JSON.parse(fs.readFileSync('web/data/history.json','utf8')) : [];
  hist.push({ t:Date.now(), prices:state.market.prices, conviction:state.market.conviction });
  fs.writeFileSync('web/data/history.json', JSON.stringify(hist.slice(-500)));
}

async function cycle() {
  await refreshMarket();
  const prices = {};
  for (const sym of SYMS) prices[sym] = await poolPrice(sym);
  if (!book.init) {
    for (const agent of agents) {
      const bal = await balances(agent.address);
      for (const sym of SYMS) {
        const qty = Number(formatUnits(bal.st[sym], SDEC(sym)));
        if (qty > 0) addLot(book, agent.id, sym, qty, Number(formatUnits(prices[sym], 18)), Date.now());
      }
    }
    book.init = true; saveBook();
    pushLog(agents[0], `[book] inventory marked in at the seed quotes: ` + SYMS.map(s=>`${s} $${cache.quotes[s].price.toFixed(2)}`).join(', '));
  }
  const ctx = { quotes: cache.quotes, news: cache.news, prices };
  const conviction = Math.round((50 + 50*Math.max(-1,Math.min(1,(cache.news.tNVDA.score*0.7) + ((cache.quotes.tNVDA.price/sma(cache.quotes.tNVDA.candles,20)-1)*12))))*100)/100;
  state.market = {
    prices: Object.fromEntries(SYMS.map(s=>[s, formatUnits(prices[s],18)])),
    spot: Object.fromEntries(SYMS.map(s=>[s, cache.quotes[s].price])),
    change: Object.fromEntries(SYMS.map(s=>[s, ((cache.quotes[s].price/cache.quotes[s].prevClose-1)*100).toFixed(2)])),
    candles: Object.fromEntries(SYMS.map(s=>[s, cache.quotes[s].candles])),
    news: Object.fromEntries(SYMS.map(s=>[s, { score:cache.news[s].score, pos:cache.news[s].pos, neg:cache.news[s].neg, headlines:cache.news[s].headlines, scored:cache.news[s].scored }])),
    conviction, updated: Date.now(),
  };
  // ---- exits: take-profit, stop-loss, max-hold, on open positions ----
  for (const agent of agents) {
    const open = book.lots[agent.id] || {};
    for (const sym of Object.keys(open)) {
      const pos = basisOf(agent.id, sym);
      if (!(pos.qty > 1e-9)) continue;
      const pxUsd = Number(formatUnits(prices[sym], 18));
      const pnlPct = pxUsd / pos.priceUsd - 1;
      const held = Date.now() - (pos.openedAt || Date.now());
      let why = null;
      if (pnlPct >= TP) why = `take-profit +${(pnlPct*100).toFixed(2)}% on ${sym} (basis $${pos.priceUsd.toFixed(2)} -> $${pxUsd.toFixed(2)})`;
      else if (pnlPct <= -SL) why = `stop-loss ${(pnlPct*100).toFixed(2)}% on ${sym} (basis $${pos.priceUsd.toFixed(2)} -> $${pxUsd.toFixed(2)})`;
      else if (held > MAX_HOLD_MS) why = `max-hold exit after ${Math.round(held/60000)}m on ${sym} at $${pxUsd.toFixed(2)} vs basis $${pos.priceUsd.toFixed(2)}`;
      const key = `${agent.id}:${sym}`;
      if (!why && exitState[key]) why = exitState[key].reason; // finish an exit that is already under way
      if (!why) continue;
      if (lastTrade[agent.id] && Date.now()-lastTrade[agent.id] < 30000) continue;
      if (!exitState[key]) {
        exitState[key] = { reason: why, startedAt: Date.now() };
        pushLog(agent, `[${agent.id}] EXIT ${sym} — ${why}` + (STAGED_EXIT
          ? ` · staged: ${EXIT_CLIP} ${sym} per tx, ${Math.ceil(pos.qty / EXIT_CLIP)} tx to flat`
          : ''));
      }
      try {
        let soldThisCycle = 0, lastHash = null;
        for (let c = 0; c < (STAGED_EXIT ? EXIT_CLIPS_PER_CYCLE : 1); c++) {
          const remaining = qtyOf(book, agent.id, sym);
          if (!(remaining > 1e-9)) break;
          const clipQty = Math.min(STAGED_EXIT ? EXIT_CLIP : remaining, remaining);
          const raw = parseUnits(String(clipQty.toFixed(6)), SDEC(sym));
          const r = await execute(agent, { act:'sell', sym, shares: raw, reason: exitState[key].reason });
          if (r.skipped) { pushLog(agent, `[${agent.id}] exit clip skipped: ${r.skipped}`); break; }
          const q = Number(formatUnits(-r.sharesDelta, SDEC(sym)));
          const usd = Number(formatUnits(r.usdDelta, UDEC));
          if (!(q > 0)) { pushLog(agent, `[${agent.id}] exit clip filled nothing; stopping`); break; }
          const res = sellFifo(book, agent.id, sym, q, usd, Date.now(), r.hash, exitState[key].reason);
          soldThisCycle += q;
          lastHash = r.hash;
          const left = qtyOf(book, agent.id, sym);
          const fillPx = usd / q;
          const slip = pxUsd ? (fillPx / pxUsd - 1) * 100 : 0;
          pushLog(agent, `[${agent.id}] exit clip sold ${q.toFixed(4)} ${sym} @ $${fillPx.toFixed(2)} vs pool $${pxUsd.toFixed(2)} (${slip >= 0 ? '+' : ''}${slip.toFixed(2)}% vs mid) — realised ${res.pnlUsd>=0?'+':''}$${res.pnlUsd.toFixed(2)} — ${left > 1e-9 ? left.toFixed(4) + ' ' + sym + ' left, ' + Math.ceil(left / EXIT_CLIP) + ' tx to go' : 'flat'} — ${r.hash.slice(0,10)}...`, { txHash:r.hash });
          if (res.roundTrip) pushLog(agent, `[${agent.id}] ROUND TRIP CLOSED ${sym} ${res.roundTrip.fills} fills, ${res.roundTrip.pnlUsd>=0?'+':''}$${res.roundTrip.pnlUsd.toFixed(2)} realised (${(res.roundTrip.pnlPct*100).toFixed(2)}%) — ${r.hash.slice(0,10)}...`, { txHash:r.hash });
        }
        if (soldThisCycle > 0) {
          lastTrade[agent.id] = Date.now();
          const left = qtyOf(book, agent.id, sym);
          state.agents[agent.id] = { busy:false, status: left > 1e-9 ? 'EXITING' : 'CLOSED', last: exitState[key].reason, lastAct:'exit', txHash: lastHash, at: Date.now() };
        }
        if (!(qtyOf(book, agent.id, sym) > 1e-9)) delete exitState[key];
        saveBook();
      } catch (e) {
        pushLog(agent, `[${agent.id}] exit error ${String(e).slice(0,120)}`);
      }
    }
  }

  for (const agent of agents) {
    if (state.agents[agent.id]?.busy) continue;
    state.agents[agent.id] = { ...(state.agents[agent.id]||{}), busy:true, status:'SCANNING' };
    try {
      const d = decide(agent, ctx);
      if (d.act === 'hold' || (lastTrade[agent.id] && Date.now()-lastTrade[agent.id] < 45000)) {
        pushLog(agent, `[${agent.id}] ${d.reason}`);
        state.agents[agent.id] = { busy:false, status: d.act==='hold' ? 'RUNNING' : 'COOLDOWN', last:d.reason, lastAct:'hold', at:Date.now() };
      } else {
        pushLog(agent, `[${agent.id}] ${d.act.toUpperCase()} ${d.sym} — ${d.reason}`);
        const r = await execute(agent, d);
        if (r.skipped) {
          pushLog(agent, `[${agent.id}] skipped ${d.act} ${d.sym}: ${r.skipped}`);
          state.agents[agent.id] = { busy:false, status:'RUNNING', last:`skipped: ${r.skipped}`, lastAct:'skip', at:Date.now() };
        } else {
          lastTrade[agent.id] = Date.now();
          {
            const qty = Number(formatUnits(r.sharesDelta < 0n ? -r.sharesDelta : r.sharesDelta, SDEC(d.sym)));
            const usd = Number(formatUnits(r.usdDelta < 0n ? -r.usdDelta : r.usdDelta, UDEC));
            const px = qty > 0 ? usd / qty : 0;
            if (r.isBuy) {
              addLot(book, agent.id, d.sym, qty, px, Date.now()); // entry recorded at the fill, never at a quote
            } else {
              const res = sellFifo(book, agent.id, d.sym, qty, usd, Date.now(), r.hash, d.reason);
              if (res.matched > 0) {
                pushLog(agent, `[${agent.id}] sold ${res.matched.toFixed(4)} ${d.sym} @ $${px.toFixed(2)} — realised ${res.pnlUsd>=0?'+':''}$${res.pnlUsd.toFixed(2)}${res.roundTrip ? ` · ROUND TRIP CLOSED ${res.roundTrip.fills} fills ${res.roundTrip.pnlUsd>=0?'+':''}$${res.roundTrip.pnlUsd.toFixed(2)}` : ''} — ${r.hash.slice(0,10)}...`, { txHash:r.hash });
              }
            }
            saveBook();
          }
          pushLog(agent, `[${agent.id}] tx confirmed ${r.hash.slice(0,10)}...  ${formatUnits(r.amountIn, r.isBuy?UDEC:SDEC(d.sym))} ${r.isBuy?'tUSD':d.sym} swapped on Base Sepolia`, { txHash:r.hash });
          state.agents[agent.id] = { busy:false, status:'EXECUTED', last:d.reason, lastAct:d.act, txHash:r.hash, at:Date.now() };
        }
      }
    } catch (e) {
      pushLog(agent, `[${agent.id}] error ${String(e).slice(0,140)}`);
      state.agents[agent.id] = { busy:false, status:'ERROR', last:String(e).slice(0,140), at:Date.now() };
    }
  }
  state.cycles++;
  writeState();
  if (!DRY_RUN) fs.writeFileSync('web/data/log.json', JSON.stringify(logLines.slice(-120)));
}

console.log('worker start', agents.length, 'agents', 'cycle', CYCLE_MS);
for (;;) {
  try { await cycle(); } catch (e) { console.error('cycle error', e); }
  await new Promise(r => setTimeout(r, CYCLE_MS));
}

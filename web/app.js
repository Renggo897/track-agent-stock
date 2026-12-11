import { createPublicClient, http, formatUnits, parseAbi, formatGwei, defineChain } from './vendor/viem.bundle.js';

const $ = (id) => document.getElementById(id);
const money = (n, d = 2) => Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const short = (a) => a ? a.slice(0, 6) + '…' + a.slice(-4) : '';
const wibClock = (ms) => new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' }) + ' WIB';
const ago = (ts) => {
  const s = Math.max(1, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return s + 's ago';
  if (s < 3600) return Math.round(s / 60) + 'm ago';
  if (s < 86400) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
};

const STALE_MS = 5 * 60 * 1000;
const wibHM = (ts) => new Date(ts).toLocaleTimeString('en-GB', { hour12: false, hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' });
const ageLabel = (ms) => {
  const m = Math.round(ms / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.floor(m / 60), r = m % 60;
  return `${h}h ${r}m ago`;
};
const cycleAge = () => (state.snapshot?.lastCycle ? Date.now() - state.snapshot.lastCycle : null);
const isStale = () => { const a = cycleAge(); return a != null && a > STALE_MS; };

function renderFreshness() {
  const lc = state.snapshot?.lastCycle;
  const bar = $('staleBar'), txt = $('staleText'), title = $('logTitle'), dot = $('logDot');
  if (!lc) {
    if (txt) txt.textContent = 'No agent snapshot loaded — the worker state file did not arrive, so the agent panels below are empty.';
    if (bar) bar.classList.add('on');
    return;
  }
  const age = Date.now() - lc;
  if (age > STALE_MS) {
    if (txt) txt.innerHTML = `<b>Data frozen</b> — last agent cycle ${wibHM(lc)} WIB (${ageLabel(age)}). Balances and swap history are live chain reads; no new agent activity is being logged.`;
    if (bar) bar.classList.add('on');
    if (title) title.textContent = `AGENT REASONING & EXECUTION LOG — LAST CYCLE ${wibHM(lc)} WIB`;
    if (dot) dot.style.background = 'var(--amber)';
    document.body.classList.add('is-stale');
  } else {
    if (bar) bar.classList.remove('on');
    if (title) title.textContent = `LIVE AGENT REASONING & TESTNET EXECUTION LOG — LAST CYCLE ${wibHM(lc)} WIB`;
    if (dot) dot.style.background = 'var(--blue)';
    document.body.classList.remove('is-stale');
  }
}

const DEX_ABI = parseAbi([
  'function price(address token) view returns (uint256)',
  'function tokenCount() view returns (uint256)',
  'event AgentSwap(address indexed agent, address indexed token, bool isBuy, uint256 amountIn, uint256 amountOut, uint256 priceE18, string reason)',
]);
const ERC20 = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function symbol() view returns (string)',
]);

const state = { cfg: null, live: {}, swaps: [], log: [], snapshot: null, market: null };
let lastStale = null;

function renderLoading() {
  const sk = (label) => `<div class="stat"><div class="ic">⋯</div><div>
      <div class="lbl">${label}</div><div class="val" style="color:#5b6a80">reading chain…</div></div></div>`;
  const st = $('stats'); if (st) st.innerHTML = sk('Total Agentic AUM') + sk('Active Agents') + sk('Volume (since launch)') + sk('Base Gas');
  const tx = $('txs'); if (tx) tx.innerHTML = `<div class="txrow"><div class="txd">reading chain…</div></div>`;
  const lg = $('log'); if (lg) lg.innerHTML = `<div class="logline"><span class="ts">[--:--:--]</span> connecting to Base Sepolia and loading the agent log…</div>`;
}

async function boot() {
  renderLoading();
  const cfg = await fetch('./config.json').then(r => r.json());
  state.cfg = cfg;
  const chain = defineChain({
    id: cfg.chainId,
    name: 'Base Sepolia',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpc] } },
    blockExplorers: { default: { name: 'Basescan', url: cfg.explorer } },
    contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
  });
  const client = createPublicClient({ chain, transport: http(cfg.rpc, { timeout: 20000, retryCount: 1 }) });
  state.client = client;

  $('walletaddr').textContent = short(cfg.deployer);
  const chip = $('walletChip');
  if (chip) {
    chip.href = cfg.explorer + '/address/' + cfg.deployer;
    chip.title = `Project treasury wallet ${cfg.deployer} on Base Sepolia. The six trading agents are separate wallets - open "Agent wallets" for their addresses.`;
  }
  $('netaddr').textContent = 'reading chain…';
  $('dexLink').textContent = short(cfg.dex);
  $('dexLink').href = cfg.explorer + '/address/' + cfg.dex;
  $('usdLink').textContent = short(cfg.usd);
  $('usdLink').href = cfg.explorer + '/address/' + cfg.usd;

  // static snapshot from the agent worker (market data + reasoning text)
  try { state.snapshot = await fetch('./data/state.json', { cache: 'no-store' }).then(r => r.json()); } catch (e) { state.snapshot = null; }
  try { state.log = await fetch('./data/log.json', { cache: 'no-store' }).then(r => r.json()); } catch (e) { state.log = []; }

  renderLog();
  await refreshChain();
  lastStale = isStale();
  setInterval(refreshChain, 15000);
  setInterval(() => {
    renderFreshness();
    const s = isStale();
    if (s !== lastStale) { lastStale = s; renderStats(); renderFleet(); }
  }, 10000);
  setInterval(async () => {
    try {
      state.snapshot = await fetch('./data/state.json', { cache: 'no-store' }).then(r => r.json());
      state.log = await fetch('./data/log.json', { cache: 'no-store' }).then(r => r.json());
      renderLog(); renderConviction(); drawChart(); renderFreshness();
      const s = isStale();
      if (s !== lastStale) { lastStale = s; renderStats(); renderFleet(); }
    } catch (e) {}
  }, 10000);
}

async function refreshChain() {
  const { client, cfg } = state;
  const syms = Object.keys(cfg.tokens);
  try {
    const [gasPrice, block] = await Promise.all([client.getGasPrice(), client.getBlockNumber()]);

    // one multicall for every price and balance the dashboard shows
    const calls = [];
    for (const s of syms) calls.push({ address: cfg.dex, abi: DEX_ABI, functionName: 'price', args: [cfg.tokens[s].address] });
    for (const a of cfg.agents) {
      calls.push({ address: cfg.usd, abi: ERC20, functionName: 'balanceOf', args: [a.address] });
      for (const s of syms) calls.push({ address: cfg.tokens[s].address, abi: ERC20, functionName: 'balanceOf', args: [a.address] });
    }
    const res = await client.multicall({ contracts: calls, allowFailure: true });
    const val = (i) => (res[i] && res[i].status === 'success' ? res[i].result : 0n);

    const prices = {};
    syms.forEach((s, i) => { prices[s] = Number(formatUnits(val(i), 18)); });
    state.live.prices = prices;

    let idx = syms.length;
    const per = [];
    for (const a of cfg.agents) {
      const usd = val(idx++);
      let value = Number(formatUnits(usd, cfg.usdDecimals || 6));
      const holds = {};
      for (const s of syms) {
        const n = Number(formatUnits(val(idx++), cfg.tokens[s].decimals || 6));
        holds[s] = n;
        value += n * prices[s];
      }
      per.push({ ...a, value, holds, pnl: value - Number(a.baselineUsd) });
    }
    state.live.agents = per;
    state.live.aum = per.reduce((s, a) => s + a.value, 0);
    state.live.baseline = per.reduce((s, a) => s + Number(a.baselineUsd), 0);
    state.live.gasPrice = Number(formatGwei(gasPrice));
    state.live.block = Number(block);

    // Walk the swap history in windows: start wide, fall back to small windows on
    // RPCs that cap eth_getLogs. The last block scanned is remembered per browser so
    // a refresh only asks for new blocks instead of replaying the whole history.
    const cursorKey = 'tas.logCursor.' + cfg.dex.toLowerCase();
    const saved = Number(localStorage.getItem(cursorKey) || 0);
    const fullScan = !(saved >= Number(cfg.deployBlock || 0)) || !state.swaps.length;
    let logs = [];
    let truncated = false;
    try {
      let start = fullScan ? BigInt(cfg.deployBlock || 0) : BigInt(saved) + 1n;
      const BIG = 5000n, SMALL = 199n;
      while (start <= block) {
        let size = BIG;
        for (;;) {
          const end = start + size - 1n > block ? block : start + size - 1n;
          try {
            logs = logs.concat(await client.getLogs({ address: cfg.dex, event: DEX_ABI[2], fromBlock: start, toBlock: end }));
            start = end + 1n;
            break;
          } catch (e) {
            if (size === SMALL) { console.error('swap log fetch failed', e); truncated = true; start = block + 1n; break; }
            size = SMALL;
          }
        }
      }
      if (!truncated) { try { localStorage.setItem(cursorKey, String(block)); } catch {} }
    } catch (e) { console.error('swap log fetch failed', e); truncated = true; }
    state.logTruncated = truncated;
    const fetched = logs.map((l) => ({
      agent: l.args.agent,
      token: l.args.token,
      sym: Object.keys(cfg.tokens).find((s) => cfg.tokens[s].address.toLowerCase() === l.args.token.toLowerCase()) || '?',
      isBuy: l.args.isBuy,
      amountIn: Number(formatUnits(l.args.amountIn, l.args.isBuy ? (cfg.usdDecimals||6) : (cfg.tokens[Object.keys(cfg.tokens).find(s=>cfg.tokens[s].address.toLowerCase()===l.args.token.toLowerCase())]?.decimals||6))),
      amountOut: Number(formatUnits(l.args.amountOut, l.args.isBuy ? (cfg.tokens[Object.keys(cfg.tokens).find(s=>cfg.tokens[s].address.toLowerCase()===l.args.token.toLowerCase())]?.decimals||6) : (cfg.usdDecimals||6))),
      price: Number(formatUnits(l.args.priceE18, 18)),
      reason: l.args.reason,
      hash: l.transactionHash,
      block: Number(l.blockNumber),
    }));
    // merge with what earlier refreshes already pulled, newest first, one row per tx
    const seen = new Set();
    state.swaps = [...fetched, ...(fullScan ? [] : state.swaps)]
      .filter((sw) => (seen.has(sw.hash) ? false : (seen.add(sw.hash), true)))
      .sort((a, b) => b.block - a.block);
    for (const sw of state.swaps) sw.fillPx = sw.isBuy ? sw.amountIn / sw.amountOut : sw.amountOut / sw.amountIn;
    // The tx list shows the local time of each swap, so the newest rows need a block
    // time. Cached per block, so a refresh only pays for the blocks it has not seen.
    const bt0 = state.blockTimes || (state.blockTimes = {});
    const need = state.swaps.slice(0, 12).filter((sw) => bt0[sw.block] == null).map((sw) => sw.block);
    await Promise.all(need.map((bn) => client.getBlock({ blockNumber: BigInt(bn) })
      .then((b) => { bt0[bn] = Number(b.timestamp) * 1000; })
      .catch(() => { bt0[bn] = 0; })));
    for (const sw of state.swaps.slice(0, 12)) if (sw.ts == null) sw.ts = bt0[sw.block] || null;

    // The chart annotations point at real fills, so they need the block time of
    // the newest tNVDA buy and sell. Block times never change, so cache them.
    const bt = state.blockTimes || (state.blockTimes = {});
    const anchors = [state.swaps.find((s) => s.isBuy && s.sym === 'tNVDA'), state.swaps.find((s) => !s.isBuy && s.sym === 'tNVDA')];
    for (const sw of anchors) {
      if (!sw) continue;
      if (bt[sw.block] == null) {
        try { const b = await client.getBlock({ blockNumber: BigInt(sw.block) }); bt[sw.block] = Number(b.timestamp) * 1000; }
        catch { bt[sw.block] = 0; }
      }
      sw.ts = bt[sw.block] || null;
    }

    const last = state.snapshot?.lastCycle ? Math.round((Date.now() - state.snapshot.lastCycle) / 60000) : null;
    $('netaddr').textContent = 'connected ' + short(cfg.deployer) + (last != null ? ` · last agent cycle ${last <= 0 ? 'just now' : last + 'm ago'}` : '');
    const dot = document.querySelector('.netbadge .dot');
    if (dot) dot.style.background = last != null && last > 5 ? 'var(--amber)' : 'var(--green)';
    renderStats(); renderFleet(); renderTokens(); renderTx(); renderAlloc(); renderConviction(); drawChart(); renderFreshness();
  } catch (e) {
    console.error('chain read failed', e);
    $('netaddr').textContent = 'RPC retry…';
  }
}

/* ---------------- stat cards ---------------- */
function renderStats() {
  const { aum, baseline, gasPrice, swaps } = state.live;
  const pct = baseline ? ((aum - baseline) / baseline) * 100 : 0;
  const vol = state.swaps.reduce((s, x) => s + (x.isBuy ? x.amountIn : x.amountOut), 0);
  const n = state.cfg.agents.length;
  const lc = state.snapshot?.lastCycle;
  const staleNow = isStale();
  $('stats').innerHTML = `
    <div class="stat"><div class="ic">▤</div><div>
      <div class="lbl">Total Agentic AUM</div>
      <div class="val">$${money(aum)}</div>
      <div class="sub ${pct >= 0 ? 'up' : 'down'}">(${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)</div></div></div>
    <div class="stat"><div class="ic">👤</div><div>
      <div class="lbl">Active Agents</div>
      <div class="val">${staleNow ? '0' : n} / ${n}</div>
      <div class="sub neu">${staleNow ? `idle · last cycle ${lc ? wibHM(lc) + ' WIB' : '—'}` : 'Autonomous'}</div></div></div>
    <div class="stat"><div class="ic">📈</div><div>
      <div class="lbl">Volume (since launch)</div>
      <div class="val">$${money(vol, 0)}</div>
      <div class="sub neu">${state.swaps.length} swaps on-chain</div></div></div>
    <div class="stat"><div class="ic">⛽</div><div>
      <div class="lbl">Base Gas</div>
      <div class="val">${gasPrice.toFixed(3)} Gwei</div>
      <div class="sub neu">(≈$${(gasPrice * 85391 * 1e-9 * 3000).toFixed(5)} per 85,391-gas swap @ $3k ETH)</div></div></div>`;
}

/* ---------------- fleet ---------------- */
function renderFleet() {
  const cfg = state.cfg, snap = state.snapshot?.agents || {};
  const staleNow = isStale();
  $('fleetCount').textContent = cfg.agents.length;
  $('fleet').innerHTML = state.live.agents.map((a) => {
    const st = snap[a.id] || {};
    const livePill = st.status === 'EXECUTED' ? ['exec', 'EXECUTED', st.txHash]
      : st.status === 'ERROR' ? ['err', 'ERROR']
      : st.status === 'COOLDOWN' ? ['cool', 'COOLDOWN']
      : st.status === 'SCANNING' ? ['run', 'SCANNING']
      : ['run', 'RUNNING'];
    const pill = staleNow ? ['stale', 'STALE · ' + (state.snapshot?.lastCycle ? wibHM(state.snapshot.lastCycle) + ' WIB' : 'no cycle')] : livePill;
    const pnl = a.pnl;
    return `<div class="agent">
      <div class="arow"><div class="aname">${a.name}</div>
        <div class="apnl ${pnl >= 0 ? 'up' : 'down'}">${pnl >= 0 ? '+' : '−'}$${money(Math.abs(pnl), 0)}</div></div>
      <div class="tags"><span class="tglbl">Targets:</span>${a.targets.map((t) => `<span class="tag">${t}</span>`).join('')}
        <span class="tglbl" style="margin-left:auto">PnL since launch</span></div>
      <div style="margin-top:7px"><span class="pill ${pill[0]}">[ ${pill[1]}${pill[2] ? ' • ' + short(pill[2]) : ''} ]</span></div>
    </div>`;
  }).join('');

  // telemetry: real trade counts from chain
  const byAgent = {};
  for (const s of state.swaps) byAgent[s.agent.toLowerCase()] = (byAgent[s.agent.toLowerCase()] || 0) + 1;
  const trades = state.swaps.length;
  const rz = state.snapshot?.realised;
  $('tTrades').textContent = trades;
  const rt = rz?.roundTrips || 0;
  $('tWin').textContent = rz && rt ? Math.round(rz.winRate * 100) + '%' : 'n/a';
  const tWinEl = $('tWin');
  if (tWinEl) tWinEl.title = rt
    ? `${rz.wins}W / ${rz.losses}L over ${rt} completed round trips. A round trip is a position that went from zero back to zero; the ${rz.fills} partial exit fills are counted separately.`
    : 'no completed round trips yet — a round trip needs a position to go flat again';
  const sharpeVal = (rz && rt >= 5 && rz.sharpe != null) ? rz.sharpe : null;
  $('tSharpe').textContent = sharpeVal != null ? sharpeVal.toFixed(2) : 'n/a';
  $('tSharpe').title = sharpeVal != null ? `mean/sd of per-round-trip returns over ${rt} completed round trips` : `needs 5 completed round trips (have ${rt})`;
  const tReal = $('tReal');
  if (tReal) {
    tReal.textContent = rz && rz.fills ? (rz.realisedUsd >= 0 ? '+' : '-') + '$' + money(Math.abs(rz.realisedUsd)) : '—';
    tReal.style.color = rz && rz.fills ? (rz.realisedUsd >= 0 ? '#007a52' : '#c62f34') : '';
    tReal.title = rz && rz.fills ? `FIFO realised over ${rz.fills} exit fills: each fill is priced against the lots it actually consumed, entered at their real fill prices.` : '';
  }
  const note = $('telNote');
  if (note) note.textContent = rz && rz.fills
    ? `${rt} completed round trip${rt === 1 ? '' : 's'} · ${rz.fills} partial exit fills · FIFO cost basis from real fills`
    : 'FIFO ledger built from on-chain fills';
}

/* ---------------- token cards ---------------- */
function renderTokens() {
  const m = state.snapshot?.market;
  $('tokens').innerHTML = Object.keys(state.cfg.tokens).map((s) => {
    const px = state.live.prices[s];
    const spot = m?.spot?.[s];
    const chg = m?.change?.[s];
    const href = state.cfg.explorer + '/token/' + state.cfg.tokens[s].address;
    return `<a class="tok" href="${href}" target="_blank" rel="noopener" title="Open ${s} on Basescan"><div class="sym">${s}</div>
      <div class="px">$${money(px)} <span style="font-size:9px;font-weight:700;color:var(--muted)">POOL</span></div>
      <div class="tv">Spot (Yahoo) $${spot ? money(spot) : '—'} · ${chg ? (chg > 0 ? '+' : '') + chg + '%' : '—'}</div>
      <canvas class="spark" data-sym="${s}" width="260" height="52" role="img" aria-label="${s} price sparkline"></canvas></a>`;
  }).join('');
  // sparklines from the real candle series
  for (const el of document.querySelectorAll('canvas.spark')) {
    const cs = m?.candles?.[el.dataset.sym] || [];
    const ctx = el.getContext('2d');
    const w = el.width, h = el.height;
    ctx.clearRect(0, 0, w, h);
    if (!cs.length) continue;
    const vals = cs.map((c) => c.c);
    const lo = Math.min(...vals), hi = Math.max(...vals);
    const up = vals.at(-1) >= vals[0];
    ctx.strokeStyle = up ? '#00a06b' : '#e5484d';
    ctx.lineWidth = 2;
    ctx.beginPath();
    vals.forEach((v, i) => {
      const x = (i / (vals.length - 1)) * (w - 4) + 2;
      const y = h - 4 - ((v - lo) / (hi - lo || 1)) * (h - 8);
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    });
    ctx.stroke();
  }
}

/* ---------------- execution log ---------------- */
function renderLog() {
  const box = $('log');
  const lines = [...state.log].slice(-60);
  const html = lines.map((l) => {
    const t = new Date(l.ts).toLocaleTimeString('en-GB', { hour12: false, timeZone: 'Asia/Jakarta' }) + ' WIB';
    let text = String(l.text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    text = text.replace(/\[(A\d)\]/g, '<span class="ag">[$1]</span>');
    text = text.replace(/(tx confirmed [0-9a-fx.]+)/i, '<span class="ok">$1</span>');
    text = text.replace(/(error[^<]*)/i, '<span class="err">$1</span>');
    return `<div class="logline"><span class="ts">[${t}]</span> ${text}</div>`;
  }).join('');
  if (box.innerHTML === html) return;
  // only follow new lines when the reader is already at the bottom
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.innerHTML = html;
  if (nearBottom) box.scrollTop = box.scrollHeight;
}

/* ---------------- recent txs ---------------- */
function renderTx() {
  const rows = state.swaps.slice(0, 12);
  $('txs').innerHTML = rows.length ? rows.map((s) => {
    const ts = s.ts || null;
    return `<div class="txrow">
      <div><div class="txl ${s.isBuy ? 'buy' : 'sell'}">${s.isBuy ? 'BUY' : 'SELL'} ${s.sym}</div>
      <div class="txd">${money(s.isBuy ? s.amountOut : s.amountIn, 2)} ${s.isBuy ? s.sym : s.sym} ($${money(s.isBuy ? s.amountIn : s.amountOut, 2)})</div></div>
      <div class="txr"><div class="ago">${s.ts ? wibClock(s.ts) : short(s.agent)}</div>
      <a class="ok" href="${state.cfg.explorer}/tx/${s.hash}" target="_blank" rel="noopener">[SUCCESS • ${short(s.hash)}]</a></div>
    </div>`;
  }).join('') : `<div class="txrow"><div class="txd">No swaps yet — the fleet is warming up.</div></div>`;
}

/* ---------------- conviction + allocation ---------------- */
function renderConviction() {
  const m = state.snapshot?.market;
  const c = m?.conviction ?? 50;
  const pct = Math.max(2, Math.min(98, c));
  const cv = $('conviction'), ctx = cv.getContext('2d');
  const w = cv.width, h = cv.height, cx = w / 2, cy = h / 2, r = w * 0.38;
  ctx.clearRect(0, 0, w, h);
  ctx.lineWidth = w * 0.13;
  ctx.strokeStyle = '#eef1f6';
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
  const grad = ctx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, '#1a56f0'); grad.addColorStop(1, '#5b8bff');
  ctx.strokeStyle = grad;
  ctx.lineCap = 'round';
  ctx.beginPath(); ctx.arc(cx, cy, r, -Math.PI / 2, -Math.PI / 2 + (pct / 100) * Math.PI * 2); ctx.stroke();
  $('convPct').textContent = Math.round(pct) + '%';
  const bull = pct >= 55, bear = pct <= 45;
  $('convCap').innerHTML = (bull ? 'BULLISH' : bear ? 'BEARISH' : 'NEUTRAL') + '<br>CONVICTION';
  const news = m?.news?.tNVDA;
  $('convCheck').innerHTML = `
    <div><span class="ck">✓</span>Headline Sentiment: ${news && (news.pos + news.neg) > 0 ? (news.score > 0 ? 'Positive' : news.score < 0 ? 'Negative' : 'Mixed') + ' (' + news.pos + '/' + news.neg + ')' : 'no headlines this cycle'}</div>
    <div><span class="ck">✓</span>Pool price: live from the DEX contract, ${state.live.prices ? '$' + money(state.live.prices.tNVDA) : '—'}</div>
    <div><span class="ck">✓</span>Execution: ${state.swaps.length} on-chain swaps</div>`;
}

function renderAlloc() {
  const agents = state.live.agents || [];
  const tot = { tUSD: 0 };
  for (const s of Object.keys(state.cfg.tokens)) tot[s] = 0;
  for (const a of agents) {
    tot.tUSD += Math.max(0, a.value - Object.entries(a.holds).reduce((x, [k, v]) => x + v * state.live.prices[k], 0));
    for (const [k, v] of Object.entries(a.holds)) tot[k] += v * state.live.prices[k];
  }
  const entries = Object.entries(tot).filter(([, v]) => v > 1).sort((a, b) => b[1] - a[1]);
  const sum = entries.reduce((s, [, v]) => s + v, 0) || 1;
  const colors = ['#1a56f0', '#3f7bff', '#7ea2ff', '#b9ccff', '#94a3b8'];
  const cv = $('alloc'), ctx = cv.getContext('2d');
  const w = cv.width, h = cv.height, cx = w / 2, cy = h / 2, r = w * 0.4;
  ctx.clearRect(0, 0, w, h);
  let ang = -Math.PI / 2;
  entries.forEach(([k, v], i) => {
    const a2 = ang + (v / sum) * Math.PI * 2;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.arc(cx, cy, r, ang, a2); ctx.closePath();
    ctx.fillStyle = colors[i % colors.length]; ctx.fill();
    ang = a2;
  });
  ctx.beginPath(); ctx.arc(cx, cy, r * 0.55, 0, Math.PI * 2); ctx.fillStyle = '#fff'; ctx.fill();
  $('allocLegend').innerHTML = entries.map(([k, v], i) =>
    `<div><i style="background:${colors[i % colors.length]}"></i>${k === 'tUSD' ? 'tUSD (cash)' : k}<span>${Math.round((v / sum) * 100)}%</span></div>`).join('');
}

/* ---------------- candlestick chart ---------------- */
function drawChart() {
  const m = state.snapshot?.market;
  const cs = m?.candles?.tNVDA || [];
  const cv = $('chart');
  const dpr = window.devicePixelRatio || 1;
  const cssW = cv.clientWidth, cssH = 288;
  if (cv.width !== Math.round(cssW * dpr)) { cv.width = Math.round(cssW * dpr); cv.height = Math.round(cssH * dpr); }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const W = cssW, H = cssH;
  ctx.clearRect(0, 0, W, H);

  const padL = 8, padR = 58, padT = 14, padB = 26;
  const iw = W - padL - padR, ih = H - padT - padB;

  if (!cs.length) {
    ctx.fillStyle = '#5b6a80'; ctx.font = '13px -apple-system,sans-serif';
    ctx.fillText('Waiting for the first market snapshot…', padL + 10, padT + 30);
    return;
  }
  const pool = state.live.prices?.tNVDA;
  const prices = cs.map((c) => c.c).concat(pool ? [pool] : []);
  const lo = Math.min(...prices), hi = Math.max(...prices);
  const pad = (hi - lo) * 0.18 || 1;
  const y0 = lo - pad, y1 = hi + pad;
  const y = (v) => padT + ih - ((v - y0) / (y1 - y0)) * ih;
  const bw = iw / cs.length;

  // grid + right axis
  ctx.strokeStyle = '#eef1f6'; ctx.fillStyle = '#5b6a80'; ctx.font = '10px -apple-system,sans-serif'; ctx.lineWidth = 1;
  for (let i = 0; i <= 5; i++) {
    const v = y0 + ((y1 - y0) * i) / 5, yy = y(v);
    ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + iw, yy); ctx.stroke();
    ctx.fillText('$' + v.toFixed(2), padL + iw + 6, yy + 3);
  }
  // time axis
  cs.forEach((c, i) => {
    if (i % Math.ceil(cs.length / 7) !== 0) return;
    const d = new Date(c.t);
    ctx.fillText(d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Jakarta' }) + ' WIB', padL + i * bw, H - 8);
  });

  // candles
  cs.forEach((c, i) => {
    const x = padL + i * bw + bw / 2;
    const up = c.c >= c.o;
    ctx.strokeStyle = up ? '#00a06b' : '#e5484d';
    ctx.fillStyle = up ? '#00a06b' : '#e5484d';
    ctx.beginPath(); ctx.moveTo(x, y(c.h)); ctx.lineTo(x, y(c.l)); ctx.stroke();
    const top = y(Math.max(c.o, c.c)), bot = y(Math.min(c.o, c.c));
    ctx.fillRect(x - Math.max(1.5, bw * 0.32), top, Math.max(3, bw * 0.64), Math.max(1.5, bot - top));
  });

  // moving average
  ctx.strokeStyle = '#2f6bff'; ctx.lineWidth = 1.6; ctx.beginPath();
  cs.forEach((c, i) => {
    const s = cs.slice(Math.max(0, i - 19), i + 1);
    const ma = s.reduce((a, b) => a + b.c, 0) / s.length;
    const x = padL + i * bw + bw / 2;
    i ? ctx.lineTo(x, y(ma)) : ctx.moveTo(x, y(ma));
  });
  ctx.stroke();

  // live pool price line
  if (pool) {
    const yy = y(pool);
    ctx.setLineDash([4, 4]); ctx.strokeStyle = '#1a56f0'; ctx.lineWidth = 1.4;
    ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + iw, yy); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = '#1a56f0';
    ctx.fillRect(padL + iw + 2, yy - 8, padR - 8, 16);
    ctx.fillStyle = '#fff'; ctx.font = 'bold 10px -apple-system,sans-serif';
    ctx.fillText('$' + pool.toFixed(2), padL + iw + 6, yy + 3.5);
  }

  // last agent buy -> annotation, take-profit at +4.5%
  const lastBuy = state.swaps.find((s) => s.isBuy && s.sym === 'tNVDA');
  if (lastBuy) {
    const buyPx = lastBuy.fillPx || lastBuy.price;
    const idx = candleIndexFor(lastBuy.ts, cs);
    const x = padL + idx * bw + bw / 2, yy = y(buyPx);
    ctx.fillStyle = '#1a56f0';
    const label = `AGENT BUY @ $${buyPx.toFixed(2)} [${short(lastBuy.hash)}]`;
    ctx.font = 'bold 10px -apple-system,sans-serif';
    const tw = ctx.measureText(label).width + 14;
    const buyBoxX = Math.min(Math.max(padL, x - 6), padL + iw - tw - 2);
    let buyBoxY = yy + 8;
    if (buyBoxY + 18 > padT + ih) buyBoxY = yy - 26;
    ctx.fillRect(buyBoxX, buyBoxY, tw, 18);
    ctx.fillStyle = '#fff'; ctx.fillText(label, buyBoxX + 7, buyBoxY + 12.5);
    ctx.strokeStyle = '#1a56f0'; ctx.beginPath(); ctx.moveTo(x, yy); ctx.lineTo(x, buyBoxY + (buyBoxY < yy ? 18 : 0)); ctx.stroke();

    const lastSell = state.swaps.find((s) => !s.isBuy && s.sym === 'tNVDA');
    if (lastSell) {
      const sellPx = lastSell.fillPx || lastSell.price;
      const sx = padL + candleIndexFor(lastSell.ts, cs) * bw + bw / 2, sy = y(sellPx);
      ctx.fillStyle = '#c62f34';
      const sl = `AGENT TRIM @ $${sellPx.toFixed(2)} [${short(lastSell.hash)}]`;
      ctx.font = 'bold 10px -apple-system,sans-serif';
      const sw = ctx.measureText(sl).width + 14;
      const bx = Math.min(Math.max(padL, sx - sw / 2), padL + iw - sw - 2);
      let by = sy - 26;
      if (Math.abs(by - buyBoxY) < 22) by = Math.min(buyBoxY - 24, padT + 2);
      ctx.fillRect(bx, by, sw, 18);
      ctx.fillStyle = '#fff'; ctx.fillText(sl, bx + 7, by + 12.5);
      ctx.strokeStyle = '#c62f34'; ctx.beginPath(); ctx.moveTo(sx, sy); ctx.lineTo(sx, by + 18); ctx.stroke();
    }
    const tp = buyPx * 1.045;
    if (tp < y1) {
      const ty = y(tp);
      ctx.fillStyle = '#00a06b';
      const tl = `AGENT TAKE-PROFIT @ $${tp.toFixed(2)}`;
      const tw2 = ctx.measureText(tl).width + 14;
      ctx.fillRect(padL + iw - tw2 - 6, ty - 9, tw2, 18);
      ctx.fillStyle = '#fff'; ctx.fillText(tl, padL + iw - tw2, ty + 3.5);
      ctx.setLineDash([3, 3]); ctx.strokeStyle = '#00a06b';
      ctx.beginPath(); ctx.moveTo(padL, ty); ctx.lineTo(padL + iw, ty); ctx.stroke(); ctx.setLineDash([]);
    }
  }

  // header numbers
  const spot = m?.spot?.tNVDA, chg = m?.change?.tNVDA;
  $('price').textContent = pool ? '$' + money(pool) : '—';
  $('chg').textContent = chg ? `(${Number(chg) > 0 ? '+' : ''}${chg}%)` : '';
  $('chg').className = 'chg ' + (Number(chg) >= 0 ? 'up' : 'down');
  $('hl').textContent = `Spot $${spot ? money(spot) : '—'} · High $${Math.max(...cs.map((c) => c.h)).toFixed(2)} · Low $${Math.min(...cs.map((c) => c.l)).toFixed(2)}`;
}

// Which candle does a fill belong to? Candles are 5-minute bars; a fill after the
// last bar (the US close) snaps to the newest bar rather than inventing a position.
function candleIndexFor(ts, cs) {
  if (!ts || !cs.length) return cs.length - 1;
  let best = cs.length - 1, bestD = Infinity;
  cs.forEach((c, i) => { const d = Math.abs(c.t - ts); if (d < bestD) { bestD = d; best = i; } });
  return best;
}

/* ---------------- modals ---------------- */
const modal = $('modal'), sheet = $('sheet');
modal.addEventListener('click', (e) => { if (e.target === modal) closeSheet(); });
let lastFocused = null;
const FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),select,textarea,[tabindex]:not([tabindex="-1"])';
function closeSheet() {
  modal.classList.remove('on');
  document.body.style.overflow = '';
  if (lastFocused && typeof lastFocused.focus === 'function') lastFocused.focus();
}
function openSheet(html) {
  lastFocused = document.activeElement;
  sheet.innerHTML = `<button class="close" aria-label="Close dialog" onclick="document.getElementById('modal').classList.remove('on');document.body.style.overflow=''">✕</button>` + html;
  modal.classList.add('on');
  document.body.style.overflow = 'hidden';
  const first = sheet.querySelector(FOCUSABLE);
  if (first) first.focus();
}
modal.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { e.preventDefault(); closeSheet(); return; }
  if (e.key !== 'Tab') return;
  const items = Array.from(sheet.querySelectorAll(FOCUSABLE)).filter((el) => el.offsetParent !== null);
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});

$('btnDeploy').addEventListener('click', () => {
  openSheet(`<h3>The fleet's six agent wallets</h3>
    <p>Each agent is a separate Base Sepolia EOA with its own gas and inventory. Click any address to see its swaps on Basescan.</p>
    <ul>${state.cfg.agents.map((a) => `<li><b>${a.name}</b><br><a href="${state.cfg.explorer}/address/${a.address}" target="_blank" rel="noopener"><code>${a.address}</code></a></li>`).join('')}</ul>
    <p>New agents are added by re-running the worker's <code>setup-agents.mjs</code> with an extra strategy entry; the dashboard picks them up on the next refresh.</p>`);
});
$('btnChecklist').addEventListener('click', () => {
  openSheet(`<h3>Submission checklist — Agentic Stock Finance</h3>
    <ul>
      <li>Public X post with the video demo, tagging <code>@buildonbase</code></li>
      <li>Official submission form: post link + track = Agentic Stock Finance</li>
      <li>Live URL: this dashboard</li>
      <li>Contracts on Base Sepolia: DEX <a href="${state.cfg.explorer}/address/${state.cfg.dex}" target="_blank" rel="noopener"><code>${short(state.cfg.dex)}</code></a>, tUSD <a href="${state.cfg.explorer}/address/${state.cfg.usd}" target="_blank" rel="noopener"><code>${short(state.cfg.usd)}</code></a></li>
    </ul>
    <p>Deadline: 12 Dec 2026, 23:59 UTC (13 Dec, 06:59 WIB).</p>`);
});

boot();

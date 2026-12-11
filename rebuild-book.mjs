// Rebuilds book.json from chain history: every AgentSwap replayed through the same
// FIFO ledger the worker uses. Entry cost = the price the fill happened at; the
// inventory that existed before the first swap is marked at the pool seed price.
import { createPublicClient, http, formatUnits, parseAbi } from 'viem';
import { baseSepolia } from 'viem/chains';
import fs from 'fs';
import { emptyBook, addLot, sellFifo, stats } from './ledger.mjs';

const pub = createPublicClient({ chain: baseSepolia, transport: http('https://base-sepolia-rpc.publicnode.com') });
const art = JSON.parse(fs.readFileSync('artifacts.json','utf8'));
const dep = JSON.parse(fs.readFileSync('deployment.json','utf8'));
const dex = JSON.parse(fs.readFileSync('dex.json','utf8')).dex;
const cfg = JSON.parse(fs.readFileSync('web/config.json','utf8'));
const { agents } = JSON.parse(fs.readFileSync('agents.json','utf8'));
const UDEC = dep.usdDecimals ?? 6;
const SDEC = (s) => dep.tokens[s].decimals ?? 6;
const SYMS = Object.keys(dep.tokens);
const symOf = (a) => SYMS.find((s) => dep.tokens[s].address.toLowerCase() === a.toLowerCase());
const ABI = parseAbi([
  'event AgentSwap(address indexed agent, address indexed token, bool isBuy, uint256 amountIn, uint256 amountOut, uint256 priceE18, string reason)',
  'event PoolSeeded(address indexed token, uint256 stock, uint256 usd, uint256 priceE18)',
]);
const latest = await pub.getBlockNumber();
async function scan(event, from) {
  let out = [], start = BigInt(from), failed = 0;
  while (start <= latest) {
    const end = start + 4999n > latest ? latest : start + 4999n;
    try { out = out.concat(await pub.getLogs({ address: dex, event, fromBlock: start, toBlock: end })); start = end + 1n; }
    catch { failed++; start = end + 1n; }
  }
  return { out, failed };
}
const seeded = await scan(ABI[1], cfg.deployBlock);
const swapLogs = await scan(ABI[0], cfg.deployBlock);
const seedPx = {};
for (const l of seeded.out) seedPx[symOf(l.args.token)] = Number(formatUnits(l.args.priceE18, 18));
const evs = swapLogs.out.map((l) => {
  const sym = symOf(l.args.token);
  const rawIn = Number(formatUnits(l.args.amountIn, l.args.isBuy ? UDEC : SDEC(sym)));
  const rawOut = Number(formatUnits(l.args.amountOut, l.args.isBuy ? SDEC(sym) : UDEC));
  return { block: Number(l.blockNumber), idx: l.logIndex, agent: l.args.agent.toLowerCase(), sym, isBuy: l.args.isBuy,
           stock: l.args.isBuy ? rawOut : rawIn, usd: l.args.isBuy ? rawIn : rawOut, hash: l.transactionHash,
           reason: l.args.reason };
}).sort((a, b) => a.block - b.block || a.idx - b.idx);

// initial inventory = current balance minus every delta in the event stream
const initial = {};
for (const a of agents) {
  const id = a.address.toLowerCase();
  initial[id] = {};
  for (const s of SYMS) {
    const v = await pub.readContract({ address: dep.tokens[s].address, abi: art.MockToken.abi, functionName:'balanceOf', args:[a.address] });
    let q = Number(formatUnits(v, SDEC(s)));
    for (const e of evs) if (e.agent === id && e.sym === s) q -= e.isBuy ? e.stock : -e.stock;
    initial[id][s] = Math.max(0, q);
  }
}

const book = emptyBook();
book.init = true;
const idOf = Object.fromEntries(agents.map((a) => [a.address.toLowerCase(), a.id]));
// the inventory that predates the first swap was on the books when the pool opened:
// timestamp it with the first swap's block time, not with a block number
const firstBlock = await pub.getBlock({ blockNumber: BigInt(evs[0].block) });
const firstAt = Number(firstBlock.timestamp) * 1000;
for (const [addr, syms] of Object.entries(initial)) {
  for (const [sym, q] of Object.entries(syms)) if (q > 1e-9) addLot(book, idOf[addr], sym, q, seedPx[sym], firstAt);
}
const blockTimes = {};
for (const e of evs) {
  const id = idOf[e.agent];
  if (blockTimes[e.block] == null) {
    const b = await pub.getBlock({ blockNumber: BigInt(e.block) });
    blockTimes[e.block] = Number(b.timestamp) * 1000;
  }
  if (e.isBuy) addLot(book, id, e.sym, e.stock, e.usd / e.stock, blockTimes[e.block]);
  else sellFifo(book, id, e.sym, e.stock, e.usd, blockTimes[e.block], e.hash, e.reason);
}
const st = stats(book);
fs.writeFileSync('book.json', JSON.stringify({ ...book, closed: book.closed.slice(-2000), roundTrips: book.roundTrips.slice(-500) }, null, 1));
console.log('rebuilt book.json from', evs.length, 'swaps');
console.log('fills', st.fills, '| round trips', st.roundTrips, '| wins', st.wins, '| realised $' + st.realisedUsd.toFixed(2), '| sharpe', st.sharpe);
for (const r of book.roundTrips) console.log(`  ${r.agent} ${r.sym} ${r.fills} fills qty ${r.qty.toFixed(3)} $${r.pnlUsd.toFixed(2)} (${(r.pnlPct*100).toFixed(2)}%)`);

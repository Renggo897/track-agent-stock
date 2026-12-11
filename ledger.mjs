// FIFO position ledger. One source of truth for cost basis, realised PnL and
// completed round trips, shared by the worker and the chain rebuild script.
//
// book = {
//   lots:      { [agentId]: { [sym]: [{ qty, px, at }] } },
//   closed:    [ { at, agent, sym, qty, costUsd, proceedsUsd, pnlUsd, pnlPct, hash, reason } ],
//   roundTrips:[ { at, agent, sym, qty, costUsd, proceedsUsd, pnlUsd, pnlPct, fills, hashes, openedAt } ],
//   init:      bool
// }
// A fill is one swap. A round trip is a position that left zero and came back to zero.

export function emptyBook() {
  return { lots: {}, closed: [], roundTrips: [], init: false };
}

export function upgradeBook(b) {
  const book = { ...emptyBook(), ...(b || {}) };
  book.lots = book.lots || {};
  book.closed = Array.isArray(book.closed) ? book.closed : [];
  book.roundTrips = Array.isArray(book.roundTrips) ? book.roundTrips : [];
  return book;
}

export function lotsOf(book, agentId, sym) {
  book.lots[agentId] = book.lots[agentId] || {};
  book.lots[agentId][sym] = book.lots[agentId][sym] || [];
  return book.lots[agentId][sym];
}

export function qtyOf(book, agentId, sym) {
  return lotsOf(book, agentId, sym).reduce((s, l) => s + l.qty, 0);
}

// weighted average of the open lots, used for display and for TP/SL decisions
export function basisOf(book, agentId, sym) {
  const L = lotsOf(book, agentId, sym);
  const qty = L.reduce((s, l) => s + l.qty, 0);
  const cost = L.reduce((s, l) => s + l.qty * l.px, 0);
  const openedAt = L.length ? L[0].at : 0;
  return { qty, priceUsd: qty > 0 ? cost / qty : 0, openedAt };
}

export function addLot(book, agentId, sym, qty, px, at) {
  if (!(qty > 0) || !(px > 0)) return;
  lotsOf(book, agentId, sym).push({ qty, px, at });
}

// Consume lots oldest first. Returns the matched quantity, its cost, and whether
// this fill closed the position (which makes it a completed round trip).
export function sellFifo(book, agentId, sym, qty, proceedsUsd, at, hash, reason) {
  const L = lotsOf(book, agentId, sym);
  let left = qty, cost = 0, matched = 0;
  const usedLots = [];
  while (left > 1e-12 && L.length) {
    const lot = L[0];
    const take = Math.min(lot.qty, left);
    cost += take * lot.px;
    usedLots.push({ qty: take, px: lot.px, at: lot.at });
    matched += take;
    left -= take;
    lot.qty -= take;
    if (lot.qty <= 1e-12) L.shift();
  }
  if (!(matched > 0)) return { matched: 0, cost: 0, pnlUsd: 0, closedPosition: false };
  const matchedProceeds = proceedsUsd * (matched / qty);
  const pnlUsd = matchedProceeds - cost;
  const fill = { at, agent: agentId, sym, qty: matched, costUsd: cost, proceedsUsd: matchedProceeds,
                 pnlUsd, pnlPct: matchedProceeds / cost - 1, hash, reason };
  book.closed.push(fill);
  const stillOpen = qtyOf(book, agentId, sym) > 1e-9;
  let roundTrip = null;
  if (!stillOpen) {
    // every fill since this position left zero belongs to the round trip
    const startAt = usedLots[0]?.at || at;
    const since = book.closed.filter((c) => c.agent === agentId && c.sym === sym && c.at >= startAt);
    const costUsd = since.reduce((s, c) => s + c.costUsd, 0);
    const proceeds = since.reduce((s, c) => s + c.proceedsUsd, 0);
    const qtyAll = since.reduce((s, c) => s + c.qty, 0);
    roundTrip = { at, agent: agentId, sym, qty: qtyAll, costUsd, proceedsUsd: proceeds,
                  pnlUsd: proceeds - costUsd, pnlPct: costUsd ? proceeds / costUsd - 1 : 0,
                  fills: since.length, hashes: since.map((c) => c.hash), openedAt: startAt };
    book.roundTrips.push(roundTrip);
  }
  return { matched, cost, pnlUsd, closedPosition: !stillOpen, roundTrip, fill };
}

export function stats(book) {
  const fills = book.closed;
  const rts = book.roundTrips;
  const realised = fills.reduce((s, c) => s + c.pnlUsd, 0);
  const wins = rts.filter((r) => r.pnlUsd > 0);
  const losses = rts.filter((r) => r.pnlUsd <= 0);
  const rets = rts.map((r) => r.pnlPct);
  const mean = rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : 0;
  const sd = rets.length ? Math.sqrt(rets.reduce((s, r) => s + (r - mean) ** 2, 0) / rets.length) : 0;
  return {
    fills: fills.length,
    roundTrips: rts.length,
    wins: wins.length,
    losses: losses.length,
    winRate: rts.length ? wins.length / rts.length : null,
    realisedUsd: realised,
    avgWinUsd: wins.length ? wins.reduce((s, r) => s + r.pnlUsd, 0) / wins.length : 0,
    avgLossUsd: losses.length ? losses.reduce((s, r) => s + r.pnlUsd, 0) / losses.length : 0,
    sharpe: rts.length >= 5 && sd > 0 ? mean / sd : null,
  };
}

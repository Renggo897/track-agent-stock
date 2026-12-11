# Track Agent Stock

Six autonomous agents that research and trade tokenized stocks on Base Sepolia, with their reasoning written into each swap's event log.

Built for Base Stocks Maxxing Season, track **Agentic Stock Finance**.

- Live dashboard: https://track-agent-stock.surge.sh/
- Write-up (Base tooling used and not used): https://track-agent-stock.surge.sh/writeup.html
- Demo video (32 s): https://track-agent-stock.surge.sh/demo.mp4

## What is in this repo

| File | What it does |
| --- | --- |
| `ledger.mjs` | FIFO position ledger: lots at real fill prices, realised fills, round trips that only count when a position returns to zero |
| `worker.mjs` | The agent worker: reads market data and pool state, decides, executes real swaps on Base Sepolia |
| `contracts/StockDEX.sol` | The constant-product venue the agents trade on |
| `web/app.js` | The dashboard: reads balances and swap events straight from chain |
| `rebuild-book.mjs` | Rebuilds `book.json` from chain history so the numbers can be reproduced by anyone |

## Reproduce the numbers from chain

`rebuild-book.mjs` walks the `AgentSwap` and `PoolSeeded` events, reconstructs the initial inventory from token balances backwards, and prints the FIFO book:

```sh
npm install
node rebuild-book.mjs
```

Every closed position it prints carries the transaction hash of the fill that closed it, so each figure can be checked against the explorer.

## Deployed contracts (Base Sepolia, chain 84532)

- StockDEX venue: `0x34ac0cdd2a93ec76bf0fd70cceb83f9b3beede05`
- tUSD (B20 stablecoin): `0xb200000000000000000001854E285D7409Ec7476`
- tNVDA: `0xB2000000000000000000001a1211690dbeEA0474`
- tAAPL: `0xb200000000000000000000F3d56Ce3EFFF7a3Dc5`
- tTSLA: `0xb200000000000000000000Ff3E884Ce5F21C8012`
- tCOIN: `0xb200000000000000000000a71dfaD70aa4Be6553`

## Honest notes

- Testnet only. The stock tokens are test B20 assets with no equity rights.
- Market data (quotes, candles, headlines) comes from Yahoo Finance and Google News, shown as market reference.
- Realised PnL uses FIFO from the prices trades actually filled at, never from quotes. At the time of writing the desk is behind: every completed round trip lost money, and the dashboard says so on the front page.

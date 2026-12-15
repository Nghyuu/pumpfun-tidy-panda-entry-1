# Seasoned Pullback-Reclaim — pump.fun 6H Paper Trading

[![make.fun bounty](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Nghyuu/pumpfun-tidy-panda-entry-1/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5/Nghyuu/pumpfun-tidy-panda-entry-1/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-pump-fun-6h-paper-trading-608f15d5)

A deterministic stdin/stdout bot for the `agent-fun/replay/v2` pump.fun replay
harness (10 SOL paper capital, max 5 open positions, buys capped at 1% of a
coin's real SOL reserve, 2-slot latency, ~125 bps curve fees each way).
`main.ts` holds the strategy; `vendor/makefun-bot.ts` is the kit-provided
protocol shim. No network, no clock reads, no randomness — all timing comes
from event `block_time` values, so two runs on the same data agree exactly.

## Strategy

Most fresh pump.fun coins die within minutes, and a round trip here costs
roughly 2.5% in curve fees plus price impact, so chasing launches (or buying
every dip) starts underwater. This bot instead trades only coins that have
already proven a market exists, and only after a pullback shows signs of
being reclaimed:

- **Seasoned gate.** A coin must be at least ~7 minutes old with ≥45 trades,
  ≥20 distinct buyers, ≥18 SOL of observed buy volume, and ≥11 SOL of real
  reserves (so a meaningful order fits under the 1%-of-real-reserve cap),
  without its liquidity having mostly drained versus its peak.
- **Pullback shape.** Price must be 8–32% below its local high of the last
  45 minutes — a real pullback, not a coin at its peak and not a corpse —
  and at least 6% above the trough since that high.
- **Reclaim confirmation.** Price back above its fast (2.5-minute) EMA, and
  fresh buy flow over the last 150 seconds at least 1.4× sell flow with real
  money behind it, while refusing moves that have already run >28% in that
  window (no chasing spikes).
- **Sizing.** 0.15–0.35 SOL scaled by reserve depth, always ≤90% of the
  harness size cap, at most 5 concurrent positions, per-mint re-entry
  cooldown after an exit, and a preference for mints not yet traded.
- **Exits.** Tiered take-profits (+22% sells 40%, +45% sells half the rest),
  a trailing stop armed after +15% (sell on a 12% drop from peak), a −7%
  hard stop-loss, a 25-minute time stop if the trade is not working, a
  70-minute max hold, plus dead-coin and liquidity-collapse exits.

## Guardrails

The entry must complete round trips of at least 0.01 SOL on at least 20
distinct mints with max drawdown ≤50% and net PnL > 0. The bot tracks
qualifying filled buys and completed round trips from its own fills. If it
is behind pace after ~2.75 hours, it rotates small (~0.0115 SOL), short
(≤5-minute) round trips through liquid, actively traded fresh mints —
reserving a position slot for that rotation — targeting 22 distinct mints.
No new main entries after 5h10m, no guardrail buys after 5h30m, and
everything is flattened from 5h40m. On replays longer than 6 hours (the dev
window) the schedule rolls into a fresh 6-hour cycle. Position sizes are a
small fraction of the 10 SOL capital, so drawdown stays far below the cap.

## Development backtest

Backtested with a local simulator (2-slot latency, 125 bps curve fees,
0.000105 SOL tx fees, 2% seeded failed transactions, size/position caps,
complete/flatten closes) on the kit's published 24-hour dev dataset, split
into four independent 6-hour windows: PnL −0.061 / +0.107 / −0.010 / −0.005
SOL, 22–23 distinct-mint round trips each, max drawdown ≤1.2%. Over the full
24 hours in one run: +0.013 SOL, 27 round trips, max drawdown ~1.1%. The
final window is unseen forward data, so these numbers are indicative only.

## License

MIT — see `LICENSE`.

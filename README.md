# Pump.fun Flow Sprint Bot

[![make.fun](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)
[![rank](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/MaNanNB666/pump-6h-flow-sprint/rank.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/leaderboard)
[![reward](https://make.fun/badge/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899/MaNanNB666/pump-6h-flow-sprint/reward.svg)](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899)

Deterministic pumpfun-replay paper-trading bot: buys only coins with proven demand (age, real SOL reserve, distinct buyers, buy-dominant recent flow), 0.03 SOL tickets, at most 5 positions / 0.30 SOL exposure, mechanical take-profit, stop, trailing and time exits.

Entry for the [make.fun bounty](https://make.fun/bounty/u-anhtan7d123-pump-fun-6h-paper-sprint-dec-25-192eb899).
Deadline 2026-12-26 16:25 CST (2026-12-26T08:25Z); prize pool $2.01, 10 places; free to enter.

## Strategy

Per mint the bot tracks age in slots, distinct buyers, buy/sell volume, a
600-slot recent-flow window, and price from virtual reserves. A buy needs
all of: age 50–6,000 slots, ≥12 distinct buyers and ≥18 trades, ≥2 SOL real
reserve, recent flow ≥65% buys with ≥6 recent buyers, and price up
8%–200% from first seen (confirmed demand, not vertical, not dumping from
its peak). One 0.03 SOL ticket per mint, max 5 positions, 0.30 SOL total
exposure, max 80 buys — breadth across ≥20 distinct mints instead of
averaging into one. Exits are mechanical: +28% take-profit, −12% stop,
trailing 8% below peak once +15% is reached, or a 4,500-slot timeout.
New buys halt if realized losses reach −0.12 SOL or equity draws down
0.20 SOL from the start.

## Run it

```sh
node main.ts
```

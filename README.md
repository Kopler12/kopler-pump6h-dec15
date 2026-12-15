# Launch-Window Sniper — Pump.fun 6H Paper Sprint (Dec 15)

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Kopler12/kopler-pump6h-dec15/rank.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Kopler12/kopler-pump6h-dec15/reward.svg)](https://make.fun/competitions/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). Paper money only; no real funds.

## Strategy

Most new pump.fun curves die within slots, and fees on both sides put a late
chase deep underwater from the start. This bot only enters in a coin's first
few slots, and only when the creator committed real SOL, a few other wallets
joined the opening tape, selling has not started in size, and the price has
not already run far from the create price. Buys carry tight slippage limits
so a spike is refused rather than chased.

Exits are mechanical: a hard stop, an early-fade cut, a creator-sell exit, a
trailing take-profit once a position has run, a lock-in on very large runs, a
stagnation exit that recycles the position slot, and a hard maximum hold.

The guardrails require at least 20 round trips of 0.01 SOL or more on
distinct coins within six hours, so the entry filters widen in tiers when
the trip pace falls behind target — and looser tiers stake less, so trips
bought purely for pace bleed as little as possible. One round trip per coin,
at most five positions open, stakes capped by the harness reserve cap.

## Layout

- `main.ts` — the whole bot. It speaks `agent-fun/replay/v2` itself (hello,
  batch, orders per slot) with no dependencies, no clock, no randomness, and
  no environment reads, so two runs over the same window agree byte for byte.
- `LICENSE` — MIT.

Run by the grader as `node main.ts` (Node 22.18+).

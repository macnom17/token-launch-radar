# Token Radar — a fitted launch radar for pre-token protocols

[![make.fun bounty](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/macnom17/token-launch-radar/rank.svg)](https://make.fun/bounty/token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/macnom17/token-launch-radar/reward.svg)](https://make.fun/bounty/token-radar-01)

An entry for make.fun's [Build the best token launch radar](https://make.fun/bounty/token-radar-01) bounty (slug `token-radar-01`).

The program reads the sealed DefiLlama snapshot (758 protocols, fetched 2026-11-14), works out which
protocols still record no token and are not a wrapped, staked or bridged product of one that trades,
ranks them by what a launch would be worth under a value model **fitted on the snapshot itself**, and
writes a static dashboard: the ranked board, a detail view for every protocol, working filters, and
a priced farm plan with a verdict for each row.

## Run it

```sh
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input <path-to-snapshot.json>
```

Node 22.18 or later, standard library only, no network. The program is deterministic: two runs
write the same bytes. It writes `out/board.json`, `out/data.js`, `out/dashboard/`, `out/screenshots/`
and `out/dossier.json` (via the vendored `vendor/makefun-board.ts`, byte for byte the kit's library).

## What the board holds

Every one of the snapshot's 758 protocols is accounted for exactly once:

| Where it sits | Count |
| --- | --- |
| Ranked on the board (pre-token, through the screen) | 198 |
| Already record a token — set aside as the live set, never ranked | 416 |
| Set aside: wrapped, staked or bridged product category | 86 |
| Set aside: exchange (CEX category) | 42 |
| Set aside: versioned name (a pool of another protocol) | 11 |
| Set aside: wrapped or staked product name | 5 |

The house watchlist (40 protocols at or above $50M TVL) is the floor: all 40 are ranked, and the
radar keeps going below the floor to all 198 rankable protocols, down to $5M of TVL.

## The value model (radar-2)

Implied value is a comparable fitted on the snapshot's own live protocols, not a multiple picked by
hand. The 128 protocols that record a positive market cap give (TVL, market cap) pairs; a
least-squares line in log space through them is the curve, and two bounded terms adjust it:

```
curve    = exp(6.9646 + 0.5223 * ln(tvl_usd))            fitted on the snapshot, every run
growth   = 1 + 0.30 * clamp(change_7d, -60, 120) / 100
maturity = 0.75 + 0.25 * min(age_days, 1095) / 1095      (unknown age: the snapshot median, 677d)
implied  = round(curve * growth * maturity)
```

The slope of 0.5223 says market caps grow slower than TVL, so the starter model's flat 0.25x
multiple overvalues the largest protocols. The fit's R² is 0.19 — stated, not hidden — and its
residual interquartile range (x0.31 to x4.18) is shipped with every row as the estimate's own width.

### Validation (five-fold cross-validation, refit per fold, computed by the program itself)

| Value model | Held-out log-RMSE (lower is better) |
| --- | --- |
| Starter radar-1 (fixed 0.25 x TVL formula) | 2.2928 |
| Fitted comps curve alone | 2.0961 |
| This model (curve + bounded growth and maturity) | 2.1071 |

The two bounded terms cost about 0.01 of log-RMSE — inside the noise — and stay, disclosed as
priors, because a launch value that ignores momentum and survival entirely is worse for a reader;
their weights are capped so they can never dominate the fitted curve. Category peer multiples were
fitted, tested the same way, and **dropped**: they did not survive cross-validation.

### Launch odds

Odds are a cohort base rate, never a date and never a forecast. Of the protocols in a row's
category, and of the protocols in its age band, what share already record a token? Each share is
shrunk toward the snapshot base rate (54.9%) with shrinkage 5, and the two are averaged in logit
space. Cross-validated on all 758 protocols: **Brier 0.2072** against the base rate's 0.2487, and
**log loss 0.6032** against 0.6905. Age is the strong signal (protocols tracked 3+ years record a
token 79% of the time; under one year, 33%); a TVL term was fitted for the odds and dropped, again
on cross-validation.

### Farm plans and verdicts

Each row carries a six-step plan derived from its own record (category action, first chain, TVL
sized capital, age based hold), and the plan is priced: gas by chain class ($6 an action on
Ethereum, $0.60 on low-fee chains), the farmer's time at $12/hour, and the locked capital's
opportunity cost at 5% a year. Expected value is `odds x implied x 0.005%` — the slice of a launch
a small farmer might plausibly capture, a stated and deliberately conservative assumption.
WORTH IT when the expected value is at least 3x the all-in cost, MARGINAL when it covers the cost,
SKIP below. On this snapshot: **138 WORTH IT, 47 MARGINAL, 13 SKIP**. The dashboard's model view
has a sandbox that re-ranks the board live under other weights; the page also recomputes every
row's implied value, odds, plan and costs from the same figures and checks them against
`board.json` — they agree on all 198 rows.

Top of the board on this snapshot: Steakhouse Financial ($78.3M implied), Sentora Curator ($76.6M),
Gauntlet ($59.9M), Veda ($58.5M), USDD ($48.2M).

## Caveats, honestly

- The comps relationship is weak (R² 0.19, median absolute error near 90%): implied value is a
  central estimate with a wide band, and the dashboard shows the band instead of pretending
  otherwise. Treat the ranking as a shortlist, not a price.
- Odds are cross-sectional base rates from one frozen snapshot. They say how normal a launch is
  for protocols like this one; they do not predict that this one launches, or when.
- The snapshot says a protocol *records* no token; DefiLlama's record is not proof that none
  exists, and the board's wording keeps that distinction.
- Farm-plan costs are a stated schedule, not live gas quotes; the program has no network and the
  snapshot is frozen, so nothing here moves after 2026-11-14.
- The farmer share (0.005%) and the verdict ratio (3x) are judgement calls, named in the model and
  adjustable in the dashboard's sandbox.

## Layout

- `main.ts` — the program: snapshot in, board, data, dashboard, screenshots and dossier out.
- `lib/model.ts` — the model: the screen, the comps fit, the cohort odds, the farm plans, the
  verdicts, the accounting, and the cross-validation that backs every number above.
- `dashboard/` — the static page (board, live-token view, model view with sandbox, detail drawer).
- `screenshots/` — renders of this dashboard: the board, a protocol detail, a filtered view.
- `vendor/makefun-board.ts` — make.fun's dossier library, vendored byte for byte from the kit.

MIT licensed (see `LICENSE`).

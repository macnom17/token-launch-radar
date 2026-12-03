// Token Radar's model (radar-2): one sealed snapshot in, one ranked board out.
//
// The board ranks every pre-token protocol the snapshot carries that is not a wrapped, staked or
// bridged product of a token that already trades (the house's own screen, applied at every size, not
// only above the watchlist floor). The snapshot's watchlist is the floor: all 40 of its protocols are
// ranked, and the radar keeps going below the floor to every rankable protocol in the file. Protocols
// that already record a token are never ranked; they are set aside as the live set, and they are also
// the model's teachers.
//
// Implied value is a fitted comparable, not a multiple picked by hand:
//
//   curve    = exp(alpha + beta * ln(tvl_usd))          fitted by least squares, in log space, on
//                                                       every snapshot protocol that records a
//                                                       market cap (the live comps)
//   growth   = 1 + GROWTH_WEIGHT * clamp(change_7d, -60, 120) / 100
//   maturity = 0.75 + 0.25 * min(age_days, 1095) / 1095 (age unknown: the snapshot's median age)
//   implied  = round(curve * growth * maturity)
//
// The fit is recomputed from the input on every run, so the same program scores any snapshot. The
// growth and maturity terms are bounded priors, disclosed as such: five-fold cross-validation on the
// live comps (computed by this file, printed on the dashboard) puts the fitted curve at a held-out
// log-RMSE of about 2.10 against the starter model's 2.29, and the two bounded terms move that figure
// by about 0.01, inside the noise; they stay because a launch value that ignores momentum and
// survival entirely is worse for a reader, and their weights are capped so they can never dominate
// the curve. Category peer multiples and a TVL term in the odds were fitted, tested the same way and
// dropped: neither survived cross-validation. The fit's own residual interquartile range (about
// 0.31x to 4.18x) is shipped with every row as the honest width of the estimate.
//
// Launch odds are a cohort base rate, never a date: of the protocols in this one's category, and of
// the protocols in its age band, what share already record a token? Each share is shrunk toward the
// snapshot's overall token rate (416 of 758) and the two are averaged in logit space. Cross-validated
// on all 758 protocols the odds score a Brier of about 0.207 against the base rate's 0.249. An odds
// figure says how normal a launch is for protocols like this one; it does not say this one launches.
//
// The farm verdict prices the plan the row carries: gas by chain class, the farmer's time at a stated
// rate, and the opportunity cost of the locked capital, against an expected value of
// odds * implied * FARMER_SHARE, where FARMER_SHARE (0.005%) is the slice of a launch a small farmer
// might plausibly capture, stated here and adjustable in the dashboard's sandbox. WORTH IT when the
// expected value is at least 3x the all-in cost, MARGINAL when it merely covers it, SKIP below that.
//
// No protocol name is ever special-cased: the same functions score every row.

/** The snapshot's protocol entry: exactly the ten fields the sealed input carries. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** The model's stated constants: the dashboard names them and the sandbox may change three of them. */
export interface ModelConstants {
  growth_weight: number;
  growth_floor: number;
  growth_cap: number;
  maturity_floor: number;
  maturity_range: number;
  maturity_days: number;
  odds_shrinkage: number;
  farmer_share: number;
  time_value_usd_per_hour: number;
  gas_l1_usd: number;
  gas_l2_usd: number;
  lockup_apy: number;
  verdict_worth_ratio: number;
}

export const MODEL: ModelConstants = {
  growth_weight: 0.3,
  growth_floor: -60,
  growth_cap: 120,
  maturity_floor: 0.75,
  maturity_range: 0.25,
  maturity_days: 1095,
  odds_shrinkage: 5,
  farmer_share: 0.00005,
  time_value_usd_per_hour: 12,
  gas_l1_usd: 6,
  gas_l2_usd: 0.6,
  lockup_apy: 0.05,
  verdict_worth_ratio: 3,
};

/** The model's version label: the dashboard names it and the rules quote it. */
export const MODEL_VERSION = 'radar-2';

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** A whole day count from `from` to `to`, clamped at zero; null when either date is absent or bad. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** Whether a protocol already records a token (the complement of isPreToken). */
export function hasToken(p: SnapshotProtocol): boolean {
  return !isPreToken(p);
}

const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const PRODUCT_CATEGORIES = new Set(['Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC']);
const EXCHANGE_PREFIX = /^(Binance|Coinbase|Bybit|Kraken|Bitget|OKX|Bitfinex|Gemini)\b/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

/**
 * Why a pre-token protocol is not ranked, or null when it is rankable: the house's watchlist screen,
 * applied at every size. A ranked board is for protocols still waiting on a launch of their own; a
 * wrapped, staked or bridged product of a token that trades is not one of them, at any TVL.
 */
export function exclusionReason(p: SnapshotProtocol): string | null {
  if (p.category === 'CEX') return 'exchange';
  if (VERSIONED.test(p.name)) return 'versioned name';
  if (p.category !== null && PRODUCT_CATEGORIES.has(p.category)) return 'wrapped, staked or bridged product';
  if (EXCHANGE_PREFIX.test(p.name)) return 'exchange product name';
  if (WRAPPED_WORD.test(p.name)) return 'wrapped or staked product name';
  return null;
}

/** Whether the board may rank this protocol: pre-token and through the screen. */
export function isRankable(p: SnapshotProtocol): boolean {
  return isPreToken(p) && exclusionReason(p) === null;
}

// ---------------------------------------------------------------- the comps fit

/** The fitted value curve and its honest diagnostics, all computed from the snapshot itself. */
export interface CompsFit {
  n: number;
  alpha: number;
  beta: number;
  r_squared: number;
  resid_q25: number;
  resid_q75: number;
  cv_log_rmse_curve: number;
  cv_log_rmse_model: number;
  starter_log_rmse: number;
  median_age_days: number;
}

/** The protocols the curve learns from: a recorded, positive market cap and a positive TVL. */
function compsSet(snapshot: Snapshot): SnapshotProtocol[] {
  return snapshot.protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0);
}

/** Ordinary least squares of y on [1, x]. */
function ols(xs: number[], ys: number[]): { alpha: number; beta: number } {
  const n = xs.length;
  const mx = xs.reduce((s, v) => s + v, 0) / n;
  const my = ys.reduce((s, v) => s + v, 0) / n;
  let sxy = 0;
  let sxx = 0;
  for (let i = 0; i < n; i++) {
    sxy += (xs[i]! - mx) * (ys[i]! - my);
    sxx += (xs[i]! - mx) ** 2;
  }
  const beta = sxx === 0 ? 0 : sxy / sxx;
  return { alpha: my - beta * mx, beta };
}

/** A deterministic fold in 0..4 from a slug, so every run cross-validates identically. */
function foldOf(slug: string): number {
  let h = 0;
  for (let i = 0; i < slug.length; i++) h = (h * 31 + slug.charCodeAt(i)) >>> 0;
  return h % 5;
}

/** The median of a non-empty list of numbers. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/** The growth multiplier of the stated model, from a raw seven-day change. */
export function growthMultiplier(change7d: number | null, model: ModelConstants): { pct: number; mult: number } {
  const pct = Math.min(model.growth_cap, Math.max(model.growth_floor, finite(change7d, 0)));
  return { pct, mult: 1 + model.growth_weight * (pct / 100) };
}

/** The maturity multiplier of the stated model; an unknown age scores as the snapshot's median age. */
export function maturityMultiplier(age: number | null, medianAge: number, model: ModelConstants): number {
  const a = age ?? medianAge;
  return model.maturity_floor + (Math.min(Math.max(a, 0), model.maturity_days) / model.maturity_days) * model.maturity_range;
}

/** The curve's value at one TVL, before the growth and maturity terms. */
export function curveValue(tvl: number, fit: CompsFit): number {
  return Math.exp(fit.alpha + fit.beta * Math.log(Math.max(1, tvl)));
}

/**
 * Fit the comps curve on the snapshot's live protocols and measure it honestly: five-fold
 * cross-validated log-RMSE for the curve alone and for the full stated model, the same figure for
 * the starter model's fixed formula, and the residual interquartile range the board ships as a band.
 */
export function fitComps(snapshot: Snapshot, model: ModelConstants): CompsFit {
  const comps = compsSet(snapshot);
  const xs = comps.map((p) => Math.log(p.tvl_usd));
  const ys = comps.map((p) => Math.log(p.mcap_usd!));
  const { alpha, beta } = ols(xs, ys);
  const ages = snapshot.protocols.map((p) => ageDays(snapshot.as_of, p.listed_at)).filter((a): a is number => a !== null);
  const medianAge = ages.length > 0 ? median(ages) : 365;

  const residuals = comps.map((p, i) => ys[i]! - (alpha + beta * xs[i]!)).sort((a, b) => a - b);
  const q = (f: number): number => residuals[Math.min(residuals.length - 1, Math.floor(f * residuals.length))]!;
  const yMean = ys.reduce((s, v) => s + v, 0) / ys.length;
  const sst = ys.reduce((s, v) => s + (v - yMean) ** 2, 0);
  const sse = residuals.reduce((s, r) => s + r * r, 0);

  // Cross-validation: refit on four folds, predict the fifth, for the curve and for the full model.
  let curveSe = 0;
  let modelSe = 0;
  let counted = 0;
  for (let f = 0; f < 5; f++) {
    const train = comps.filter((p) => foldOf(p.slug) !== f);
    const test = comps.filter((p) => foldOf(p.slug) === f);
    if (train.length === 0 || test.length === 0) continue;
    const fit = ols(train.map((p) => Math.log(p.tvl_usd)), train.map((p) => Math.log(p.mcap_usd!)));
    const trainAges = train.map((p) => ageDays(snapshot.as_of, p.listed_at)).filter((a): a is number => a !== null);
    const foldMedianAge = trainAges.length > 0 ? median(trainAges) : medianAge;
    for (const p of test) {
      const curve = Math.exp(fit.alpha + fit.beta * Math.log(p.tvl_usd));
      const age = ageDays(snapshot.as_of, p.listed_at);
      const full = curve * growthMultiplier(p.change_7d, model).mult * maturityMultiplier(age, foldMedianAge, model);
      curveSe += (Math.log(p.mcap_usd!) - Math.log(curve)) ** 2;
      modelSe += (Math.log(p.mcap_usd!) - Math.log(full)) ** 2;
      counted++;
    }
  }
  // The starter model's fixed formula, measured on the same live protocols: no fitting, so no folds.
  let starterSe = 0;
  for (const p of comps) {
    const age = ageDays(snapshot.as_of, p.listed_at) ?? 365;
    const g = Math.min(120, Math.max(-60, finite(p.change_7d, 0)));
    const starter = p.tvl_usd * 0.25 * (1 + (g / 100) * 0.5) * (0.6 + (Math.min(age, 1095) / 1095) * 0.4);
    starterSe += (Math.log(p.mcap_usd!) - Math.log(starter)) ** 2;
  }
  return {
    n: comps.length,
    alpha: round4(alpha),
    beta: round4(beta),
    r_squared: round4(sst === 0 ? 0 : 1 - sse / sst),
    resid_q25: round4(q(0.25)),
    resid_q75: round4(q(0.75)),
    cv_log_rmse_curve: round4(Math.sqrt(curveSe / counted)),
    cv_log_rmse_model: round4(Math.sqrt(modelSe / counted)),
    starter_log_rmse: round4(Math.sqrt(starterSe / comps.length)),
    median_age_days: medianAge,
  };
}

// ---------------------------------------------------------------- launch odds

/** The age band a protocol's odds cohort uses. */
export type AgeBand = 'under-1y' | '1-3y' | 'over-3y' | 'unknown';

/** Which age band a protocol falls in, from its recorded age. */
export function ageBand(age: number | null): AgeBand {
  if (age === null) return 'unknown';
  if (age < 365) return 'under-1y';
  if (age < 1095) return '1-3y';
  return 'over-3y';
}

/** The fitted odds model: shrunk cohort token rates and their cross-validated scores. */
export interface OddsModel {
  base_rate: number;
  by_category: Record<string, number>;
  by_age_band: Record<AgeBand, number>;
  cv_brier: number;
  cv_log_loss: number;
  base_brier: number;
  base_log_loss: number;
}

/** One cohort's token rate, shrunk toward the base rate with the model's shrinkage strength. */
function shrunkRate(tokens: number, n: number, base: number, shrinkage: number): number {
  return (tokens + shrinkage * base) / (n + shrinkage);
}

const logit = (p: number): number => Math.log(p / (1 - p));
const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

/** The odds of one protocol under a fitted odds model: its two cohort rates, averaged in logit space. */
export function launchOdds(p: SnapshotProtocol, age: number | null, odds: OddsModel): number {
  const cat = odds.by_category[p.category ?? 'Other'] ?? odds.base_rate;
  const band = odds.by_age_band[ageBand(age)];
  const combined = sigmoid((logit(cat) + logit(band)) / 2);
  return Math.min(0.999, Math.max(0.001, combined));
}

/** Fit the cohort odds on every protocol in the snapshot and cross-validate them against the base rate. */
export function fitOdds(snapshot: Snapshot, model: ModelConstants): OddsModel {
  const rows = snapshot.protocols.map((p) => ({ p, age: ageDays(snapshot.as_of, p.listed_at), token: hasToken(p) }));
  const fitOn = (train: typeof rows): OddsModel => {
    const base = train.filter((r) => r.token).length / train.length;
    const catCount = new Map<string, { n: number; t: number }>();
    const bandCount = new Map<AgeBand, { n: number; t: number }>();
    for (const r of train) {
      const c = r.p.category ?? 'Other';
      const ce = catCount.get(c) ?? { n: 0, t: 0 };
      ce.n++;
      if (r.token) ce.t++;
      catCount.set(c, ce);
      const b = ageBand(r.age);
      const be = bandCount.get(b) ?? { n: 0, t: 0 };
      be.n++;
      if (r.token) be.t++;
      bandCount.set(b, be);
    }
    const by_category: Record<string, number> = {};
    for (const [c, e] of catCount) by_category[c] = round4(shrunkRate(e.t, e.n, base, model.odds_shrinkage));
    const by_age_band = {} as Record<AgeBand, number>;
    for (const b of ['under-1y', '1-3y', 'over-3y', 'unknown'] as AgeBand[]) {
      const e = bandCount.get(b) ?? { n: 0, t: 0 };
      by_age_band[b] = round4(shrunkRate(e.t, e.n, base, model.odds_shrinkage));
    }
    return { base_rate: round4(base), by_category, by_age_band, cv_brier: 0, cv_log_loss: 0, base_brier: 0, base_log_loss: 0 };
  };
  const full = fitOn(rows);
  let brier = 0;
  let logLoss = 0;
  let baseBrier = 0;
  let baseLogLoss = 0;
  for (let f = 0; f < 5; f++) {
    const train = rows.filter((r) => foldOf(r.p.slug) !== f);
    const test = rows.filter((r) => foldOf(r.p.slug) === f);
    if (train.length === 0 || test.length === 0) continue;
    const foldModel = fitOn(train);
    const foldBase = train.filter((r) => r.token).length / train.length;
    for (const r of test) {
      const y = r.token ? 1 : 0;
      const pr = launchOdds(r.p, r.age, foldModel);
      brier += (pr - y) ** 2;
      logLoss += -(y * Math.log(pr) + (1 - y) * Math.log(1 - pr));
      baseBrier += (foldBase - y) ** 2;
      baseLogLoss += -(y * Math.log(foldBase) + (1 - y) * Math.log(1 - foldBase));
    }
  }
  full.cv_brier = round4(brier / rows.length);
  full.cv_log_loss = round4(logLoss / rows.length);
  full.base_brier = round4(baseBrier / rows.length);
  full.base_log_loss = round4(baseLogLoss / rows.length);
  return full;
}

// ---------------------------------------------------------------- implied value

/** One protocol's full valuation under the fitted models. */
export interface Valuation {
  age: number | null;
  curve_usd: number;
  growth_pct: number;
  growth_mult: number;
  maturity_mult: number;
  implied: number;
  band_low_usd: number;
  band_high_usd: number;
  odds: number;
}

/** Value one protocol: the fitted curve, the two bounded terms, the residual band and the odds. */
export function valueProtocol(p: SnapshotProtocol, asOf: string, fit: CompsFit, odds: OddsModel, model: ModelConstants): Valuation {
  const age = ageDays(asOf, p.listed_at);
  const curve = curveValue(p.tvl_usd, fit);
  const growth = growthMultiplier(p.change_7d, model);
  const maturity = maturityMultiplier(age, fit.median_age_days, model);
  const implied = Math.max(1, Math.round(curve * growth.mult * maturity));
  return {
    age,
    curve_usd: Math.round(curve),
    growth_pct: growth.pct,
    growth_mult: growth.mult,
    maturity_mult: maturity,
    implied,
    band_low_usd: Math.max(1, Math.round(implied * Math.exp(fit.resid_q25))),
    band_high_usd: Math.round(implied * Math.exp(fit.resid_q75)),
    odds: launchOdds(p, age, odds),
  };
}

// ---------------------------------------------------------------- the farm plan

/** A farm step: the action, what it costs, and how long it takes. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** The plan's priced totals: the capital it locks and what farming it costs, all in. */
export interface FarmCosts {
  capital_usd: number;
  gas_usd: number;
  time_hours: number;
  time_usd: number;
  lockup_usd: number;
  total_usd: number;
  hold_days: number;
  chain_class: 'ethereum' | 'low-fee';
}

/** The first chain a protocol names, or a neutral phrase. */
function chainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'its main chain';
}

/** Whether the plan's gas is priced at Ethereum mainnet rates: its first chain is Ethereum. */
function isEthereum(p: SnapshotProtocol): boolean {
  return (p.chains[0] ?? '') === 'Ethereum';
}

/** How much capital one farm position needs, from the protocol's own TVL. */
function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 5_000_000_000) return 250;
  if (p.tvl_usd >= 1_000_000_000) return 150;
  if (p.tvl_usd >= 100_000_000) return 100;
  return 50;
}

/** How long to hold, from the protocol's age: younger protocols get a longer qualifying window. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 30;
  if (age < 180) return 60;
  if (age < 365) return 45;
  return 30;
}

/** The category's one action, in the words a farmer can follow. */
function actionFor(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp') || c.includes('collateral')) return `Supply $${capital} of USDC to ${name} on ${chain} and keep the position open.`;
  if (c.includes('dex') || c.includes('yield') || c.includes('leveraged farm')) return `Provide $${capital} of liquidity to ${name}'s main pool on ${chain} and keep the position open.`;
  if (c.includes('bridge')) return `Bridge $${capital} of USDC to ${chain} through ${name} and use the bridged funds in its app.`;
  if (c.includes('staking') || c.includes('restak')) return `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt.`;
  if (c.includes('perpetual') || c.includes('derivative')) return `Deposit $${capital} of USDC as margin on ${name} and open one small hedge.`;
  if (c.includes('prediction')) return `Fund $${capital} and place one market position on ${name}.`;
  if (c.includes('curator') || c.includes('allocator')) return `Deposit $${capital} into a ${name} vault on ${chain} and keep the shares.`;
  if (c.includes('stable')) return `Mint or deposit $${capital} of the stable asset through ${name} on ${chain}.`;
  if (c.includes('rwa')) return `Mint $${capital} of the protocol's yield asset on ${chain} and hold it.`;
  if (c.includes('insurance')) return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy.`;
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open.`;
}

/** A step as one string: its action, then its cost and time, within the gate's 20..600 characters. */
export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/** The whole plan for one protocol: its steps and the priced totals the verdict is computed from. */
export function farmPlan(p: SnapshotProtocol, age: number | null, model: ModelConstants): { steps: FarmStep[]; costs: FarmCosts } {
  const chain = chainOf(p);
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const weeks = Math.max(1, Math.ceil(hold / 7));
  const eth = isEthereum(p);
  const gasPerAction = eth ? model.gas_l1_usd : model.gas_l2_usd;
  const actions = 2 + weeks + 1; // open (approve + deposit), one a week, and the claim
  const gas = round2(gasPerAction * actions);
  const minutes = 20 + 10 * weeks + 15;
  const timeHours = round2(minutes / 60);
  const timeUsd = round2(timeHours * model.time_value_usd_per_hour);
  const lockup = round2(capital * model.lockup_apy * (hold / 365));
  const gasWord = eth ? `$${gasPerAction} of Ethereum gas` : `$${gasPerAction} of gas on a low-fee chain`;
  const steps: FarmStep[] = [
    {
      text: `Use a fresh wallet that holds only the funds you plan to farm, and keep its seed phrase offline.`,
      cost: `about ${gasWord} for its first transaction`,
      time: '5 minutes',
    },
    {
      text: actionFor(p, capital, chain),
      cost: `$${capital} of capital and about $${round2(gasPerAction * 2)} of gas to open`,
      time: '15 minutes to set up',
    },
    {
      text: `Make one qualifying action each week for ${weeks} weeks, such as a deposit, a borrow, a swap or a vote.`,
      cost: `about $${gasPerAction} of gas a week, $${round2(gasPerAction * weeks)} in all`,
      time: '10 minutes a week',
    },
    {
      text: `Hold the position for at least ${hold} days so the activity is counted in more than one snapshot.`,
      cost: `the $${capital} stays in the position; its opportunity cost is about $${lockup} at a 5% yearly rate`,
      time: `${hold} days`,
    },
    {
      text: `Before you withdraw, open the protocol's own points or rewards page and claim only from the link it publishes.`,
      cost: 'no fee to check, and never pay to claim; the claim transaction costs about ' + `$${gasPerAction} of gas`,
      time: '10 minutes',
    },
    {
      text: `Write the wallet, the dates and every transaction in a farm log so you can repeat the position or unwind it.`,
      cost: 'nothing but the log',
      time: '5 minutes',
    },
  ];
  return {
    steps,
    costs: {
      capital_usd: capital,
      gas_usd: gas,
      time_hours: timeHours,
      time_usd: timeUsd,
      lockup_usd: lockup,
      total_usd: round2(gas + timeUsd + lockup),
      hold_days: hold,
      chain_class: eth ? 'ethereum' : 'low-fee',
    },
  };
}

/** The farm verdict: expected value against the plan's all-in cost, at the model's stated ratio. */
export type Verdict = 'WORTH IT' | 'MARGINAL' | 'SKIP';

/** Judge one row: expected value is odds x implied x the farmer's stated share of a launch. */
export function verdictFor(expectedValue: number, totalCost: number, model: ModelConstants): Verdict {
  if (expectedValue >= model.verdict_worth_ratio * totalCost) return 'WORTH IT';
  if (expectedValue >= totalCost) return 'MARGINAL';
  return 'SKIP';
}

// ---------------------------------------------------------------- the board

/** One row of board.json: the ranked board's row, with the model's workings attached. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  curve_value_usd: number;
  band_low_usd: number;
  band_high_usd: number;
  launch_odds: number;
  expected_value_usd: number;
  farm_cost_usd: number;
  verdict: Verdict;
  model: {
    growth_pct: number;
    growth_multiplier: number;
    maturity_multiplier: number;
    age_days: number | null;
  };
  farm_steps: string[];
}

/** The dashboard's compact view of one row: everything the page recomputes and renders. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  age_days: number | null;
  implied_value_usd: number;
  curve_value_usd: number;
  band_low_usd: number;
  band_high_usd: number;
  launch_odds: number;
  expected_value_usd: number;
  farm_cost_usd: number;
  verdict: Verdict;
  growth_multiplier: number;
  maturity_multiplier: number;
  watchlist: boolean;
}

/** A live-token protocol: it already trades, so the board shows the market's own value, not a model's. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
  symbol: string | null;
}

/** The whole snapshot, accounted for: every protocol is ranked, live, or set aside with a reason. */
export interface Accounting {
  total: number;
  ranked: number;
  live_token: number;
  excluded: { reason: string; count: number }[];
}

/** Everything the dashboard needs: the board, the live set, the fits, the validation and the model. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model: ModelConstants;
  model_version: string;
  fit: CompsFit;
  odds: OddsModel;
  accounting: Accounting;
  watchlist_size: number;
  board_size: number;
  early_size: number;
  live_size: number;
  rows: RadarRow[];
  live: LiveRow[];
}

/** Score every rankable protocol and sort the board, strongest implied value first. */
function scoreBoard(snapshot: Snapshot, fit: CompsFit, odds: OddsModel, model: ModelConstants): BoardRow[] {
  const scored = snapshot.protocols
    .filter((p) => isRankable(p))
    .map((p) => {
      const v = valueProtocol(p, snapshot.as_of, fit, odds, model);
      const plan = farmPlan(p, v.age, model);
      // The expected value is computed from the odds the row publishes (rounded to 4 places), so
      // board.json, the dashboard's recomputation and a reader's own arithmetic all agree exactly.
      const expected = Math.round(round4(v.odds) * v.implied * model.farmer_share);
      return { p, v, plan, expected, verdict: verdictFor(expected, plan.costs.total_usd, model) };
    });
  scored.sort((a, b) => b.v.implied - a.v.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  return scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token' as const,
    age_days: s.v.age,
    implied_value_usd: s.v.implied,
    curve_value_usd: s.v.curve_usd,
    band_low_usd: s.v.band_low_usd,
    band_high_usd: s.v.band_high_usd,
    launch_odds: round4(s.v.odds),
    expected_value_usd: s.expected,
    farm_cost_usd: s.plan.costs.total_usd,
    verdict: s.verdict,
    model: {
      growth_pct: round4(s.v.growth_pct),
      growth_multiplier: round4(s.v.growth_mult),
      maturity_multiplier: round4(s.v.maturity_mult),
      age_days: s.v.age,
    },
    farm_steps: s.plan.steps.map(stepText),
  }));
}

/** Every protocol in the snapshot, accounted for exactly once. */
export function accountingFor(snapshot: Snapshot, boardSize: number): Accounting {
  const reasons = new Map<string, number>();
  let live = 0;
  for (const p of snapshot.protocols) {
    if (hasToken(p)) {
      live++;
      continue;
    }
    if (isRankable(p)) continue;
    const reason = exclusionReason(p) ?? 'not rankable';
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  return {
    total: snapshot.protocols.length,
    ranked: boardSize,
    live_token: live,
    excluded: [...reasons.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
  };
}

/** The live-token protocols, by market cap, for the dashboard's Live token view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => hasToken(p))
    .sort((a, b) => (b.mcap_usd ?? -1) - (a.mcap_usd ?? -1) || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
      symbol: p.symbol,
    }));
}

/** A board row's compact form for data.js. */
export function radarRow(row: BoardRow, watchlist: Set<string>): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    mcap_usd: row.mcap_usd,
    listed_at: row.listed_at,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    curve_value_usd: row.curve_value_usd,
    band_low_usd: row.band_low_usd,
    band_high_usd: row.band_high_usd,
    launch_odds: row.launch_odds,
    expected_value_usd: row.expected_value_usd,
    farm_cost_usd: row.farm_cost_usd,
    verdict: row.verdict,
    growth_multiplier: row.model.growth_multiplier,
    maturity_multiplier: row.model.maturity_multiplier,
    watchlist: watchlist.has(row.slug),
  };
}

/** Everything the dashboard renders, from the snapshot: fits, board, live set and accounting. */
export function buildRadar(snapshot: Snapshot, model: ModelConstants = MODEL): { board: BoardRow[]; radar: RadarData } {
  const fit = fitComps(snapshot, model);
  const odds = fitOdds(snapshot, model);
  const board = scoreBoard(snapshot, fit, odds, model);
  const live = liveRows(snapshot);
  const watchlist = new Set(snapshot.watchlist);
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model,
    model_version: MODEL_VERSION,
    fit,
    odds,
    accounting: accountingFor(snapshot, board.length),
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    early_size: board.filter((r) => !watchlist.has(r.slug)).length,
    live_size: live.length,
    rows: board.map((r) => radarRow(r, watchlist)),
    live,
  };
  return { board, radar };
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/** Why a board is not one the gate will take, or null: coverage, ranks, order, values, steps and accounting. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  const accounting = accountingFor(snapshot, board.length);
  const accounted = accounting.ranked + accounting.live_token + accounting.excluded.reduce((s, e) => s + e.count, 0);
  if (accounted !== accounting.total) return `the accounting covers ${accounted} of ${accounting.total} protocols`;
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}

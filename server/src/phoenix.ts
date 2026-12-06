/**
 * Phoenix perps (Solana mainnet) for real-money rooms, through Phoenix's public transaction-builder API.
 * The server only asks Phoenix for instructions; the user's wallet signs. Docs: https://docs.phoenix.trade/api/index.md
 */
import { rpc } from './mainnet.ts';

const API = 'https://perp-api.phoenix.trade';
async function call<T = any>(path: string, body?: unknown, again = true): Promise<T> {
  const r = await fetch(API + path, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  const text = await r.text();
  let j: any;
  try { j = JSON.parse(text); } catch { j = { error: text.slice(0, 200) }; }
  // Phoenix limits bursts of requests: wait once and repeat, and say it in plain words if it still refuses
  if (r.status === 429 || j?.error === 'rate_limited') {
    if (again) { await new Promise((ok) => setTimeout(ok, 1500)); return call<T>(path, body, false); }
    throw Object.assign(new Error('Phoenix is limiting requests right now. Try again in a few seconds.'), { status: 429 });
  }
  if (!r.ok || (j && !Array.isArray(j) && j.error)) throw Object.assign(new Error(j?.error || `Phoenix ${r.status}`), { status: r.status });
  return j as T;
}

export interface PhoenixMarket { symbol: string; baseLotsDecimals: number; takerFee: number; maxLeverage: number; /** maintenance margin as a share of the position: Phoenix takes a fraction of the initial margin at the market's top leverage */ maint: number }
const mcache = new Map<string, { at: number; m: PhoenixMarket }>();
export async function phoenixMarket(symbol: string): Promise<PhoenixMarket> {
  const hit = mcache.get(symbol);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit.m;
  const d: any = await call(`/exchange/market/${encodeURIComponent(symbol)}`);
  const maxLeverage = Number(d.leverageTiers?.[0]?.maxLeverage ?? 10);
  const m = { symbol, baseLotsDecimals: Number(d.baseLotsDecimals), takerFee: Number(d.takerFee), maxLeverage, maint: Number(d.riskFactors?.maintenanceBps ?? 5000) / 10_000 / Math.max(1, maxLeverage) };
  mcache.set(symbol, { at: Date.now(), m });
  return m;
}

export interface PhoenixAccount {
  registered: boolean;
  /** USDC in the cross-margin account that can be moved into an isolated hedge (balance minus margin already in use) */
  crossCollateral: number;
  positions: { symbol: string; size: number; entry: number; subaccount: number; collateral: number; maint: number;
    /** take-profit / stop on Phoenix right now (null: none) */ tp: number | null; sl: number | null;
    /** where each one lives: the opening order's (legacy) slot, or a conditional order with its index */ tpRef?: TrigRef | null; slRef?: TrigRef | null }[];
}

/** a subaccount's collateral in dollars: `collateral` is an integer string of micro-USD (checked against margin.effectiveCollateral.ui) */
const usd = (sa: any) => Number(sa?.collateral ?? 0) / 1e6;

/**
 * TP and SL on a position, from Phoenix's trader state (takeProfitTriggers / stopLossTriggers, and the newer conditional
 * ones). Prices come in ticks; a tick's dollar value differs by market, so it is read off the position's own entry
 * (entryPriceUsd / entryPriceTicks).
 */
export type TrigRef = { kind: 'legacy' } | { kind: 'conditional'; index: number };
function triggers(p: any): { tp: number | null; sl: number | null; tpRef: TrigRef | null; slRef: TrigRef | null } {
  const perTick = Number(p.entryPriceUsd) / Number(p.entryPriceTicks);
  const none = { tp: null, sl: null, tpRef: null, slRef: null };
  if (!(perTick > 0)) return none;
  const live = (x: any) => !x.status || /active|open|placed|pending/i.test(String(x.status));
  const pick = (legacy: any[] | undefined, cond: any[] | undefined, idKey: string): [number | null, TrigRef | null] => {
    const l = (legacy ?? []).find(live), c = (cond ?? []).find(live);
    const x = l ?? c;
    const v = x ? Number(x.trigger?.triggerPriceTicks) * perTick : NaN;
    if (!(v > 0)) return [null, null];
    return [+v.toPrecision(10), l ? { kind: 'legacy' } : { kind: 'conditional', index: Number(c[idKey]) }];
  };
  const [tp, tpRef] = pick(p.takeProfitTriggers, p.conditionalTakeProfitTriggers, 'conditionalTakeProfitId');
  const [sl, slRef] = pick(p.stopLossTriggers, p.conditionalStopLossTriggers, 'conditionalStopLossId');
  return { tp, sl, tpRef, slRef };
}

export async function phoenixAccount(authority: string, symbols?: string[]): Promise<PhoenixAccount> {
  let s: any;
  try {
    s = await call(`/v1/trader/state/${authority}`);
  } catch (e) {
    if (/not found/i.test((e as Error).message)) return { registered: false, crossCollateral: 0, positions: [] };
    throw e;
  }
  const subs: any[] = s.snapshot?.subaccounts ?? [];
  if (!subs.length || s.snapshot?.capabilities?.state === 'uninitialized') return { registered: false, crossCollateral: 0, positions: [] };
  const positions: PhoenixAccount['positions'] = [];
  for (const sa of subs) {
    for (const p of sa.positions ?? []) {
      if (symbols && !symbols.includes(p.symbol)) continue;
      const lots = Number(p.basePositionLots);
      if (!lots) continue;
      const m = await phoenixMarket(p.symbol).catch(() => null);
      if (!m) continue;
      const size = lots / 10 ** m.baseLotsDecimals;
      positions.push({ symbol: p.symbol, size, entry: Number(p.entryPriceUsd), subaccount: sa.subaccountIndex, collateral: usd(sa), maint: m.maint, ...triggers(p) });
    }
  }
  const cross = subs.find((x) => x.subaccountIndex === 0);
  const free = cross?.margin?.withdrawableQuoteCollateral?.ui;
  return { registered: true, crossCollateral: free != null ? Number(free) : usd(cross), positions };
}

async function blockhash() {
  const r: any = await rpc('getLatestBlockhash', [{ commitment: 'confirmed' }]);
  return r.value as { blockhash: string; lastValidBlockHeight: number };
}

/** Instructions that create the user's Phoenix trader account (no referral code). Phoenix co-signs as onboarder. */
/** the cross account is made for 32 positions, the smallest Phoenix allows: its rent is about 0.0084 SOL instead of 0.028 for 128 */
export async function phoenixRegisterIxs(authority: string, payer = authority) {
  const d: any = await call('/v1/exchange/build-register-ixs', { traderAuthority: authority, txFeePayer: payer, maxPositions: 32 });
  return { instructions: d.instructions, onboarder: d.traderOnboarder, ...(await blockhash()) };
}
export async function phoenixRegisterSend(authority: string, transaction: string, payer = authority) {
  return call('/v1/exchange/send-register-ixs', { traderAuthority: authority, txFeePayer: payer, transaction });
}

/**
 * Market order in a new isolated subaccount funded from the cross-margin account, so the hedge's risk
 * is ring-fenced from anything else the user holds on Phoenix.
 */
export async function phoenixHedgeIxs(p: { authority: string; symbol: string; side: 'buy' | 'sell'; quantity: number; collateral: number; leverage: number; takeProfit?: number; stopLoss?: number }) {
  const m = await phoenixMarket(p.symbol);
  const step = 10 ** -m.baseLotsDecimals;
  const quantity = Math.floor(p.quantity / step + 1e-9) * step;
  if (!(quantity >= step)) throw new Error(`Minimum size on Phoenix is ${step} ${p.symbol}.`);
  if (!(p.leverage >= 1 && p.leverage <= m.maxLeverage)) throw new Error(`Leverage must be between 1× and ${m.maxLeverage}× on ${p.symbol}.`);
  if (!(p.collateral > 0)) throw new Error('Collateral must be above $0.');
  // take-profit / stop-loss ride with the order (checked by simulation 2026-12-05: two "Place Stop Loss" instructions).
  // When the mark crosses the trigger Phoenix sends an all-or-none IOC limited to the execution price: a stop limited to 1%
  // would be cancelled in a fast fall and leave the position open, so the stop gets Phoenix's own default of 10% and the
  // take-profit 1%. Phoenix does not check the side, so we do.
  const long = p.side === 'buy';
  const mark = Number((await call<any[]>(`/candles?symbol=${encodeURIComponent(p.symbol)}&timeframe=1m&limit=1`)).at(-1)?.markClose);
  if ((p.takeProfit || p.stopLoss) && !(mark > 0)) throw new Error('Could not read the Phoenix price to check the take-profit or stop. Try again.');
  const tpSl: Record<string, unknown> = {};
  if (p.takeProfit) {
    if (!(long ? p.takeProfit > mark : p.takeProfit < mark)) throw new Error(`Take-profit must be ${long ? 'above' : 'below'} the current price for a ${long ? 'long' : 'short'}.`);
    tpSl.takeProfitTriggerPrice = p.takeProfit; tpSl.takeProfitExecutionPrice = p.takeProfit * (long ? 0.99 : 1.01);
  }
  if (p.stopLoss) {
    if (!(long ? p.stopLoss < mark : p.stopLoss > mark)) throw new Error(`Stop-loss must be ${long ? 'below' : 'above'} the current price for a ${long ? 'long' : 'short'}.`);
    tpSl.stopLossTriggerPrice = p.stopLoss; tpSl.stopLossExecutionPrice = p.stopLoss * (long ? 0.9 : 1.1);
  }
  const d: any = await call('/v1/ix/place-isolated-market-order-enhanced', {
    ...(Object.keys(tpSl).length ? { tpSl: { orderKind: 'ioc', ...tpSl } } : {}),
    authority: p.authority,
    symbol: p.symbol,
    side: p.side,
    quantity: Number(quantity.toFixed(m.baseLotsDecimals)),
    transferAmount: Math.ceil(p.collateral * 1e6), // USDC native units (int64)
    targetLeverage: p.leverage,
    allowCrossAndIsolatedForAsset: true,
  });
  return { instructions: d.instructions, quantity, liquidationPrice: d.estimatedLiquidationPriceUsd ?? null, ...(await blockhash()) };
}

/** the stop-loss and conditional endpoints answer with a bare array of instructions, the others with { instructions } */
const ixList = (d: any): any[] => (Array.isArray(d) ? d : d?.instructions ?? []);

/**
 * Set or clear the take-profit and stop of an open isolated position. `tp` / `sl`: a price to set, null to cancel,
 * undefined to leave as it is. New ones are Phoenix position conditional orders (checked by simulation 2026-12-05; the
 * legacy place-stop-loss is refused on an existing position). One already there is cancelled first in the same
 * transaction: the opening order's own (legacy) slot, or the conditional order by its index.
 */
export async function phoenixTpSlIxs(p: { authority: string; symbol: string; subaccount: number; tp?: number | null; sl?: number | null }) {
  const acct = await phoenixAccount(p.authority, [p.symbol]);
  const pos = acct.positions.find((x) => x.subaccount === p.subaccount && x.subaccount > 0);
  if (!pos) throw new Error(`No open ${p.symbol} position on Phoenix in that account.`);
  const long = pos.size > 0;
  const mark = Number((await call<any[]>(`/candles?symbol=${encodeURIComponent(p.symbol)}&timeframe=1m&limit=1`)).at(-1)?.markClose);
  if (!(mark > 0)) throw new Error('Could not read the Phoenix price. Try again.');
  if (p.tp != null && !(long ? p.tp > mark : p.tp < mark)) throw new Error(`Take-profit must be ${long ? 'above' : 'below'} the current price ($${mark}) for a ${long ? 'long' : 'short'}.`);
  if (p.sl != null && !(long ? p.sl < mark : p.sl > mark)) throw new Error(`Stop must be ${long ? 'below' : 'above'} the current price ($${mark}) for a ${long ? 'long' : 'short'}.`);
  const base = { authority: p.authority, traderPdaIndex: 0, traderSubaccountIndex: p.subaccount, isIsolated: true, symbol: p.symbol };
  // a long's take-profit fires above the price and its stop below; a short's the other way round
  const above = (which: 'tp' | 'sl') => (which === 'tp') === long;
  const ixs: any[] = [];
  for (const which of ['tp', 'sl'] as const) {
    const ref = which === 'tp' ? pos.tpRef : pos.slRef;
    if (p[which] === undefined || !ref) continue;
    const executionDirection = above(which) ? 'greater_than' : 'less_than';
    const c = ref.kind === 'legacy'
      ? await call('/v1/ix/cancel-stop-loss-order', { ...base, executionDirection })
      : await call('/v1/ix/cancel-conditional-order', { ...base, conditionalOrderIndex: ref.index, executionDirection });
    for (const ix of ixList(c)) ixs.push(ix);
  }
  const side = long ? 'sell' : 'buy';
  // a take-profit may fill up to 1% past its price, a stop up to 10% (Phoenix's default), so a fast move does not skip it.
  // The limit follows the closing order's side: a sell (closing a long) accepts less, a buy (closing a short) pays more.
  const leg = (which: 'tp' | 'sl', price: number) => ({ side, orderKind: 'ioc', triggerPrice: price, executionPrice: price * (1 + (side === 'sell' ? -1 : 1) * (which === 'tp' ? 0.01 : 0.1)) });
  const legs: Record<string, unknown> = {};
  for (const which of ['tp', 'sl'] as const) {
    const v = p[which];
    if (v != null) legs[above(which) ? 'greaterTrigger' : 'lessTrigger'] = leg(which, v);
  }
  if (Object.keys(legs).length) {
    const d = await call('/v1/ix/place-position-conditional-order', { ...base, sizePercent: 100, ...legs });
    for (const ix of ixList(d)) ixs.push(ix);
  }
  if (!ixs.length) throw new Error('Nothing to change.');
  return { instructions: ixs, ...(await blockhash()) };
}

/** Reduce-only market order that closes the user's isolated position in `symbol`; the freed collateral returns to the cross account. */
export async function phoenixCloseIxs(authority: string, symbol: string, subaccount?: number) {
  const acct = await phoenixAccount(authority, [symbol]);
  // the row the user clicked, when the app names it; otherwise the first isolated position in this market
  const pos = acct.positions.find((x) => x.subaccount > 0 && (subaccount == null || x.subaccount === subaccount));
  if (!pos) throw new Error(`No open ${symbol} hedge on Phoenix.`);
  const m = await phoenixMarket(symbol);
  const quantity = Number(Math.abs(pos.size).toFixed(m.baseLotsDecimals));
  const instructions = await call('/v1/ix/place-isolated-market-order', {
    authority, symbol, side: pos.size > 0 ? 'sell' : 'buy', quantity, transferAmount: 0, isReduceOnly: true, allowCrossAndIsolatedForAsset: true,
  });
  return { instructions, quantity, side: pos.size > 0 ? 'sell' : 'buy', ...(await blockhash()) };
}

const fillCache = new Map<string, { at: number; v: PhoenixFill[] }>();
export interface PhoenixFill { t: number; symbol: string; side: 'buy' | 'sell'; size: number; price: number; pnl: number; fee: number; signature: string; /** made the position smaller (a close) */ reduce: boolean; liquidation: boolean }
/** The wallet's recent fills on Phoenix (public trade history), newest first. Cached for 15 seconds. */
export async function phoenixFills(authority: string): Promise<PhoenixFill[]> {
  const hit = fillCache.get(authority);
  if (hit && Date.now() - hit.at < 15_000) return hit.v;
  const r = await fetch(`${API}/v1/trader/${authority}/trades-history?limit=100`, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`Phoenix trade history ${r.status}`);
  const j: any = await r.json();
  const v: PhoenixFill[] = (j.data ?? []).map((f: any) => {
    const d = Number(f.baseLotsDelta);
    const before = Math.abs(Number(f.baseLotsBefore) || 0), after = Math.abs(Number(f.baseLotsAfter) || 0);
    return { t: Date.parse(f.timestamp), symbol: String(f.marketSymbol), side: d > 0 ? 'buy' : 'sell', size: Math.abs(d), price: Number(f.price), pnl: Number(f.realizedPnl) || 0, fee: Number(f.fees) || 0, signature: String(f.signature), reduce: after < before, liquidation: /liquidat/i.test(String(f.instructionType ?? '') + String(f.tradeType ?? '')) } as PhoenixFill;
  }).filter((f: PhoenixFill) => f.size > 0 && f.price > 0);
  fillCache.set(authority, { at: Date.now(), v });
  return v;
}

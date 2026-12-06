/**
 * Jupiter Prediction API (beta) — executes Polymarket- and Kalshi-sourced markets on Solana.
 * The server only builds UNSIGNED transactions; the user signs in their own wallet.
 * Docs: https://developers.jup.ag/docs/prediction
 */
const BASE = 'https://api.jup.ag/prediction/v1';
export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const key = () => process.env.JUP_API_KEY || '';

const MIN_GAP = Number(process.env.JUP_MIN_GAP_MS ?? 1100);
const qcache = new Map<string, { at: number; q: JupQuote }>();

// The key tier rate-limits bursts, so requests go out one per MIN_GAP. Two lanes: user-facing calls
// (quotes, orders, wallet history) always go before background crawling (catalogue pages, trade polling).
const lanes: { fg: (() => void)[]; bg: (() => void)[] } = { fg: [], bg: [] };
let last = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
function pump() {
  if (timer) return;
  const next = lanes.fg.shift() ?? lanes.bg.shift();
  if (!next) return;
  const wait = Math.max(0, last + MIN_GAP - Date.now());
  timer = setTimeout(() => { timer = null; last = Date.now(); next(); pump(); }, wait);
}
const slot = (bg: boolean) => new Promise<void>((r) => { lanes[bg ? 'bg' : 'fg'].push(r); pump(); });

/** Background request: waits behind every user-facing call. */
export const jupBg = <T = any>(path: string, init?: RequestInit) => jup<T>(path, init, 0, true);

export async function jup<T = any>(path: string, init?: RequestInit, attempt = 0, bg = false): Promise<T> {
  await slot(bg);
  const r = await fetch(BASE + path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(key() ? { 'x-api-key': key() } : {}), ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await r.text();
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    j = { message: text };
  }
  if (r.status === 429 && attempt < 3) {
    await new Promise((res) => setTimeout(res, 1500 * (attempt + 1)));
    return jup<T>(path, init, attempt + 1, bg);
  }
  if (!r.ok) {
    const msg = j?.message || j?.error || `Jupiter ${r.status}`;
    const e = new Error(r.status === 404 || j?.code === 'market_not_found' ? 'This market is not available on Jupiter yet.' : msg);
    (e as any).status = r.status;
    throw e;
  }
  return j as T;
}

export interface JupQuote {
  marketId: string;
  isYes: boolean;
  status: string;
  /** dollars per contract to buy the requested side right now */
  buyPrice: number | null;
  title?: string;
}

/** Live executable buy price for one side of a Jupiter market. */
export async function jupQuote(marketId: string, isYes: boolean, maxAgeMs = 5000): Promise<JupQuote> {
  const ck = `${marketId}:${isYes}`;
  const hit = qcache.get(ck);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.q;
  const pending = qinflight.get(ck);
  if (pending) return pending;
  const p = fetchQuote(marketId, isYes)
    .then((q) => { qcache.set(ck, { at: Date.now(), q }); return q; })
    .finally(() => qinflight.delete(ck));
  qinflight.set(ck, p);
  return p;
}
const qinflight = new Map<string, Promise<JupQuote>>();

async function fetchQuote(marketId: string, isYes: boolean): Promise<JupQuote> {
  const m: any = await jup(`/markets/${encodeURIComponent(marketId)}`);
  const p = m.pricing ?? m.data?.pricing ?? {};
  const micro = isYes ? p.buyYesPriceUsd : p.buyNoPriceUsd;
  return {
    marketId,
    isYes,
    status: m.status ?? m.data?.status ?? 'unknown',
    buyPrice: micro ? micro / 1e6 : null,
    title: m.title ?? m.data?.title,
  };
}

export interface JupOrder {
  transaction: string; // base64, unsigned
  orderPubkey?: string;
  positionPubkey?: string;
  contracts?: string;
  quote: JupQuote;
}

/** Build an unsigned buy order funded in USDC. Minimum $5. */
export async function jupBuildOrder(p: { owner: string; marketId: string; isYes: boolean; usd: number; maxPrice?: number }): Promise<JupOrder> {
  if (!(p.usd >= 5)) throw new Error('Minimum order on Jupiter is $5.');
  const quote = await jupQuote(p.marketId, p.isYes, 0);
  if (quote.status !== 'open') throw new Error(`Market is ${quote.status} on Jupiter.`);
  if (p.maxPrice !== undefined && (quote.buyPrice === null || quote.buyPrice > p.maxPrice))
    throw new Error(`Price moved to ${quote.buyPrice === null ? 'no quote' : (quote.buyPrice * 100).toFixed(1) + '¢'}, above your limit ${(p.maxPrice * 100).toFixed(1)}¢. Order not sent.`);
  const o: any = await jup('/orders', {
    method: 'POST',
    body: JSON.stringify({
      ownerPubkey: p.owner,
      marketId: p.marketId,
      isYes: p.isYes,
      isBuy: true,
      depositAmount: String(Math.floor(p.usd * 1e6)),
      depositMint: USDC,
    }),
  });
  return {
    transaction: o.transaction,
    orderPubkey: o.order?.orderPubkey,
    positionPubkey: o.order?.positionPubkey,
    contracts: o.order?.contractsDecimal ?? o.order?.contracts,
    quote,
  };
}

export async function jupOrderStatus(orderPubkey: string) {
  return jup(`/orders/status/${encodeURIComponent(orderPubkey)}`);
}

/** Open Jupiter Prediction positions of a Solana wallet (Polymarket- and Kalshi-sourced, plus Jupiter Forecast). */
export async function jupPositions(owner: string) {
  const d: any = await jup(`/positions?ownerPubkey=${encodeURIComponent(owner)}`);
  const u = (x: unknown) => (x === null || x === undefined ? null : Number(x) / 1e6);
  return (d.data ?? []).map((p: any) => {
    const provider = p.marketMetadata?.provider ?? (String(p.marketId).startsWith('BISON-') ? 'bisonfi' : 'polymarket');
    return {
      venue: provider === 'kalshi' ? 'kalshi' : provider === 'bisonfi' ? 'forecast' : 'polymarket',
      via: 'jupiter' as const,
      source: provider === 'bisonfi' ? 'Jupiter Forecast' : provider === 'kalshi' ? 'Kalshi via Jupiter' : 'Polymarket via Jupiter',
      title: p.eventMetadata?.title ?? p.marketId,
      outcome: `${p.marketMetadata?.title ?? ''} · ${p.isYes ? 'YES' : 'NO'}`,
      icon: p.eventMetadata?.imageUrl,
      size: Number(p.contractsDecimal ?? 0),
      avgPrice: u(p.avgPriceUsd),
      curPrice: u(p.markPriceUsd),
      value: u(p.valueUsd),
      cost: u(p.totalCostUsd),
      fees: u(p.feesPaidUsd),
      pnl: u(p.pnlUsdAfterFees ?? p.pnlUsd),
      claimable: !!p.claimable,
      url: `https://jup.ag/prediction`,
      position: p.pubkey,
      marketId: p.marketId,
      eventId: p.eventId ?? p.eventMetadata?.eventId ?? null,
      isYes: !!p.isYes,
    };
  });
}

// ---- exits: sell a position, sell everything, claim a win (unsigned; the wallet signs, Jupiter lands it via /execute) ----
export interface JupExitTx { transaction: string; context: unknown; position?: string }
const exitOf = (o: any, position?: string): JupExitTx => ({ transaction: o.transaction, context: o.execution?.context ?? null, position });

/** Sell every contract of one position at market. */
export async function jupClose(owner: string, position: string): Promise<JupExitTx> {
  const o: any = await jup(`/positions/${encodeURIComponent(position)}`, { method: 'DELETE', body: JSON.stringify({ ownerPubkey: owner }) });
  if (!o?.transaction) throw new Error('Jupiter did not return a sell transaction for this position.');
  return exitOf(o, position);
}

/** Sell part of a position: a sell order for an exact number of contracts. */
export async function jupSellPart(owner: string, position: string, contracts: number): Promise<JupExitTx> {
  if (!(contracts > 0)) throw new Error('Nothing to sell.');
  const o: any = await jup('/orders', { method: 'POST', body: JSON.stringify({ ownerPubkey: owner, positionPubkey: position, isBuy: false, contractsMicro: String(Math.floor(contracts * 100 + 1e-6) * 10_000) }) }); // venues accept 0.01-contract steps
  if (!o?.transaction) throw new Error('Jupiter did not return a sell transaction for this position.');
  return exitOf(o, position);
}

/** Sell every open position of a wallet; one transaction per position. */
export async function jupCloseAll(owner: string, slippageBps: number): Promise<JupExitTx[]> {
  const bps = Math.max(50, Math.min(5000, Math.round(slippageBps)));
  const o: any = await jup('/positions', { method: 'DELETE', body: JSON.stringify({ ownerPubkey: owner, minSellPriceSlippageBps: bps }) });
  return (o?.data ?? []).filter((x: any) => x?.transaction).map((x: any) => exitOf(x, x.order?.positionPubkey ?? x.position?.pubkey));
}

/** Claim the $1-per-contract payout of a winning position (Jupiter's keepers also auto-claim after 24 h). */
export async function jupClaim(owner: string, position: string): Promise<JupExitTx> {
  const o: any = await jup(`/positions/${encodeURIComponent(position)}/claim`, { method: 'POST', body: JSON.stringify({ ownerPubkey: owner }) });
  if (!o?.transaction) throw new Error('This position has nothing to claim yet.');
  return exitOf(o, position);
}

/** Submit a wallet-signed Jupiter Prediction transaction. */
export async function jupExecute(signedTransaction: string, context: unknown): Promise<{ status: string; signature?: string; error?: string }> {
  const r: any = await jup('/execute', { method: 'POST', body: JSON.stringify(context ? { signedTransaction, context } : { signedTransaction }) });
  if (r?.status && r.status !== 'Success') throw new Error(r.error || 'Jupiter could not land the transaction.');
  return { status: r?.status ?? 'Success', signature: r?.signature };
}


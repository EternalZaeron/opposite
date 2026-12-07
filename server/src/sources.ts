/**
 * The two outside sources a room is scored from, both public:
 *  - Phoenix: a wallet's perp fills (did it trade inside the round?)
 *  - Polymarket: two-outcome markets ending in the next week, for picks rooms
 */
const PHX = 'https://perp-api.phoenix.trade';
const GAMMA = 'https://gamma-api.polymarket.com';

export interface PhoenixFill { t: number; symbol: string; size: number; price: number }
const fillCache = new Map<string, { at: number; v: PhoenixFill[] }>();
export async function phoenixFills(wallet: string): Promise<PhoenixFill[]> {
  const hit = fillCache.get(wallet);
  if (hit && Date.now() - hit.at < 15_000) return hit.v;
  const r = await fetch(`${PHX}/v1/trader/${wallet}/trades-history?limit=100`, { signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`Phoenix trade history ${r.status}`);
  const j: any = await r.json();
  const v: PhoenixFill[] = (j.data ?? []).map((f: any) => ({ t: Date.parse(f.timestamp), symbol: String(f.marketSymbol), size: Math.abs(Number(f.baseLotsDelta)), price: Number(f.price) }))
    .filter((f: PhoenixFill) => f.size > 0 && f.price > 0);
  fillCache.set(wallet, { at: Date.now(), v });
  if (fillCache.size > 5000) fillCache.clear();
  return v;
}

export interface PmMarket { /** CLOB token ids of the two outcomes */ tokens?: [string, string]; marketId: string; eventTitle: string; title: string; yesLabel: string; noLabel: string; closeTime: number; icon?: string; category: string; volume: number; /** Polymarket's price of the first outcome, 0..1 */ yesPrice: number | null; /** crypto, sports; live = the game is being played right now */ kinds: PickCat[]; /** when the market's window opens (up/down markets), unix seconds */ startTime?: number; /** up/down: the coin, the window length, and the price it must end above */ coin?: string; span?: string; priceToBeat?: number }
export type PickCat = 'crypto' | 'sports' | 'live';
const CRYPTO = /\b(bitcoin|btc|ethereum|eth|solana|sol|xrp|ripple|dogecoin|doge|crypto|bnb|hyperliquid|hype|cardano|ada|litecoin|ltc|memecoin|stablecoin|microstrategy)\b/i;
let markets = new Map<string, PmMarket>();

function tokensOf(m: any): [string, string] | undefined {
  try { const t = JSON.parse(m.clobTokenIds ?? '[]'); return t.length === 2 ? [String(t[0]), String(t[1])] : undefined; } catch { return undefined; }
}
/** sports (and esports) games carry a game id or a market type; crypto shows in its series or its question */
function kindsOf(m: any, ev: any): PickCat[] {
  const k: PickCat[] = [];
  const sports = !!(m.sportsMarketType || m.gameStartTime || ev?.gameId);
  if (sports) { k.push('sports'); if (ev?.live === true && ev?.ended !== true) k.push('live'); }
  else if (CRYPTO.test(`${ev?.seriesSlug ?? ''} ${m.seriesSlug ?? ''} ${ev?.title ?? ''} ${m.question ?? ''}`)) k.push('crypto');
  return k;
}
async function refresh() {
  const next = new Map<string, PmMarket>();
  const from = new Date().toISOString(), to = new Date(Date.now() + 8 * 86400_000).toISOString();
  for (let offset = 0; offset < 2000; offset += 500) {
    const r = await fetch(`${GAMMA}/markets?active=true&closed=false&end_date_min=${from}&end_date_max=${to}&limit=500&offset=${offset}&order=volume24hr&ascending=false`, { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) break;
    const rows: any[] = await r.json();
    for (const m of rows) {
      let outs: string[] = [];
      try { outs = JSON.parse(m.outcomes ?? '[]'); } catch { /* skip */ }
      if (outs.length !== 2 || !m.endDate || m.acceptingOrders === false) continue;
      const ev = m.events?.[0];
      let px: number[] = [];
      try { px = JSON.parse(m.outcomePrices ?? '[]').map(Number); } catch { /* none */ }
      next.set(`POLY-${m.id}`, {
        marketId: `POLY-${m.id}`, eventTitle: ev?.title ?? m.question, title: m.groupItemTitle || m.question, yesLabel: outs[0], noLabel: outs[1],
        closeTime: Date.parse(m.endDate), icon: m.icon || m.image || undefined, category: ev?.category ?? m.category ?? '', volume: Number(m.volume24hr) || 0, yesPrice: px[0] > 0 && px[0] < 1 ? px[0] : null,
        kinds: kindsOf(m, ev), tokens: tokensOf(m),
      });
    }
    if (rows.length < 500) break;
  }
  if (next.size) markets = next;
}

export function startSources() {
  startUpDown();
  const loop = () => refresh().catch((e) => console.warn('polymarket', (e as Error).message)).finally(() => setTimeout(loop, 3 * 60_000));
  loop();
}
// ---- crypto Up or Down: 15-minute, hourly and 4-hour windows for BTC, ETH, SOL, XRP, read series by series ----
// (they trade little each, so the volume-sorted list above never reaches them)
const UPDOWN_SLUGS = ['btc', 'eth', 'sol', 'solana', 'xrp'].flatMap((c) => ['5m', '15m', 'hourly', '4h'].map((w) => `${c}-up-or-down-${w}`));
let seriesIds: { at: number; ids: { id: string; slug: string }[] } = { at: 0, ids: [] };
let updown = new Map<string, PmMarket>();
async function refreshUpDown() {
  if (Date.now() - seriesIds.at > 6 * 3600_000) {
    const ids: { id: string; slug: string }[] = [];
    for (const slug of UPDOWN_SLUGS) {
      const r = await fetch(`${GAMMA}/series?slug=${slug}`, { signal: AbortSignal.timeout(10_000) }).catch(() => null);
      const d: any[] = r?.ok ? await r.json().catch(() => []) : [];
      if (d[0]?.id && d[0]?.active !== false) ids.push({ id: String(d[0].id), slug });
    }
    if (ids.length) seriesIds = { at: Date.now(), ids };
  }
  const next = new Map<string, PmMarket>();
  const from = new Date().toISOString();
  for (const { id, slug } of seriesIds.ids) {
    const coin = ({ btc: 'BTC', eth: 'ETH', sol: 'SOL', solana: 'SOL', xrp: 'XRP' } as Record<string, string>)[slug.split('-')[0]];
    const span = ({ '5m': '5 min', '15m': '15 min', hourly: '1 hour', '4h': '4 hours' } as Record<string, string>)[slug.split('-').pop()!];
    const r = await fetch(`${GAMMA}/events?series_id=${id}&closed=false&end_date_min=${from}&limit=50&order=endDate&ascending=true`, { signal: AbortSignal.timeout(15_000) }).catch(() => null);
    const evs: any[] = r?.ok ? await r.json().catch(() => []) : [];
    for (const ev of evs) for (const m of ev.markets ?? []) {
      let outs: string[] = [], px: number[] = [];
      try { outs = JSON.parse(m.outcomes ?? '[]'); px = JSON.parse(m.outcomePrices ?? '[]').map(Number); } catch { /* skip */ }
      if (outs.length !== 2 || !m.endDate || m.acceptingOrders === false || m.closed) continue;
      const start = Date.parse(m.eventStartTime ?? ev.startTime ?? '');
      next.set(`POLY-${m.id}`, {
        marketId: `POLY-${m.id}`, eventTitle: ev.title ?? m.question, title: m.question, yesLabel: outs[0], noLabel: outs[1],
        closeTime: Date.parse(m.endDate), icon: m.icon || ev.icon || undefined, category: 'crypto', volume: Number(m.volume24hr) || 0,
        yesPrice: px[0] > 0 && px[0] < 1 ? px[0] : null, kinds: ['crypto'], startTime: start > 0 ? start / 1000 : undefined, tokens: tokensOf(m),
        coin, span, priceToBeat: Number(ev.eventMetadata?.priceToBeat) > 0 ? Number(ev.eventMetadata.priceToBeat) : undefined,
      });
    }
  }
  if (next.size) updown = next;
}
export function startUpDown() {
  const loop = () => refreshUpDown().catch((e) => console.warn('updown', (e as Error).message)).finally(() => setTimeout(loop, 2 * 60_000));
  loop();
}
export const pmMarket = (id: string) => markets.get(id) ?? updown.get(id);
/** Polymarket publishes an up/down window's price to beat (Chainlink at the open) shortly after it opens: ask for it at most every 10 s */
const ptbAsked = new Map<string, number>();
export async function pmPriceToBeat(m: PmMarket): Promise<number | undefined> {
  if (m.priceToBeat != null) return m.priceToBeat;
  const n = /^POLY-(\d+)$/.exec(m.marketId)?.[1];
  if (!n || Date.now() - (ptbAsked.get(m.marketId) ?? 0) < 10_000) return undefined;
  ptbAsked.set(m.marketId, Date.now());
  if (ptbAsked.size > 5000) ptbAsked.clear();
  const r = await fetch(`${GAMMA}/markets?id=${n}`, { signal: AbortSignal.timeout(6000) }).catch(() => null);
  const g: any = r?.ok ? (await r.json().catch(() => null))?.[0] : null;
  const v = Number(g?.events?.[0]?.eventMetadata?.priceToBeat);
  if (v > 0) m.priceToBeat = v;
  return m.priceToBeat;
}
/** the live price of the first outcome (0..1) straight from Polymarket; null when it can't be read or the market is closed */
export async function pmLivePrice(id: string): Promise<number | null> {
  const n = /^POLY-(\d+)$/.exec(id)?.[1];
  if (!n) return null;
  const r = await fetch(`${GAMMA}/markets?id=${n}`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
  const g: any = r?.ok ? (await r.json().catch(() => null))?.[0] : null;
  if (!g || g.closed || g.acceptingOrders === false) return null;
  let px: number[] = [];
  try { px = JSON.parse(g.outcomePrices ?? '[]').map(Number); } catch { /* none */ }
  return px[0] > 0 && px[0] < 1 ? px[0] : null;
}
/** up/down windows first by when they close (the next one is the one to pick), then everything else by volume */
export const pmMarkets = () => [...[...updown.values()].sort((a, b) => a.closeTime - b.closeTime), ...[...markets.values()].filter((m) => !updown.has(m.marketId)).sort((a, b) => b.volume - a.volume)];

// ---- live order-book quotes (public CLOB reads): what a buy pays (ask) and a sell gets (bid) ----
const CLOB = 'https://clob.polymarket.com';
export interface Quote { bid: number; ask: number; at: number }
const quotes = new Map<string, Quote>();
export async function pmQuotes(tokens: string[], maxAgeMs = 2500): Promise<Map<string, Quote>> {
  const need = [...new Set(tokens)].filter((t) => !(Date.now() - (quotes.get(t)?.at ?? 0) < maxAgeMs));
  for (let i = 0; i < need.length; i += 80) {
    const chunk = need.slice(i, i + 80);
    const r = await fetch(`${CLOB}/prices`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(chunk.flatMap((t) => [{ token_id: t, side: 'BUY' }, { token_id: t, side: 'SELL' }])), signal: AbortSignal.timeout(6000) }).catch(() => null);
    const j: any = r?.ok ? await r.json().catch(() => null) : null;
    for (const t of chunk) {
      const a = Number(j?.[t]?.BUY), b = Number(j?.[t]?.SELL);
      if (a > 0 && b > 0) quotes.set(t, { bid: Math.min(a, b), ask: Math.max(a, b), at: Date.now() });
    }
  }
  if (quotes.size > 20_000) quotes.clear();
  // only quotes this fresh: a book that went away (a goal, a resolution) must not be traded at its old price
  const fresh = Math.max(maxAgeMs, 3000) + 1000;
  const out = new Map<string, Quote>();
  for (const t of tokens) { const x = quotes.get(t); if (x && Date.now() - x.at <= fresh) out.set(t, x); }
  return out;
}
/** a token's price over the last hours, one point a minute, for the chart */
const hist = new Map<string, { at: number; v: { t: number; p: number }[] }>();
export async function pmHistory(token: string, interval = '6h'): Promise<{ t: number; p: number }[]> {
  const key = `${token}:${interval}`, hit = hist.get(key);
  if (hit && Date.now() - hit.at < 30_000) return hit.v;
  if (hist.size > 2000) hist.clear();
  const r = await fetch(`${CLOB}/prices-history?market=${encodeURIComponent(token)}&interval=${interval}&fidelity=1`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
  const j: any = r?.ok ? await r.json().catch(() => null) : null;
  const v = (j?.history ?? []).map((x: any) => ({ t: Number(x.t), p: Number(x.p) })).filter((x: any) => x.t > 0 && x.p >= 0);
  hist.set(key, { at: Date.now(), v });
  return v;
}

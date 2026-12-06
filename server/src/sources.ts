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

export interface PmMarket { marketId: string; eventTitle: string; title: string; yesLabel: string; noLabel: string; closeTime: number; icon?: string; category: string; volume: number; /** Polymarket's price of the first outcome, 0..1 */ yesPrice: number | null; /** crypto, sports; live = the game is being played right now */ kinds: PickCat[] }
export type PickCat = 'crypto' | 'sports' | 'live';
const CRYPTO = /\b(bitcoin|btc|ethereum|eth|solana|sol|xrp|ripple|dogecoin|doge|crypto|bnb|hyperliquid|hype|cardano|ada|litecoin|ltc|memecoin|stablecoin|microstrategy)\b/i;
let markets = new Map<string, PmMarket>();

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
        kinds: kindsOf(m, ev),
      });
    }
    if (rows.length < 500) break;
  }
  if (next.size) markets = next;
}

export function startSources() {
  const loop = () => refresh().catch((e) => console.warn('polymarket', (e as Error).message)).finally(() => setTimeout(loop, 3 * 60_000));
  loop();
}
export const pmMarket = (id: string) => markets.get(id);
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
export const pmMarkets = () => [...markets.values()].sort((a, b) => b.volume - a.volume);

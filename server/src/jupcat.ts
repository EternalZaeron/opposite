/**
 * Catalogue of the Polymarket markets Jupiter Prediction can execute on Solana: real-money picks rooms
 * only offer these, so every pick can be bought with one signature.
 */
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { jupBg } from './jupiter.ts';

const FILE = new URL('../.cache/jupcat.json', import.meta.url);

export interface JupExec { marketId: string; isYes: boolean }
export interface JupMarket {
  marketId: string;
  /** the Jupiter event it belongs to: comments and theses are kept per event */
  eventId: string;
  provider: 'polymarket' | 'kalshi';
  eventTitle: string;
  title: string;
  category: string;
  closeTime: number;
  /** label of what buying YES on this market means */
  yesLabel: string;
  noLabel?: string;
  icon?: string;
  /** crypto markets only: Polymarket CLOB token ids [YES, NO] and market open time (ms) */
  tokens?: string[];
  openTime?: number;
}

const byOutcome = new Map<string, JupExec>(); // `${conditionId}|${outcome lower}` → exec
const markets = new Map<string, JupMarket>();
let loadedAt = 0;
let loading = false;

async function page(provider: string, start: number): Promise<{ data: any[]; hasNext: boolean }> {
  const d: any = await jupBg(`/events?provider=${provider}&start=${start}&end=${start + 100}`);
  return { data: d.data ?? [], hasNext: !!d.pagination?.hasNext };
}

export async function refreshJupCatalog() {
  if (loading) return;
  loading = true;
  try {
    const nextOutcome = new Map<string, JupExec>();
    const nextMarkets = new Map<string, JupMarket>();
    let cut = false; // a page failed: the list is incomplete
    for (const provider of ['polymarket'] as const) { // picks are judged on Polymarket's own resolution
      for (let start = 0; start < 6000; start += 100) {
        let pg;
        try { pg = await page(provider, start); } catch { cut = true; break; }
        for (const e of pg.data) {
          const eventTitle = e.metadata?.title ?? e.eventId;
          for (const m of e.markets ?? []) {
            if (m.status !== 'open') continue;
            const opts: { label: string; buyYes: boolean }[] = m.marketOptions ?? [];
            nextMarkets.set(m.marketId, {
              marketId: m.marketId, eventId: String(e.eventId), provider, eventTitle, title: m.title ?? '', category: e.category ?? '',
              closeTime: Number(m.closeTime) * 1000, icon: m.imageUrl ?? e.metadata?.imageUrl ?? undefined,
              yesLabel: opts.find((o) => o.buyYes)?.label ?? m.title ?? 'Yes',
              noLabel: opts.find((o) => !o.buyYes)?.label,
              ...(e.category === 'crypto' && provider === 'polymarket' && !/^POLY-\d+-\d+$/.test(m.marketId) ? { tokens: m.clobTokenIds, openTime: Number(m.openTime) * 1000 } : {}),
            });
            if (provider !== 'polymarket' || !m.conditionId) continue;
            const outs: string[] = m.outcomes ?? [];
            const k = /^POLY-\d+-(\d+)$/.exec(m.marketId)?.[1];
            if (k !== undefined) {
              // 2-way market split per outcome: POLY-<id>-<k> buys outcome k
              const name = outs[Number(k)];
              if (name) nextOutcome.set(`${m.conditionId}|${name.toLowerCase()}`, { marketId: m.marketId, isYes: true });
            } else if (outs.length === 2) {
              nextOutcome.set(`${m.conditionId}|${outs[0].toLowerCase()}`, { marketId: m.marketId, isYes: true });
              nextOutcome.set(`${m.conditionId}|${outs[1].toLowerCase()}`, { marketId: m.marketId, isYes: false });
            }
          }
        }
        if (!pg.hasNext || !pg.data.length) break;
      }
    }
    // an incomplete read must not replace a fuller catalogue: markets would lose their Buy buttons until the next refresh
    if (nextMarkets.size && !(cut && nextMarkets.size < markets.size * 0.95)) {
      byOutcome.clear(); for (const [a, b] of nextOutcome) byOutcome.set(a, b);
      markets.clear(); for (const [a, b] of nextMarkets) markets.set(a, b);
      loadedAt = Date.now();
      try {
        await mkdir(new URL('../.cache/', import.meta.url), { recursive: true });
        const tmp = new URL(FILE.href + '.tmp');
        await writeFile(tmp, JSON.stringify({ loadedAt, markets: [...markets.values()], outcomes: [...byOutcome] }));
        await rename(tmp, FILE);
      } catch { /* cache is optional */ }
    }
  } finally {
    loading = false;
  }
}

export async function startJupCatalog() {
  // last saved catalogue first, so Buy buttons work right after a restart
  try {
    const j = JSON.parse(await readFile(FILE, 'utf8'));
    for (const m of j.markets as JupMarket[]) markets.set(m.marketId, m);
    for (const [k, v] of j.outcomes as [string, JupExec][]) byOutcome.set(k, v);
    loadedAt = j.loadedAt;
  } catch { /* first run */ }
  refreshJupCatalog().catch(() => {});
  setInterval(() => refreshJupCatalog().catch(() => {}), 15 * 60_000);
}

export const jupMarket = (marketId: string) => markets.get(marketId);
export const jupMarkets = () => markets.values();

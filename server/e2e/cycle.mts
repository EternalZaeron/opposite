/**
 * The whole room, fast, on the live site (devnet): perps (2 rounds × 2 min) and picks (1 round × 5 min, BTC up/down 5m)
 * run side by side: create, join, test player, start, trade / bet, rounds scored, winners settled on Solana, prizes collected.
 * Unlisted test rooms only (short rounds are allowed only for them).
 */
import { generateKeyPairSigner, getTransactionDecoder, getBase64Encoder, getBase64EncodedWireTransaction, partiallySignTransaction } from '@solana/kit';
const B = 'https://opposite.pro/api/arena';
const t0 = Date.now();
const log = (tag: string, ...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${tag}`, ...a);
const raw = async (p: string, b?: any) => { const r = await fetch(B + p, b ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) } : {}); return { ok: r.ok, j: await r.json() }; };
const req = async (p: string, b?: any) => { const { ok, j } = await raw(p, b); if (!ok) throw new Error(p + ': ' + j.error); return j; };
const sign = async (tx: string, s: any) => getBase64EncodedWireTransaction(await partiallySignTransaction([s.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(tx)) as any));
const run = async (p: string, b: any, s: any) => { const { tx, room } = await req(p, b); return { room: room ?? b.room, sig: (await req('/send', { tx: await sign(tx, s), room: room ?? b.room })).signature }; };
const sleep = (ms: number) => new Promise((f) => setTimeout(f, ms));
const view = (room: string) => req(`/rooms/${room}`);
const bal = async (w: string) => (await req(`/balance/${w}`)).usd;
async function waitFor(tag: string, room: string, ok: (v: any) => boolean, maxMs: number) {
  let last = '';
  for (const end = Date.now() + maxMs; Date.now() < end; await sleep(5000)) {
    const v = await view(room);
    const s = `${v.status} round ${v.round + 1}/${v.rounds} results ${v.results.length}`;
    if (s !== last) { log(tag, s); last = s; }
    if (ok(v)) return v;
  }
  throw new Error(`${tag}: timed out`);
}
async function collect(tag: string, room: string, v: any, players: Record<string, any>) {
  log(tag, 'settled:', v.settleSig?.slice(0, 16), 'winners', v.winners.map((w: string) => w.slice(0, 4)), 'amounts', v.amounts.map((a: number) => a / 1e6), 'pot', v.pot / 1e6);
  for (const [name, s] of Object.entries(players)) {
    const i = v.winners.indexOf(s.address);
    if (i < 0) { log(tag, `${name}: no place`); continue; }
    const before = await bal(s.address);
    await run('/claim', { wallet: s.address, room }, s);
    await sleep(3000);
    log(tag, `${name}: place ${i + 1}, collected ${(await bal(s.address)) - before} (expected ${v.amounts[i] / 1e6})`);
  }
}

async function perps() {
  const T = 'PERPS', A = await generateKeyPairSigner(), Bp = await generateKeyPairSigner();
  await req('/faucet', { wallet: A.address }); await sleep(61_000); await req('/faucet', { wallet: Bp.address });
  const { room } = await run('/create', { title: 'cycle perps', mode: 'trading', paper: true, entry: 10, maxPlayers: 6, roundMins: 2, rounds: 2, startInMins: 0, payout: 'top3', unlisted: true, wallet: A.address }, A);
  await run('/join', { wallet: A.address, room }, A);
  await run('/join', { wallet: Bp.address, room }, Bp);
  await req('/bot', { room, wallet: A.address });
  await run('/start', { wallet: A.address, room }, A);
  log(T, 'started', room);
  const trade = async (s: any, q: any) => { const b = await req('/paper/build', { room, wallet: s.address, ...q }); return (await req('/paper/order', { room, wallet: s.address, nonce: b.nonce, tx: await sign(b.tx, s) })).message; };
  log(T, 'A long', await trade(A, { act: 'market', symbol: 'SOL', side: 'buy', usd: 5000, leverage: 10 }));
  log(T, 'B short', await trade(Bp, { act: 'market', symbol: 'SOL', side: 'sell', usd: 5000, leverage: 10 }));
  let v = await waitFor(T, room, (x) => x.results.length >= 1, 5 * 60_000);
  log(T, 'round 1:', v.results[0].scores.map((s: any) => `${s.wallet.slice(0, 4)} ${s.out ? 'OUT' : 'in'} ${s.why ?? ''} ${(s.pct ?? 0).toFixed(3)}%`).join(' | '));
  for (const [n, s] of [['A', A], ['B', Bp]] as const) {
    if (v.players.find((p: any) => p.wallet === s.address)?.alive) log(T, `${n} round 2`, await trade(s, { act: 'close', symbol: 'SOL' }).catch((e) => e.message));
  }
  v = await waitFor(T, room, (x) => x.status === 'settled', 8 * 60_000);
  log(T, 'round 2:', v.results[1]?.scores.map((s: any) => `${s.wallet.slice(0, 4)} ${s.out ? 'OUT' : 'in'} ${s.why ?? ''} ${(s.pct ?? 0).toFixed(3)}%`).join(' | '));
  await collect(T, room, v, { A, B: Bp });
}

async function picks() {
  const T = 'PICKS', A = await generateKeyPairSigner(), Bp = await generateKeyPairSigner();
  await sleep(125_000); // the faucet hands out once a minute per address
  await req('/faucet', { wallet: A.address }); await sleep(61_000); await req('/faucet', { wallet: Bp.address });
  const { room } = await run('/create', { title: 'cycle picks', mode: 'picks', category: 'crypto', entry: 10, maxPlayers: 6, roundMins: 5, rounds: 1, startInMins: 2, payout: 'top3', unlisted: true, wallet: A.address }, A);
  await run('/join', { wallet: A.address, room }, A);
  await run('/join', { wallet: Bp.address, room }, Bp);
  const v0 = await view(room);
  log(T, 'created', room, 'starts', new Date(v0.startTs * 1000).toISOString().slice(11, 19));
  const mk = await req(`/markets/${room}`);
  log(T, 'markets for round 1:', mk.markets.map((m: any) => m.title).join(' | '));
  const m = mk.markets.find((x: any) => /Bitcoin/.test(x.title)) ?? mk.markets[0];
  const bet = async (s: any, isYes: boolean) => { const b = await req('/pick/build', { room, wallet: s.address, market: m.marketId, isYes, usd: 25 }); return (await req('/pick/order', { room, wallet: s.address, nonce: b.nonce, tx: await sign(b.tx, s) })).message; };
  log(T, 'A Up', await bet(A, true));
  log(T, 'B Down', await bet(Bp, false));
  const v = await waitFor(T, room, (x) => x.status === 'settled', 25 * 60_000);
  log(T, 'round 1:', v.results[0]?.scores.map((s: any) => `${s.wallet.slice(0, 4)} ${s.out ? 'OUT' : 'in'} ${s.pick?.title?.split(' · ').pop()} ${s.pick?.result} ${s.pick?.payout ?? ''}`).join(' | '));
  await collect(T, room, v, { A, B: Bp });
}

const res = await Promise.allSettled([perps(), picks()]);
for (const r of res) if (r.status === 'rejected') log('FAILED', (r.reason as Error).message);
log('done');

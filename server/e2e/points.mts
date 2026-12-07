/** Points format (copy of pred.mts): nobody is out, a point per player beaten each round. two players buy and sell outcome shares at the live book; rounds are scored by PnL; winner collects. */
import { generateKeyPairSigner, getTransactionDecoder, getBase64Encoder, getBase64EncodedWireTransaction, partiallySignTransaction } from '@solana/kit';
const B = process.env.ARENA_URL ?? 'https://opposite.pro/api/arena', t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s]`, ...a);
const raw = async (p: string, b?: any) => { const r = await fetch(B + p, b ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) } : {}); return { ok: r.ok, j: await r.json() }; };
const req = async (p: string, b?: any) => { const { ok, j } = await raw(p, b); if (!ok) throw new Error(p + ': ' + j.error); return j; };
const sign = async (tx: string, s: any) => getBase64EncodedWireTransaction(await partiallySignTransaction([s.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(tx)) as any));
const run = async (p: string, b: any, s: any) => { const { tx, room } = await req(p, b); await req('/send', { tx: await sign(tx, s), room: room ?? b.room }); return room ?? b.room; };
const sleep = (ms: number) => new Promise((f) => setTimeout(f, ms));
const [A, Bw] = [await generateKeyPairSigner(), await generateKeyPairSigner()];
await req('/faucet', { wallet: A.address }); await sleep(75_000); await req('/faucet', { wallet: Bw.address });
const room = await run('/create', { title: 'Points e2e', mode: 'picks', category: 'crypto', paper: true, entry: 5, maxPlayers: 4, roundMins: 2, rounds: 2, startInMins: 2, payout: 'top3', format: 'points', bankroll: 1000, unlisted: true, wallet: A.address }, A);
await run('/join', { wallet: A.address, room }, A); await run('/join', { wallet: Bw.address, room }, Bw);
const v0 = await req('/rooms/' + room);
log('room', room, 'format', v0.format, 'bankroll', v0.bankroll, 'starts', new Date(v0.startTs * 1000).toISOString().slice(11, 19));
const trade = async (w: any, q: any) => { for (let i = 0; ; i++) { try { const b = await req('/pred/build', { room, wallet: w.address, ...q }); return (await req('/pred/order', { room, wallet: w.address, nonce: b.nonce, tx: await sign(b.tx, w) })).message; } catch (e) { if (i > 3 || !/price moved|Blockhash/.test((e as Error).message)) throw e; await sleep(1500); } } };
await raw('/pred/build', { room, wallet: A.address, act: 'buy', market: 'POLY-1', outcome: 0, usd: 10 }).then((r) => log('before start ->', r.j.error));
while (Date.now() / 1000 < v0.startTs + 3) await sleep(2000);
const st = await req(`/pred/${room}?wallet=${A.address}`);
const m = st.markets.find((x: any) => /Bitcoin/.test(x.title)) ?? st.markets[0];
log('markets', st.markets.length, 'first:', m.title, m.outcomes.map((o: any) => `${o.label} ${o.bid}/${o.ask}`).join(' · '), 'cash', st.cash);
log('A', await trade(A, { act: 'buy', market: m.marketId, outcome: 0, usd: 400 }));
log('B', await trade(Bw, { act: 'buy', market: m.marketId, outcome: 1, usd: 300 }));
await raw('/pred/build', { room, wallet: A.address, act: 'buy', market: m.marketId, outcome: 0, usd: 900 }).then((r) => log('over cash ->', r.j.error));
log('A', await trade(A, { act: 'sell', market: m.marketId, outcome: 0, frac: 0.5 }));
const sa = await req(`/pred/${room}?wallet=${A.address}`);
log('A book: cash', sa.cash.toFixed(2), 'equity', sa.equity.toFixed(2), 'pos', JSON.stringify(sa.pos.map((p: any) => [p.label, +p.shares.toFixed(2), +p.avg.toFixed(3), +p.pnl.toFixed(2)])));
const lv = await req('/rooms/' + room);
log('live', JSON.stringify(lv.live?.map((x: any) => [x.wallet === A.address ? 'A' : 'B', x.trades, +(x.pct ?? 0).toFixed(3), x.out, x.points, x.why])));
let r2done = false;
for (;;) {
  const v = await req('/rooms/' + room);
  if (v.results.length >= 1 && v.status !== 'settled') { log('results', JSON.stringify(v.results.map((r: any) => r.scores.map((s: any) => [s.wallet === A.address ? 'A' : 'B', +(s.pct ?? 0).toFixed(3), s.out, s.points, s.why])))); if (!r2done && v.results.length === 1 && v.status === 'live') { r2done = true; log('A r2', await trade(A, { act: 'sell', market: m.marketId, outcome: 0, frac: 1 }).catch((e) => e.message)); } }
  if (v.status === 'settled') {
    log('settled; winners', v.winners.map((w: string) => (w === A.address ? 'A' : 'B')), 'amounts', v.amounts, 'rounds', JSON.stringify(v.results.map((r: any) => r.scores.map((s: any) => [s.wallet === A.address ? 'A' : 'B', +(s.pct ?? 0).toFixed(3), s.out, s.points]))));
    const win = v.winners[0] === A.address ? A : Bw;
    const before = (await req(`/balance/${win.address}`)).usd; await run('/claim', { wallet: win.address, room }, win); await sleep(3000);
    log('collected', (await req(`/balance/${win.address}`)).usd - before, 'of', v.amounts[0]);
    break;
  }
  if (v.status === 'ending' || v.results.length) await sleep(15_000); else await sleep(20_000);
  if (Date.now() - t0 > 14 * 60_000) { log('timeout, status', v.status); break; }
}

/** Picks over two 5-minute rounds (BTC/ETH/SOL/XRP up/down 5m): next window listed during round 1, a skipped pick is out. */
import { generateKeyPairSigner, getTransactionDecoder, getBase64Encoder, getBase64EncodedWireTransaction, partiallySignTransaction } from '@solana/kit';
const B = 'https://opposite.pro/api/arena', t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s]`, ...a);
const raw = async (p: string, b?: any) => { const r = await fetch(B + p, b ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) } : {}); return { ok: r.ok, j: await r.json() }; };
const req = async (p: string, b?: any) => { const { ok, j } = await raw(p, b); if (!ok) throw new Error(p + ': ' + j.error); return j; };
const sign = async (tx: string, s: any) => getBase64EncodedWireTransaction(await partiallySignTransaction([s.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(tx)) as any));
const run = async (p: string, b: any, s: any) => { const { tx, room } = await req(p, b); await req('/send', { tx: await sign(tx, s), room: room ?? b.room }); return room ?? b.room; };
const sleep = (ms: number) => new Promise((f) => setTimeout(f, ms));
const hm = (s: number) => new Date(s * 1000).toISOString().slice(11, 16);
const P = { A: await generateKeyPairSigner(), B: await generateKeyPairSigner(), C: await generateKeyPairSigner() };
await sleep(75_000);
for (const [i, s] of Object.values(P).entries()) { if (i) await sleep(75_000); log("faucet", i); await req('/faucet', { wallet: s.address }); }
const room = await run('/create', { title: 'picks x2', mode: 'picks', category: 'crypto', entry: 10, maxPlayers: 6, roundMins: 5, rounds: 2, startInMins: 2, payout: 'top3', unlisted: true, wallet: P.A.address }, P.A);
for (const s of Object.values(P)) await run('/join', { wallet: s.address, room }, s);
const bet = async (s: any, m: any, isYes: boolean) => { const b = await req('/pick/build', { room, wallet: s.address, market: m.marketId, isYes, usd: 25 }); return (await req('/pick/order', { room, wallet: s.address, nonce: b.nonce, tx: await sign(b.tx, s) })).message; };
let mk = await req(`/markets/${room}`);
log('round', mk.round + 1, hm(mk.roundStart), '-', hm(mk.roundEnd), mk.markets.map((m: any) => m.title.replace(/ - December.*?,/, '')).join(' | '));
const btc = mk.markets.find((m: any) => /Bitcoin/.test(m.title));
log('A Up', await bet(P.A, btc, true)); log('B Down', await bet(P.B, btc, false)); log('C Up', await bet(P.C, btc, true));
// round 1 is on: the next window must be offered for round 2
for (let i = 0; i < 40; i++) { mk = await req(`/markets/${room}`); if (mk.round >= 1) break; await sleep(10_000); }
log('round', mk.round + 1, hm(mk.roundStart), '-', hm(mk.roundEnd), mk.markets.map((m: any) => m.title.replace(/ - December.*?,/, '')).join(' | '));
const btc2 = mk.markets.find((m: any) => /Bitcoin/.test(m.title));
log('wrong window refused:', (await raw('/pick/build', { room, wallet: P.A.address, market: btc.marketId, isYes: true, usd: 25 })).j.error);
log('A Up r2', await bet(P.A, btc2, true).catch((e) => e.message));
log('C skips round 2; B', await bet(P.B, btc2, false).catch((e) => e.message));
for (let last = ''; ; await sleep(15_000)) {
  const v = await req(`/rooms/${room}`);
  const s = `${v.status} results ${v.results.length}`;
  if (s !== last) { log(s); last = s; for (const [k, r] of v.results.entries()) log('  round', k + 1, r.scores.map((x: any) => `${Object.entries(P).find(([, p]) => p.address === x.wallet)?.[0]} ${x.out ? 'OUT ' + (x.why ?? '') : 'in'} ${x.pick?.result ?? ''}`).join(' | ')); }
  if (v.status === 'settled') { log('winners', v.winners.map((w: string) => Object.entries(P).find(([, p]) => p.address === w)?.[0]), v.amounts); break; }
  if (Date.now() - t0 > 40 * 60_000) { log('timeout'); break; }
}
console.log(room);

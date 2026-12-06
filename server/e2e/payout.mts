// devnet e2e: three players, a 50/30/20 table, one full round, every claim
import { generateKeyPairSigner, getTransactionDecoder, getBase64Encoder, getBase64EncodedWireTransaction, partiallySignTransaction } from '@solana/kit';
const B = 'http://localhost:8790/api/arena';
const post = async (p: string, b: any) => { const r = await fetch(B + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }); const j = await r.json(); if (!r.ok) throw new Error(p + ': ' + j.error); return j; };
const sign = async (tx: string, s: any) => getBase64EncodedWireTransaction(await partiallySignTransaction([s.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(tx)) as any));
const run = async (p: string, b: any, s: any) => { const { tx, room } = await post(p, b); const r = await post('/send', { tx: await sign(tx, s), room: room ?? b.room }); return { sig: r.signature, room }; };
const bal = async (w: string) => (await (await fetch(`${B}/balance/${w}`)).json()).usd;
const wait = (ms: number) => new Promise((s) => setTimeout(s, ms));
const P = [await generateKeyPairSigner(), await generateKeyPairSigner(), await generateKeyPairSigner()];
for (const p of P) { await wait(61_000); await post('/faucet', { wallet: p.address }); }
const { room } = await run('/create', { wallet: P[0].address, title: 'payout e2e', mode: 'trading', entry: 10, maxPlayers: 8, roundMins: 15, rounds: 1, startInMins: 2, payout: 'top3' }, P[0]);
for (const p of P) await run('/join', { wallet: p.address, room }, p);
console.log('room', room, 'joined', await Promise.all(P.map((p) => bal(p.address))));
for (let i = 0; i < 40; i++) {
  await wait(60_000);
  const v = await (await fetch(`${B}/rooms/${room}`)).json();
  console.log(new Date().toISOString().slice(11, 19), v.status, 'payout', JSON.stringify(v.payout), 'amounts', JSON.stringify(v.amounts));
  if (v.status === 'settled') {
    for (const w of v.winners) await run('/claim', { wallet: w, room }, P.find((p) => p.address === w));
    console.log('winners in order', v.winners.map((w: string) => w.slice(0, 4)), 'balances', await Promise.all(P.map(async (p) => [p.address.slice(0, 4), await bal(p.address)])));
    break;
  }
}

// devnet demo rooms with real entries, so the lobby has something in it
import { generateKeyPairSigner, getTransactionDecoder, getBase64Encoder, getBase64EncodedWireTransaction, partiallySignTransaction } from '@solana/kit';
const B = process.env.ARENA_URL ?? 'http://localhost:8790/api/arena';
const post = async (p: string, b: any) => { const r = await fetch(B + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) }); const j = await r.json(); if (!r.ok) throw new Error(p + ': ' + j.error); return j; };
const sign = async (tx: string, s: any) => getBase64EncodedWireTransaction(await partiallySignTransaction([s.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(tx)) as any));
const run = async (p: string, b: any, s: any) => { const { tx, room } = await post(p, b); await post('/send', { tx: await sign(tx, s), room: room ?? b.room }); return room; };
const wait = (ms: number) => new Promise((s) => setTimeout(s, ms));
const W = await Promise.all(Array.from({ length: 5 }, () => generateKeyPairSigner()));
for (const w of W) { await post('/faucet', { wallet: w.address }); console.log('funded', w.address.slice(0, 4)); await wait(61_000); }
const rooms = [
  { title: 'Sunday perps knockout', mode: 'trading', entry: 10, maxPlayers: 32, roundMins: 60, rounds: 4, startInMins: 90, payout: 'top3', seats: 5 },
  { title: 'Turbo 15', mode: 'trading', entry: 5, maxPlayers: 9, roundMins: 15, rounds: 3, startInMins: 25, payout: 'winner', seats: 4 },
  { title: 'NBA night picks', mode: 'picks', entry: 20, maxPlayers: 16, roundMins: 240, rounds: 2, startInMins: 45, payout: 'top3', seats: 3 },
  { title: 'Desk friends', mode: 'trading', entry: 25, maxPlayers: 6, roundMins: 30, rounds: 2, startInMins: 3, payout: 'even', seats: 3, password: 'desk' },
  { title: 'High roller deep stack', mode: 'trading', entry: 30, maxPlayers: 64, roundMins: 1440, rounds: 5, startInMins: 600, payout: 'top5', seats: 1 },
];
for (const r of rooms) {
  const room = await run('/create', { ...r, wallet: W[0].address }, W[0]);
  for (const w of W.slice(0, r.seats)) await run('/join', { wallet: w.address, room, password: r.password ?? '' }, w);
  console.log('room', r.title, room);
}

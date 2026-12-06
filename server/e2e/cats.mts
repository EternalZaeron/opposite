import { generateKeyPairSigner, getTransactionDecoder, getBase64Encoder, getBase64EncodedWireTransaction, partiallySignTransaction } from '@solana/kit';
const B = 'https://opposite.pro/api/arena';
const raw = async (p: string, b?: any) => { const r = await fetch(B + p, b ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) } : {}); return { ok: r.ok, j: await r.json() }; };
const req = async (p: string, b?: any) => { const { ok, j } = await raw(p, b); if (!ok) throw new Error(p + ': ' + j.error); return j; };
const sign = async (tx: string, s: any) => getBase64EncodedWireTransaction(await partiallySignTransaction([s.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(tx)) as any));
const run = async (p: string, b: any, s: any) => { const { tx, room } = await req(p, b); await req('/send', { tx: await sign(tx, s), room: room ?? b.room }); return room; };
const A = await generateKeyPairSigner();
await req('/faucet', { wallet: A.address });
const rooms: Record<string, string> = {};
for (const [cat, mins] of [['crypto', 1440], ['sports', 1440], ['live', 180]] as const) {
  const room = await run('/create', { title: `cat ${cat}`, mode: 'picks', category: cat, entry: 5, maxPlayers: 6, roundMins: mins, rounds: 2, startInMins: 20, payout: 'top3', unlisted: true, wallet: A.address }, A);
  await run('/join', { wallet: A.address, room }, A);
  rooms[cat] = room;
  const mk = await req(`/markets/${room}`);
  const v = await req(`/rooms/${room}`);
  console.log(`${cat}: room category=${v.category}, ${mk.markets.length} markets:`, mk.markets.slice(0, 5).map((m: any) => `${m.event.slice(0, 40)} | ${m.title.slice(0, 30)}`));
}
// a sports market in the crypto room is refused
const sm = (await req(`/markets/${rooms.sports}`)).markets[0];
if (sm) console.log('sports market in crypto room:', (await raw('/pick/build', { room: rooms.crypto, wallet: A.address, market: sm.marketId, isYes: true, usd: 10 })).j.error);

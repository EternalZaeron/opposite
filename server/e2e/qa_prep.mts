import { generateKeyPairSigner, getTransactionDecoder, getBase64Encoder, getBase64EncodedWireTransaction, partiallySignTransaction } from '@solana/kit';
const B = 'https://opposite.pro/api/arena';
const req = async (p: string, b?: any) => { const r = await fetch(B + p, b ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) } : {}); const j = await r.json(); if (!r.ok) throw new Error(p + ': ' + j.error); return j; };
const sign = async (tx: string, s: any) => getBase64EncodedWireTransaction(await partiallySignTransaction([s.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(tx)) as any));
const run = async (p: string, b: any, s: any) => { const { tx, room } = await req(p, b); await req('/send', { tx: await sign(tx, s), room: room ?? b.room }); return room; };
const key = async () => { const k = await generateKeyPairSigner(); await req('/faucet', { wallet: k.address }); return k; };
const trade = async (room: string, A: any, q: any) => { const b = await req('/paper/build', { room, wallet: A.address, ...q }); return (await req('/paper/order', { room, wallet: A.address, nonce: b.nonce, tx: await sign(b.tx, A) })).message; };
const out: any = {};
// 1) finishes in 15 min: one round, A trades, a bot doesn't
{ const A = await key();
  const room = await run('/create', { title: 'QA finish', mode: 'trading', paper: true, entry: 5, maxPlayers: 6, roundMins: 15, rounds: 1, startInMins: 0, payout: 'top3', unlisted: true, wallet: A.address }, A);
  await run('/join', { wallet: A.address, room }, A); await req('/bot', { room, wallet: A.address });
  await run('/start', { wallet: A.address, room }, A);
  console.log(await trade(room, A, { act: 'market', symbol: 'ETH', side: 'buy', usd: 2000, leverage: 3 }));
  out.finish = { room, A: A.address }; }
// 2) elimination: A never trades, B trades; 2 rounds
{ const A = await key(); const Bk = await key();
  const room = await run('/create', { title: 'QA knockout with a rather long room name to test wrapping', mode: 'trading', paper: true, entry: 25, maxPlayers: 8, roundMins: 15, rounds: 2, startInMins: 0, payout: 'top3', unlisted: true, wallet: A.address }, A);
  await run('/join', { wallet: A.address, room }, A); await run('/join', { wallet: Bk.address, room }, Bk);
  await run('/start', { wallet: A.address, room }, A);
  console.log(await trade(room, Bk, { act: 'market', symbol: 'SOL', side: 'sell', usd: 9000, leverage: 20 }));
  out.elim = { room, A: A.address, B: Bk.address }; }
// 3) registering, not started
{ const A = await key();
  const room = await run('/create', { title: 'QA later', mode: 'trading', paper: true, entry: 10, maxPlayers: 9, roundMins: 30, rounds: 3, startInMins: 60, payout: 'top3', unlisted: true, wallet: A.address }, A);
  await run('/join', { wallet: A.address, room }, A);
  out.open = { room, A: A.address }; }
// 4) picks with a bet
{ const A = await key();
  const room = await run('/create', { title: 'QA picks', mode: 'picks', entry: 5, maxPlayers: 6, roundMins: 60, rounds: 2, startInMins: 30, payout: 'top3', unlisted: true, wallet: A.address }, A);
  await run('/join', { wallet: A.address, room }, A);
  const mk = await req(`/markets/${room}`);
  console.log('markets', mk.markets.length);
  const m = mk.markets.find((x: any) => x.yesPrice > 0.1 && x.yesPrice < 0.9) ?? mk.markets[0];
  if (m) { const b = await req('/pick/build', { room, wallet: A.address, market: m.marketId, isYes: true, usd: 25 }); console.log((await req('/pick/order', { room, wallet: A.address, nonce: b.nonce, tx: await sign(b.tx, A) })).message); }
  out.picks = { room, A: A.address }; }
console.log(JSON.stringify(out));

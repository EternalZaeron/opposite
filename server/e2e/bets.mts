// real-bet picks room, no money: markets come from Jupiter, order builds unsigned, guards hold
import { generateKeyPairSigner, getTransactionDecoder, getBase64Encoder, getBase64EncodedWireTransaction, partiallySignTransaction } from '@solana/kit';
const B = process.env.ARENA_URL ?? 'http://localhost:8790/api/arena';
const req = async (p: string, b?: any) => { const r = await fetch(B + p, b ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) } : {}); const t = await r.text(); let j; try { j = JSON.parse(t); } catch { throw new Error(p + ': HTTP ' + r.status); } if (!r.ok) throw new Error(p + ': ' + j.error); return j; };
const sign = async (tx: string, s: any) => getBase64EncodedWireTransaction(await partiallySignTransaction([s.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(tx)) as any));
const run = async (p: string, b: any, s: any) => { const { tx, room } = await req(p, b); await req('/send', { tx: await sign(tx, s), room: room ?? b.room }); return room; };
const A = await generateKeyPairSigner();
await req('/faucet', { wallet: A.address });
const room = await run('/create', { title: 'Real bets check', mode: 'picks', paper: false, entry: 5, maxPlayers: 4, roundMins: 60, rounds: 1, startInMins: 15, payout: 'winner', wallet: A.address }, A);
await run('/join', { wallet: A.address, room }, A);
const v = await req('/rooms/' + room); console.log('realBets', v.realBets);
const mk = await req('/markets/' + room); console.log('markets', mk.markets.length, 'real', mk.real, mk.markets[0]?.marketId, (mk.markets[0]?.title ?? '').slice(0, 50));
await req('/pick', { room, wallet: A.address, market: mk.markets[0]?.marketId, isYes: true, signature: 'x' }).then(() => console.log('BAD free pick'), (e) => console.log('free pick ->', e.message));
const m = mk.markets[0];
if (m) await req('/bet/order', { room, wallet: A.address, market: m.marketId, isYes: true, usd: 5 }).then((o) => console.log('order built', !!o.transaction, 'price', o.price, o.title.slice(0, 60)), (e) => console.log('order build ->', e.message));
await req('/bet/send', { room, wallet: A.address, order: 'nope', tx: 'AA' }).then(() => console.log('BAD'), (e) => console.log('stale send ->', e.message));
console.log('room', room);

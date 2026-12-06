// paper trading on devnet: build → player signs → lands → fills; limits, TP/SL, cancel, close
import { generateKeyPairSigner, getTransactionDecoder, getBase64Encoder, getBase64EncodedWireTransaction, partiallySignTransaction } from '@solana/kit';
const B = process.env.ARENA_URL ?? 'http://localhost:8790/api/arena';
const req = async (p: string, b?: any) => { const r = await fetch(B + p, b ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) } : {}); const j = await r.json(); if (!r.ok) throw new Error(p + ': ' + j.error); return j; };
const sign = async (tx: string, s: any) => getBase64EncodedWireTransaction(await partiallySignTransaction([s.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(tx)) as any));
const run = async (p: string, b: any, s: any) => { const { tx, room } = await req(p, b); await req('/send', { tx: await sign(tx, s), room: room ?? b.room }); return room; };
const A = await generateKeyPairSigner();
await req('/faucet', { wallet: A.address });
const room = await run('/create', { title: 'Devnet desk', mode: 'trading', paper: true, entry: 1, maxPlayers: 4, roundMins: 15, rounds: 2, startInMins: 0, payout: 'winner', wallet: A.address }, A);
await run('/join', { wallet: A.address, room }, A);
await req('/bot', { room, wallet: A.address });
await run('/start', { wallet: A.address, room }, A);
const trade = async (q: any, s = A) => { const b = await req('/paper/build', { room, wallet: s.address, ...q }); const r = await req('/paper/order', { room, wallet: s.address, nonce: b.nonce, tx: await sign(b.tx, s) }); return `${r.message} sig ${r.signature.slice(0, 8)}`; };
const mark = (await req(`/paper/${room}?wallet=${A.address}`)).markets.find((m: any) => m.symbol === 'SOL').mark;
console.log('market long SOL + TP/SL:', await trade({ act: 'market', symbol: 'SOL', side: 'buy', usd: 2000, leverage: 10, tp: +(mark * 1.1).toFixed(2), sl: +(mark * 0.95).toFixed(2) }));
await trade({ act: 'market', symbol: 'SOL', side: 'buy', usd: 2000, leverage: 10, tp: mark * 0.5 }).then(() => console.log('BAD tp'), (e) => console.log('bad TP ->', e.message));
console.log('limit buy BTC:', await trade({ act: 'limit', symbol: 'BTC', side: 'buy', usd: 1000, leverage: 5, price: 30000 }));
let bk = await req(`/paper/${room}?wallet=${A.address}`);
console.log('orders', bk.orders.length, 'pos', bk.pos.map((p: any) => `${p.symbol} liq ${p.liq.toFixed(2)} tp ${p.tp} sl ${p.sl}`).join(' '));
console.log('cancel:', await trade({ act: 'cancel', symbol: 'BTC', id: bk.orders[0].id }));
console.log('edit TP/SL:', await trade({ act: 'tpsl', symbol: 'SOL', tp: +(mark * 1.2).toFixed(2), sl: null }));
// forged: someone else signs A's order
const fb = await req('/paper/build', { room, wallet: A.address, act: 'market', symbol: 'SOL', side: 'sell', usd: 100, leverage: 2 });
await req('/paper/order', { room, wallet: A.address, nonce: fb.nonce, tx: fb.tx }).then(() => console.log('BAD forged'), (e) => console.log('forged ->', e.message.slice(0, 90)));
console.log('close:', await trade({ act: 'close', symbol: 'SOL' }));
bk = await req(`/paper/${room}?wallet=${A.address}`);
console.log('fills', bk.fills.map((f: any) => `${f.kind}:${f.symbol}:${f.sig ? 'signed' : 'none'}`).join(' '), 'equity', bk.equity.toFixed(2));
const v = await req('/rooms/' + room); console.log('standings', v.live?.map?.((x: any) => x.trades) ?? JSON.stringify(v.results).slice(0, 80));
console.log('room', room, 'wallet', A.address);

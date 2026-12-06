// real-money room, without spending anything: account view, register build, send guards
import { generateKeyPairSigner, signBytes, getTransactionDecoder, getBase64Encoder, getBase64EncodedWireTransaction, partiallySignTransaction } from '@solana/kit';
const B = process.env.ARENA_URL ?? 'http://localhost:8790/api/arena';
const req = async (p: string, b?: any) => { const r = await fetch(B + p, b ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) } : {}); const j = await r.json(); if (!r.ok) throw new Error(p + ': ' + j.error); return j; };
const sign = async (tx: string, s: any) => getBase64EncodedWireTransaction(await partiallySignTransaction([s.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(tx)) as any));
const run = async (p: string, b: any, s: any) => { const { tx, room } = await req(p, b); await req('/send', { tx: await sign(tx, s), room: room ?? b.room }); return room; };
const wait = (ms: number) => new Promise((s) => setTimeout(s, ms));
const [A, Bw] = await Promise.all([generateKeyPairSigner(), generateKeyPairSigner()]);
await req('/faucet', { wallet: A.address }); await wait(61_000); await req('/faucet', { wallet: Bw.address });
const room = await run('/create', { title: 'Real desk check', mode: 'trading', paper: false, entry: 5, maxPlayers: 4, roundMins: 15, rounds: 1, startInMins: 0, payout: 'winner', wallet: A.address }, A);
await run('/join', { wallet: A.address, room }, A);
await run('/join', { wallet: Bw.address, room }, Bw);
const v0 = await req('/rooms/' + room); console.log('paper flag', v0.paper);
const acct = await req(`/real/${room}?wallet=${A.address}`); console.log('account', acct.registered, acct.crossCollateral, 'markets', acct.markets.length);
await req('/real/order', { room, wallet: A.address, symbol: 'SOL', side: 'buy', usd: 50, leverage: 5 }).then(() => console.log('BAD: order before start'), (e) => console.log('before start ->', e.message));
await run('/start', { wallet: A.address, room }, A);
await wait(3000);
const reg = await req('/real/register', { wallet: A.address }); console.log('register build: ixs', reg.instructions?.length, 'blockhash', !!reg.blockhash);
await req('/real/order', { room, wallet: A.address, symbol: 'SOL', side: 'buy', usd: 50, leverage: 5 }).then((r) => console.log('order build ixs', r.instructions?.length), (e) => console.log('order on unregistered ->', e.message));
// a transaction paid by someone else must be refused
const fake = Buffer.alloc(200); fake[0] = 1; fake[65] = 0x80; Buffer.from(Bw.address).copy(fake, 70);
await req('/real/send', { room, wallet: A.address, tx: fake.toString('base64') }).then(() => console.log('BAD: foreign tx accepted'), (e) => console.log('foreign tx ->', e.message));
await req('/real/order', { room, wallet: (await generateKeyPairSigner()).address, symbol: 'SOL', side: 'buy', usd: 50, leverage: 5 }).then(() => console.log('BAD: stranger'), (e) => console.log('stranger ->', e.message));
console.log('room', room);

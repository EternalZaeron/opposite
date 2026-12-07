/** One visitor plays both house rooms alone: a test opponent is seated before the start; trade / pick each round; collect. */
import { generateKeyPairSigner, getTransactionDecoder, getBase64Encoder, getBase64EncodedWireTransaction, partiallySignTransaction } from '@solana/kit';
const B = 'https://opposite.pro/api/arena', t0 = Date.now();
const log = (...a: unknown[]) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s]`, ...a);
const raw = async (p: string, b?: any) => { const r = await fetch(B + p, b ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) } : {}); return { ok: r.ok, j: await r.json() }; };
const req = async (p: string, b?: any) => { const { ok, j } = await raw(p, b); if (!ok) throw new Error(p + ': ' + j.error); return j; };
const sign = async (tx: string, s: any) => getBase64EncodedWireTransaction(await partiallySignTransaction([s.keyPair], getTransactionDecoder().decode(getBase64Encoder().encode(tx)) as any));
const run = async (p: string, b: any, s: any) => { const { tx } = await req(p, b); return (await req('/send', { tx: await sign(tx, s), room: b.room })).signature; };
const sleep = (ms: number) => new Promise((f) => setTimeout(f, ms));
const me = await generateKeyPairSigner();
await req('/faucet', { wallet: me.address });
const lobby = (await req('/rooms')).rooms.filter((r: any) => r.status === 'open' && /3 × 5 min/.test(r.title));
const perps = lobby.find((r: any) => r.mode === 'trading'), picks = lobby.find((r: any) => r.mode === 'picks');
log('perps', perps?.address ?? perps?.pda ?? JSON.stringify(Object.keys(perps)), 'picks', picks?.address ?? picks?.pda);
const P = perps.address ?? perps.pda, K = picks.address ?? picks.pda;
await run('/join', { wallet: me.address, room: P }, me); await run('/join', { wallet: me.address, room: K }, me);
log('joined both; starts', new Date(perps.startTs * 1000).toISOString().slice(11, 16));
const trade = async (q: any) => { const b = await req('/paper/build', { room: P, wallet: me.address, ...q }); return (await req('/paper/order', { room: P, wallet: me.address, nonce: b.nonce, tx: await sign(b.tx, me) })).message; };
const pick = async () => {
  const mk = await req(`/markets/${K}`);
  const m = mk.markets.find((x: any) => /Bitcoin/.test(x.title)) ?? mk.markets[0];
  if (!m) return `round ${mk.round + 1}: no market listed`;
  const b = await req('/pick/build', { room: K, wallet: me.address, market: m.marketId, isYes: true, usd: 25 });
  return `round ${mk.round + 1}: ${m.title.replace(/ - December.*?,/, '')} → ` + (await req('/pick/order', { room: K, wallet: me.address, nonce: b.nonce, tx: await sign(b.tx, me) })).message;
};
log('pick', await pick());
let tradedRound = -1, pickedRound = 0;
for (;;) {
  const [vp, vk] = [await req(`/rooms/${P}`), await req(`/rooms/${K}`)];
  if (vp.status === 'live' && vp.round !== tradedRound && vp.players.find((x: any) => x.wallet === me.address)?.alive) { tradedRound = vp.round; log('perps round', vp.round + 1, 'players', vp.players.map((x: any) => (x.bot ? 'bot' : 'me') + (x.alive ? '' : '(out)')).join(','), '→', await trade({ act: 'market', symbol: 'SOL', side: vp.round % 2 ? 'sell' : 'buy', usd: 2000, leverage: 5 }).catch((e) => e.message)); }
  const mk = await req(`/markets/${K}`);
  if (mk.round > pickedRound && mk.round < vk.rounds && vk.players.find((x: any) => x.wallet === me.address)?.alive) { pickedRound = mk.round; log('pick', await pick().catch((e) => e.message)); }
  if (vp.status === 'settled' && ['settled', 'void', 'cancelled'].includes(vk.status)) {
    for (const [n, v, room] of [['perps', vp, P], ['picks', vk, K]] as const) {
      log(n, 'results', v.results.map((r: any, i: number) => `r${i + 1}: ` + r.scores.map((s: any) => `${s.wallet === me.address ? 'me' : 'bot'} ${s.out ? 'OUT ' + (s.why ?? '') : 'in'}${s.pick ? ' ' + s.pick.result : ''}`).join(' / ')).join(' | '));
      const i = v.winners.indexOf(me.address);
      if (i >= 0) { const before = (await req(`/balance/${me.address}`)).usd; await run('/claim', { wallet: me.address, room }, me); await sleep(3000); log(n, `place ${i + 1}: collected ${(await req(`/balance/${me.address}`)).usd - before} of ${v.amounts[i]}`); }
      else log(n, 'no prize, status', v.status);
    }
    break;
  }
  if (Date.now() - t0 > 45 * 60_000) { log('timeout', vp.status, vk.status); break; }
  await sleep(15_000);
}

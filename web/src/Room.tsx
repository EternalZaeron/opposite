import { useEffect, useMemo, useState } from 'react';
import { VersionedTransaction } from '@solana/web3.js';
import type { WalletState } from './wallet';
import { clock, explorer, len, money, payoutShares, place, post, short, signAndSend, startLabel, toB64, usePoll, useNow, type Room, type Score } from './lib';
import { Lock, STATE } from './Lobby';
import { Chat } from './Chat';
import { Desk } from './Desk';
import { PredDesk } from './PredDesk';

type Tab = 'standings' | 'payouts' | 'structure' | 'chat';

export function RoomPage({ wallet, pda }: { wallet: WalletState; pda: string }) {
  const [pickTick, setPickTick] = useState(0);
  useEffect(() => { const f = () => setPickTick((x) => x + 1); addEventListener('opp-pick', f); return () => removeEventListener('opp-pick', f); }, []);
  const pickKey = useMemo(() => (wallet.pubkey ? readPickKey(pda, wallet.pubkey) : null), [pda, wallet.pubkey, pickTick]); // eslint-disable-line
  const [r, reload, err] = usePoll<Room>(`/api/arena/rooms/${pda}${wallet.pubkey ? `?wallet=${wallet.pubkey}${pickKey ? `&key=${pickKey}` : ''}` : ''}`, 10_000);
  const [tab, setTab] = useState<Tab>('standings');
  const now = useNow();
  if (!r) return <main className="room"><div className="center-msg">{err ?? 'Loading the room…'}</div></main>;
  const alive = r.players.filter((p) => p.alive).length;
  const clockFor = r.status === 'open' && !r.hostStart ? r.startTs : r.status === 'live' ? r.roundEnd : null;

  return (
    <main className="room">
      <section className="room-main">
        <div className="room-top">
        <a href="#/" className="back">Lobby</a>
        <div className="room-h">
          <div>
            <div className="peek-game">{r.mode === 'trading' ? `${r.paper ? 'Demo perps · devnet' : 'Real perps · mainnet'} · ${!r.markets ? 'any Phoenix market' : r.markets.length === 1 ? `${r.markets[0]} only` : r.markets.join(', ')}` : r.realBets ? 'Prediction picks · real bets via Jupiter' : `${r.paper ? 'Prediction markets' : 'Prediction picks'} · ${r.category === 'live' ? 'live sports only' : r.category ? `${r.category} only` : 'any market'}`}{r.format === 'points' ? ' · points' : ''}{r.paper && r.bankroll ? ` · ${money(r.bankroll)} virtual balance` : ''}{r.private && <> · <Lock /> password</>}</div>
            <h1>{r.title}</h1>
          </div>
          {clockFor ? (
            <div className="tclock" aria-live="off">
              <div className="tclock-k">{r.status === 'open' ? 'Starts in' : clockFor - now <= 0 ? `Round ${r.round + 1} of ${r.rounds} is over` : `Round ${r.round + 1} of ${r.rounds} ends in`}</div>
              <div className="tclock-v num">{clockFor - now <= 0 ? 'Scoring…' : clock(clockFor - now)}</div>
            </div>
          ) : <div className="tstate">{r.status === 'open' ? 'Waiting for the host to start' : STATE[r.status]}</div>}
        </div>
        </div>

        <dl className="facts wide">
          <div><dt>Prize pool</dt><dd className="num prize">{money(r.pot)}</dd></div>
          <div><dt>Buy-in</dt><dd className="num">{money(r.entry)}</dd></div>
          <div><dt>{r.status === 'open' ? 'Registered' : 'Standing'}</dt><dd className="num">{r.status === 'open' ? `${r.players.length} / ${r.maxPlayers}` : `${alive} / ${r.players.length}`}</dd></div>
          <div><dt>Rounds</dt><dd className="num">{r.rounds} × {len(r.roundSecs)}</dd></div>
        </dl>

        <Actions r={r} wallet={wallet} now={now} reload={reload} />
        {r.mode === 'trading' && wallet.pubkey && r.players.some((p) => p.wallet === wallet.pubkey && p.alive) && (r.status === 'open' || r.status === 'live') && <Desk room={r} wallet={wallet} />}
        {r.mode === 'picks' && r.paper && wallet.pubkey && r.players.some((p) => p.wallet === wallet.pubkey && p.alive) && (r.status === 'open' || r.status === 'live') && <PredDesk wallet={wallet} room={r} />}
        {r.mode === 'picks' && !r.paper && wallet.pubkey && r.players.some((p) => p.wallet === wallet.pubkey && p.alive) && (r.status === 'open' || r.status === 'live') && <Picker wallet={wallet} room={r} onPicked={reload} now={now} />}

        <div className="tabs">
          {(['standings', 'payouts', 'structure'] as Tab[]).map((t) => <button key={t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>{t[0].toUpperCase() + t.slice(1)}</button>)}
          <button className={`only-narrow${tab === 'chat' ? ' on' : ''}`} onClick={() => setTab('chat')}>Chat</button>
        </div>
        {tab === 'standings' && <Standings r={r} me={wallet.pubkey} />}
        {tab === 'payouts' && <Payouts r={r} />}
        {tab === 'structure' && <Structure r={r} now={now} />}
        {tab === 'chat' && <div className="only-narrow"><Chat room={r} wallet={wallet} /></div>}

        {r.status === 'settled' && (
          <p className="proof">
            Winners were written to Solana{r.settleSig && <> in <a href={explorer(r.settleSig)} target="_blank" rel="noreferrer">this transaction</a></>}, together with a hash of every round’s scores
            {r.resultsHash && <> (<a href={`/api/arena/results/${r.pda}`} target="_blank" rel="noreferrer">the scores</a>, sha256 <span className="num">{r.resultsHash.slice(0, 12)}…</span>)</>}. {r.mode === 'trading' ? (r.paper ? ' Every demo order is a devnet transaction the player signed, listed in the room with its link.' : ' Trading scores can be recomputed from each wallet’s public Phoenix fills.') : r.paper ? ' Every demo order is a devnet transaction the player signed, listed in the room with its link.' : ' Every bet is a devnet transaction the player signed; its commitment opens to the pick shown here.'}
          </p>
        )}
      </section>
      <aside className="room-chat"><Chat room={r} wallet={wallet} /></aside>
    </main>
  );
}

function Actions({ r, wallet, now, reload }: { r: Room; wallet: WalletState; now: number; reload: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ t: string; sig?: string; bad?: boolean } | null>(null);
  const [pass, setPass] = useState('');
  const isHost = !!wallet.pubkey && wallet.pubkey === r.creator;
  const me = wallet.pubkey ? r.players.find((p) => p.wallet === wallet.pubkey) : undefined;
  const myPlace = wallet.pubkey ? r.winners.indexOf(wallet.pubkey) : -1;
  const pastDeadline = r.settleDeadline != null && now >= r.settleDeadline && r.status !== 'settled';
  const canRefund = !!me && !me.claimed && (r.status === 'cancelled' || r.status === 'void' || pastDeadline);
  const act = async (name: string, path: string, body: Record<string, unknown> = {}) => {
    setBusy(name); setMsg(null);
    try { const s = await signAndSend(wallet, path, { room: r.pda, ...body }); setMsg({ t: name === 'join' ? 'You have a seat.' : name === 'start' ? 'Started: round 1 is on.' : 'Done.', sig: s.signature }); reload(); } catch (e) { setMsg({ t: (e as Error).message, bad: true }); }
    setBusy(null);
  };
  const addBot = async () => {
    setBusy('bot'); setMsg(null);
    try { await post('/api/arena/bot', { room: r.pda, wallet: wallet.pubkey }); setMsg({ t: 'A test player took a seat. It trades at random every minute or so, so you have someone to beat.' }); reload(); } catch (e) { setMsg({ t: (e as Error).message, bad: true }); }
    setBusy(null);
  };
  return (
    <div className="acts">
      {r.demo && <span className="demo-note"><b>Demo game.</b> Four test players trade at random at live Phoenix prices; nobody else can join. Watch the rounds, the cut and the payout, then join a real room from the <a href="#/">lobby</a>.</span>}
      {!r.demo && !wallet.pubkey && <button className="btn gold" onClick={() => wallet.connect()}>Connect a wallet to play</button>}
      {!r.demo && wallet.pubkey && !me && r.status === 'open' && (r.players.length < r.maxPlayers ? (
        <>
          {r.private && <input type="password" placeholder="Room password" value={pass} onChange={(e) => setPass(e.target.value)} />}
          <button className="btn gold" disabled={!!busy || (r.private && !pass)} onClick={() => act('join', '/api/arena/join', { password: pass })}>{busy === 'join' ? 'Confirm in your wallet…' : `Register · ${money(r.entry)}`}</button>
        </>
      ) : <span className="muted">Every seat is taken.</span>)}
      {isHost && r.status === 'open' && r.players.length < r.maxPlayers && <button className="btn ghost" disabled={!!busy} title="Devnet demo: fills a seat with a test player paid in test dollars. It trades at random." onClick={addBot}>{busy === 'bot' ? 'Adding…' : 'Add a test player'}</button>}
      {isHost && r.status === 'open' && <button className="btn gold" disabled={!!busy || r.players.length < 2} title={r.players.length < 2 ? 'Needs at least two players' : 'Start the first round now'} onClick={() => act('start', '/api/arena/start')}>{busy === 'start' ? 'Confirm in your wallet…' : r.players.length < 2 ? 'Start now · needs 2 players' : `Start now · ${r.players.length} players`}</button>}
      {me && r.status === 'open' && <><span className="acts-note">{r.hostStart ? (isHost ? 'You’re registered. Start it when everyone is in.' : 'You’re registered. It starts when the host starts it.') : `You’re registered. It starts at ${startLabel(r.startTs)}.`}</span><button className="btn ghost" disabled={!!busy} onClick={() => act('leave', '/api/arena/leave')}>{busy === 'leave' ? 'Confirm…' : 'Unregister'}</button></>}
      {me && !me.alive && (r.status === 'ending' || r.status === 'settled') && myPlace < 0 && <span className="acts-note">You’re out of this room. The standings below show the round and why.</span>}
      {r.status === 'ending' && (Date.now() / 1000 < r.endTs
        ? <span className="acts-note">Only one player is left, so the room is decided early. The Solana program pays out when the room’s time is up at {new Date(r.endTs * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}; Collect appears then.</span>
        : <span className="acts-note">The last round is done. Opposite is writing the winners to Solana; prizes can be collected once that lands.</span>)}
      {me && r.status === 'live' && <span className="acts-note">{me.alive ? (r.mode === 'trading' ? (r.paper ? 'You’re in. Trade below before the round ends: no trade means out.' : 'You’re in. Trade on the Phoenix desk below before the round ends: only orders placed here count, and no trade means out.') : r.paper ? 'You’re in. Trade below before the round ends: no trade means out.' : 'You’re in. Pick before the next round starts.') : 'You’re out of this room.'}</span>}
      {myPlace >= 0 && r.status === 'settled' && !me?.claimed && <button className="btn gold" disabled={!!busy} onClick={() => act('claim', '/api/arena/claim')}>{busy === 'claim' ? 'Confirm…' : `Collect ${money(r.amounts[myPlace] ?? 0)} · ${place(myPlace)} place`}</button>}
      {myPlace >= 0 && me?.claimed && <span className="acts-note">You finished {place(myPlace)} and collected {money(r.amounts[myPlace] ?? 0)}.</span>}
      {canRefund && <button className="btn gold" disabled={!!busy} onClick={() => act('refund', '/api/arena/refund')}>{busy === 'refund' ? 'Confirm…' : `Take back your ${money(r.entry)}`}</button>}
      
      <span className="grow" />
      <button className="btn ghost" onClick={() => { navigator.clipboard?.writeText(location.href); setMsg({ t: 'Invite link copied.' }); }}>Copy invite link</button>
      {msg && <div className={`acts-msg${msg.bad ? ' bad' : ''}`}>{msg.t} {msg.sig && <a href={explorer(msg.sig)} target="_blank" rel="noreferrer">View transaction</a>}</div>}
    </div>
  );
}

/** everyone against every round: who made it through which, and by how much */
function Standings({ r, me }: { r: Room; me: string | null }) {
  const cols = useMemo(() => {
    const c = r.results.map((x) => ({ round: x.round, scores: new Map(x.scores.map((s) => [s.wallet, s])), live: false }));
    if (r.live) c.push({ round: r.results.length, scores: new Map(r.live.map((s) => [s.wallet, s])), live: true });
    return c;
  }, [r]);
  if (!r.players.length) return <div className="empty">No one has registered yet. Send the invite link.</div>;
  const outAt = (w: string) => { const i = cols.findIndex((c) => !c.live && c.scores.get(w)?.out); return i < 0 ? Infinity : i; };
  const pts = r.format === 'points';
  // points so far, the live round included as it stands
  const ptsOf = (w: string) => cols.reduce((t, c) => t + (c.scores.get(w)?.points ?? 0), 0);
  const pnlOf = (w: string) => cols.reduce((t, c) => t + (c.scores.get(w)?.pct ?? 0), 0);
  const last = (w: string) => cols[cols.length - 1]?.scores.get(w);
  const rows = r.status === 'settled' && r.winners.length
    ? [...r.players].sort((a, b) => { const ia = r.winners.indexOf(a.wallet), ib = r.winners.indexOf(b.wallet); return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || outAt(b.wallet) - outAt(a.wallet); })
    : pts ? [...r.players].sort((a, b) => ptsOf(b.wallet) - ptsOf(a.wallet) || pnlOf(b.wallet) - pnlOf(a.wallet))
    : [...r.players].sort((a, b) => outAt(b.wallet) - outAt(a.wallet) || (last(b.wallet)?.out ? 0 : 1) - (last(a.wallet)?.out ? 0 : 1) || (r.mode === 'trading' || r.paper ? (last(b.wallet)?.trades ? 1 : 0) - (last(a.wallet)?.trades ? 1 : 0) : 0) || (last(b.wallet)?.pct ?? 0) - (last(a.wallet)?.pct ?? 0));
  return (
    <div className="stand" style={{ ['--cols' as string]: Math.max(1, cols.length) + (pts ? 1 : 0) }}>
      <div className="stand-r stand-h"><span>#</span><span>Player</span>{cols.length ? cols.map((c) => <span key={c.round}>Round {c.round + 1}{c.live && <span className="live">live</span>}</span>) : <span>Round 1</span>}{pts && <span>Points</span>}</div>
      {rows.map((p, i) => {
        const o = outAt(p.wallet);
        const won = r.winners.indexOf(p.wallet);
        return (
          <div key={p.wallet} className={`stand-r${o !== Infinity ? ' out' : ''}${p.wallet === me ? ' me' : ''}`}>
            <span className="num muted">{i + 1}</span>
            <span className="num who"><span className="addr">{short(p.wallet)}</span>{p.wallet === me && <span className="you">you</span>}{p.bot && <span className="you">test</span>}{won >= 0 && <span className="medal">{place(won)} · {money(r.amounts[won] ?? 0)}</span>}</span>
            {cols.length ? cols.map((c, ci) => {
              const s = c.scores.get(p.wallet);
              if (!s || ci > o) return <span key={c.round} className="faint">–</span>;
              return <span key={c.round} className={`cell${s.out ? ' cut' : ''}`}><Cell s={s} pnl={r.mode === 'trading' || r.paper} /></span>;
            }) : <span className="faint">{r.status === 'void' || r.status === 'cancelled' ? 'Did not start: everyone can take their buy-in back' : 'Waiting for the start'}</span>}
            {pts && cols.length > 0 && <span className="cell"><b className="num">{ptsOf(p.wallet)}</b><small className="muted"> pts</small></span>}
          </div>
        );
      })}
    </div>
  );
}

function Cell({ s, pnl }: { s: Score; pnl: boolean }) {
  if (pnl) {
    if (!s.trades) return <span className="muted">{s.why ?? 'No trade'}</span>;
    const pct = Math.abs(s.pct ?? 0) < 0.005 ? 0 : s.pct ?? 0;
    return <><b className={`num ${pct > 0 ? 'up' : pct < 0 ? 'down' : ''}`}>{pct > 0 ? '+' : ''}{pct.toFixed(2)}%</b><small className="num"> {s.points != null ? `${s.points} pts · ` : ''}{s.trades} {s.trades === 1 ? 'trade' : 'trades'}{s.out ? ' · out' : ''}</small></>;
  }
  if (!s.pick) return <span className="muted">{s.why ?? 'No pick'}</span>;
  const res = s.pick.result === 'won' ? 'right' : s.pick.result === 'lost' ? 'wrong' : s.pick.result === 'void' ? 'void' : 'waiting';
  const pk = s.pick;
  return <><span className="pickt" title={pk.title ?? ''}>{pk.title ?? pk.market}</span><small className={res === 'right' ? 'up' : res === 'wrong' ? 'down' : ''}> {res}</small>{pk.usd && pk.price ? <small className="muted num"> · ${pk.usd} at {Math.round(pk.price * 100)}¢{pk.payout != null ? ` → $${pk.payout.toFixed(2)}` : ''}</small> : null}{pk.sig && <small> · <a href={explorer(pk.sig)} target="_blank" rel="noreferrer">tx</a></small>}</>;
}

function Payouts({ r }: { r: Room }) {
  const alive = r.players.filter((p) => p.alive).length;
  const shares = payoutShares(r, alive);
  return (
    <div className="panel">
      <table className="pay big">
        <thead><tr><th>Place</th><th className="r">Share</th><th className="r">Prize</th>{r.status === 'settled' && <th>Player</th>}</tr></thead>
        <tbody>
          {r.payout.length ? shares.map((s, i) => (
            <tr key={i}><td>{place(i)}</td><td className="r num muted">{(s * 100).toFixed(s * 100 % 1 ? 1 : 0)}%</td><td className="r num prize">{money(r.status === 'settled' ? r.amounts[i] ?? 0 : r.pot * s)}</td>{r.status === 'settled' && <td className="num">{r.winners[i] ? short(r.winners[i]) : '–'}</td>}</tr>
          )) : <tr><td>Everyone left</td><td className="r muted">even split</td><td className="r num prize">{money(r.pot / Math.max(1, alive))} each</td>{r.status === 'settled' && <td />}</tr>}
        </tbody>
      </table>
      <p className="pnote">{r.format === 'points' ? 'Places go by points: every round, a point for each player beaten on P&L; a tie goes to the better P&L over the whole game.' : r.payout.length ? 'Places go to whoever lasted longest; between players who went out in the same round, the better score that round ranks higher. With fewer players than paid places, the table is cut and scaled back to 100%.' : 'The pot is split evenly between everyone still standing at the end.'} The table is fixed on-chain when the room is created.</p>
    </div>
  );
}

/** the round schedule, like a blind structure */
function Structure({ r, now }: { r: Room; now: number }) {
  const waiting = r.status === 'open' && r.hostStart;
  return (
    <div className="panel">
      <table className="pay big">
        <thead><tr><th>Round</th><th>Starts</th><th>Ends</th><th>Who goes out</th></tr></thead>
        <tbody>
          {Array.from({ length: r.rounds }, (_, i) => {
            const a = r.startTs + i * r.roundSecs, b = a + r.roundSecs;
            const cur = now >= a && now < b && r.status === 'live';
            return (
              <tr key={i} className={cur ? 'cur' : now >= b ? 'done' : ''}>
                <td className="num">{i + 1}{cur && <span className="live">now</span>}</td>{waiting ? <><td className="muted">{i === 0 ? 'At the start' : `+${len(i * r.roundSecs)}`}</td><td className="muted">+{len((i + 1) * r.roundSecs)}</td></> : <><td className="num">{startLabel(a)}</td><td className="num">{startLabel(b)}</td></>}
                <td className="muted">{r.format === 'points' ? 'Nobody: points by place' : r.mode === 'trading' || r.paper ? 'No trade, then the bottom half by return' : 'Wrong pick or no pick'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="pnote">{r.mode === 'trading'
        ? r.paper ? `Return = change in equity over the round (virtual ${money(r.bankroll)} each, open positions at Phoenix mark prices, less fees) ${r.format === 'points' ? 'Each trader gets a point for every player they beat on return; no trade, no points. Most points at the end wins, a tie goes to the better return over the whole game.' : 'No trade in the round means out, then the bottom half by return.'}` : 'Return = change in the wallet’s Phoenix PnL over the round (closed and open, less fees and funding), divided by the most the account held during the round, so money added mid-round can’t inflate it. If nobody traded, everyone stays.'
        : r.paper ? `Return = change in equity over the round (virtual ${money(r.bankroll)} each, open shares at the order book’s mid price; a closed market pays $1 a share to the winning side) ${r.format === 'points' ? 'Each trader gets a point for every player they beat on return; no trade, no points. Most points at the end wins, a tie goes to the better return over the whole game.' : 'No trade in the round means out, then the bottom half by return.'}`
        : 'Picks lock when the round starts and stay hidden until then. A market resolved 50-50 counts as void: the pick stays. If everyone misses, everyone stays.'}</p>
    </div>
  );
}

/** the key that lets this browser see its own pick before the round starts (nobody else can) */
const readPickKey = (room: string, w: string) => { try { return localStorage.getItem(`opp.pick.${room}.${w}`); } catch { return null; } };
const savePickKey = (room: string, w: string, k: string) => { try { localStorage.setItem(`opp.pick.${room}.${w}`, k); } catch { /* private window */ } dispatchEvent(new Event('opp-pick')); };
interface PickMarket { marketId: string; event: string; title: string; yes: string; no: string; closeTime: number; icon?: string; category: string; yesPrice?: number | null }
function Picker({ wallet, room, onPicked, now }: { wallet: WalletState; room: Room; onPicked: () => void; now: number }) {
  const [d] = usePoll<{ round: number; roundStart: number; markets: PickMarket[] }>(`/api/arena/markets/${room.pda}`, 20_000);
  const [q, setQ] = useState('');
  const [busy, setBusy] = useState(false);
  const [stake, setStake] = useState(room.realBets ? 5 : 25);
  const [note, setNote] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  if (!d || d.roundStart - now <= 0 || d.round >= room.rounds) return null;
  const list = d.markets.filter((m) => !q || `${m.event} ${m.title}`.toLowerCase().includes(q.toLowerCase())).slice(0, 40);
  const pick = async (m: PickMarket, isYes: boolean) => {
    setBusy(true); setErr(null); setNote(null);
    try {
      const p = wallet.provider() as any;
      if (!p?.signTransaction) throw new Error('This wallet cannot sign transactions. Use Phantom, Solflare or Backpack.');
      if (room.realBets) {
        const o = await post<{ transaction: string; order: string; price: number | null }>('/api/arena/bet/order', { room: room.pda, wallet: wallet.pubkey, market: m.marketId, isYes, usd: stake });
        const signed = (await p.signTransaction(VersionedTransaction.deserialize(Uint8Array.from(atob(o.transaction), (c) => c.charCodeAt(0))))) as VersionedTransaction;
        await post('/api/arena/bet/send', { room: room.pda, wallet: wallet.pubkey, order: o.order, tx: toB64(signed.serialize()) });
      } else {
        // demo: a devnet transaction the player signs; Opposite pays the fee, the stake is virtual
        const o = await post<{ tx: string; nonce: string }>('/api/arena/pick/build', { room: room.pda, wallet: wallet.pubkey, market: m.marketId, isYes, usd: stake });
        const signed = (await p.signTransaction(VersionedTransaction.deserialize(Uint8Array.from(atob(o.tx), (c) => c.charCodeAt(0))))) as VersionedTransaction;
        const r = await post<{ message: string; signature: string; key: string }>('/api/arena/pick/order', { room: room.pda, wallet: wallet.pubkey, nonce: o.nonce, tx: toB64(signed.serialize()) });
        savePickKey(room.pda, wallet.pubkey!, r.key);
        setNote(r.message);
      }
      onPicked();
    } catch (e) { const msg = (e as Error).message; setErr(/reject|cancel|denied/i.test(msg) ? 'You cancelled it in your wallet.' : msg); }
    setBusy(false);
  };
  const cents = (x: number) => `${Math.round(x * 100)}¢`;
  return (
    <div className="panel picker">
      <div className="panel-h"><b>Your pick for round {d.round + 1}</b><span className="muted">locks in <span className="num">{clock(d.roundStart - now)}</span></span><span className="grow" /><input placeholder="Search markets" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      {<div className="paper-sizes bet-stake"><span className="muted">{room.realBets ? 'Stake, USDC via Jupiter' : 'Demo stake, virtual dollars on devnet'}</span>{(room.realBets ? [5, 10, 25, 50] : [10, 25, 50, 100]).map((v) => <button key={v} className={`chip${stake === v ? ' on' : ''}`} onClick={() => setStake(v)}>${v}</button>)}</div>}
      {room.myPick && <p className="pnote">Your bet: <b>{room.myPick.title}</b>{room.myPick.usd && room.myPick.price ? <> · <span className="num">${room.myPick.usd} at {cents(room.myPick.price)}, pays ${(room.myPick.usd / room.myPick.price).toFixed(2)} if right</span></> : null}{room.myPick.sig && <> · <a href={explorer(room.myPick.sig)} target="_blank" rel="noreferrer">devnet transaction</a></>}. {room.realBets ? 'A new bet before the round starts replaces it as your pick; the old one stays yours on Jupiter.' : 'A new bet before the round starts replaces it.'}</p>}
      {note && !err && <p className="pnote">{note}</p>}
      {err && <p className="ferr">{err}</p>}
      {d.markets.length === 0 ? <p className="pnote">{room.realBets ? 'No market on Jupiter ends inside this round.' : room.category ? `No ${room.category === 'live' ? 'live sports game' : `${room.category} market`} ends inside this round right now. ${room.category === 'live' ? 'Live games show up here once they kick off.' : 'The list refreshes every few minutes.'}` : 'No prediction market ends inside this round.'}</p> : (
        <div className="mkts">
          {list.map((m) => (
            <div key={m.marketId} className="mkt">
              <div className="mkt-t"><b>{m.title && m.title !== m.event ? m.title : m.event}</b><span className="muted">{m.title && m.title !== m.event ? `${m.event} · ` : ''}ends in {clock(m.closeTime / 1000 - now)}</span></div>
              <button className={`btn sm ${room.myPick?.market === m.marketId && room.myPick.isYes ? 'gold' : 'ghost'}`} disabled={busy} onClick={() => pick(m, true)}>{m.yes}{m.yesPrice != null && <span className="num faint"> {cents(m.yesPrice)}</span>}</button>
              <button className={`btn sm ${room.myPick?.market === m.marketId && !room.myPick.isYes ? 'gold' : 'ghost'}`} disabled={busy} onClick={() => pick(m, false)}>{m.no}{m.yesPrice != null && <span className="num faint"> {100 - Math.round(m.yesPrice * 100)}¢</span>}</button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

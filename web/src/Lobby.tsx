import { useEffect, useMemo, useState } from 'react';
import type { WalletState } from './wallet';
import type { DeskMarket } from './Desk';
import { clock, len, money, REAL_MODE, PAYOUTS, payoutShares, place, short, signAndSend, startLabel, usePoll, useNow, type Room } from './lib';

type Filter = 'all' | 'trading' | 'picks';
type Show = 'upcoming' | 'running' | 'finished';

export const STATE: Record<Room['status'], string> = {
  open: 'Registering', live: 'Running', ending: 'Paying out', settled: 'Finished', cancelled: 'Cancelled', void: 'Did not start', pending: 'Starting',
};
export const gameName = (m: Room['mode'], paper = false, realBets = false) => (m === 'trading' ? (paper ? 'Demo perps' : 'Real perps') : realBets ? 'Real picks' : paper ? 'Predictions' : 'Picks');

export function Lobby({ wallet }: { wallet: WalletState }) {
  const [data, reload] = usePoll<{ rooms: Room[] }>('/api/arena/rooms', 15_000);
  const [game, setGame] = useState<Filter>('all');
  const [show, setShow] = useState<Show>('upcoming');
  const [mine, setMine] = useState(false);
  const [sel, setSel] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const now = useNow();

  const rooms = data?.rooms ?? [];
  const list = useMemo(() => rooms
    .filter((r) => game === 'all' || r.mode === game)
    .filter((r) => (show === 'upcoming' ? r.status === 'open' : show === 'running' ? r.status === 'live' || r.status === 'ending' : ['settled', 'cancelled', 'void'].includes(r.status)))
    .filter((r) => !mine || (wallet.pubkey && r.players.some((p) => p.wallet === wallet.pubkey)))
    .sort((a, b) => (show === 'finished' ? b.endTs - a.endTs : a.startTs - b.startTs)), [rooms, game, show, mine, wallet.pubkey]);
  const counts = { upcoming: rooms.filter((r) => r.status === 'open').length, running: rooms.filter((r) => r.status === 'live' || r.status === 'ending').length };
  // open on a tab that has rooms in it
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    if (touched || !data) return;
    if (!counts.upcoming && counts.running) setShow('running');
  }, [data]); // eslint-disable-line
  const picked = list.find((r) => r.pda === sel) ?? list[0] ?? null;
  useEffect(() => { if (picked && picked.pda !== sel) setSel(picked.pda); }, [picked?.pda]); // eslint-disable-line

  // jump to the soonest room that still has a free seat and isn't yours yet
  const [demoBusy, setDemoBusy] = useState(false);
  const [demoMsg, setDemoMsg] = useState<string | null>(null);
  const watchDemo = async () => {
    setDemoBusy(true); setDemoMsg(null);
    try {
      const r = await fetch('/api/arena/demo'); const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? 'The demo game is not available right now.');
      location.hash = `#/room/${j.room}`;
    } catch (e) { setDemoMsg((e as Error).message); }
    setDemoBusy(false);
  };
  const findSeat = () => {
    const free = rooms.filter((r) => r.status === 'open' && r.players.length < r.maxPlayers && !(wallet.pubkey && r.players.some((p) => p.wallet === wallet.pubkey)))
      .sort((a, b) => Number(a.hostStart) - Number(b.hostStart) || a.startTs - b.startTs)[0];
    if (free) { location.hash = `#/room/${free.pda}`; return; }
    setGame('all'); setMine(false); setShow('upcoming'); setTouched(true);
    document.getElementById('rooms')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  return (
    <div className="lobby-wrap">
    <section className="hero">
      <div className="hero-in">
        <h1>Last one standing<br />takes the pot.</h1>
        <p>Everyone pays the same buy-in. Each round the weaker half is out: ranked by return on demo perps at Phoenix prices or on live prediction markets. Whoever is left is paid by place.</p>
        <div className="hero-act">
          <button className="btn gold" onClick={() => setCreating(true)}>Create a room</button>
          {counts.upcoming > 0 && <button className="btn ghost" onClick={findSeat} title="Opens the soonest room with a free seat">Find a seat</button>}
          <button className="btn ghost" onClick={watchDemo} disabled={demoBusy} title="A room played by test players only, to see a whole game without joining">{demoBusy ? 'Opening…' : 'Watch a demo game'}</button>
        </div>
        {demoMsg && <p className="hero-note">{demoMsg}</p>}
        <div className="hero-stats">
          <div><span>Registering</span><b>{counts.upcoming}</b></div>
          <div><span>Running</span><b>{counts.running}</b></div>
          <div><span>In prize pools</span><b>{money(rooms.filter((r) => r.status === 'open' || r.status === 'live').reduce((t, r) => t + r.pot, 0))}</b></div>
        </div>
      </div>
    </section>
    <main className="lobby">
      <aside className="filters">
        <div className="fgroup">
          <div className="fgroup-t">Game</div>
          {(['all', 'trading', 'picks'] as Filter[]).map((g) => (
            <button key={g} className={`fopt${game === g ? ' on' : ''}`} onClick={() => setGame(g)}>{g === 'all' ? 'All games' : g === 'trading' ? 'Perps trading' : 'Prediction markets'}</button>
          ))}
        </div>
        {wallet.pubkey && (
          <div className="fgroup">
            <div className="fgroup-t">Show</div>
            <button className={`fopt${mine ? ' on' : ''}`} onClick={() => setMine((x) => !x)}>Only rooms I'm in</button>
          </div>
        )}
      </aside>

      <section className="board">
        <div className="tabs">
          {(['upcoming', 'running', 'finished'] as Show[]).map((s) => (
            <button key={s} className={show === s ? 'on' : ''} onClick={() => { setShow(s); setTouched(true); }}>
              {s === 'upcoming' ? 'Registering' : s === 'running' ? 'Running' : 'Finished'}
              {s !== 'finished' && counts[s] > 0 && <span className="tab-n num">{counts[s]}</span>}
            </button>
          ))}
        </div>
        <div className="grid" id="rooms">
          <div className="grow-h">
            <span>Start</span><span>Name</span><span>Game</span><span className="r">Buy-in</span><span className="r">Prize pool</span><span className="r">Players</span><span>State</span>
          </div>
          {list.length === 0 && (
            <div className="grid-empty">
              {!data ? 'Loading rooms…' : show === 'upcoming' ? <>No rooms are registering. <button className="link" onClick={() => setCreating(true)}>Create one</button> and send the link to friends.</> : show === 'running' ? 'Nothing is running right now.' : 'No finished rooms yet.'}
            </div>
          )}
          {list.map((r) => {
            const alive = r.players.filter((p) => p.alive).length;
            const me = wallet.pubkey && r.players.some((p) => p.wallet === wallet.pubkey);
            return (
              <button key={r.pda} id={`row-${r.pda}`} className={`grow-r${picked?.pda === r.pda ? ' sel' : ''}`} onClick={() => (matchMedia('(max-width: 1180px)').matches ? (location.hash = `#/room/${r.pda}`) : setSel(r.pda))} onDoubleClick={() => (location.hash = `#/room/${r.pda}`)}>
                <span className="num">{r.status === 'open' && r.hostStart ? <span className="muted">Host starts</span> : r.status === 'open' ? startLabel(r.startTs) : r.status === 'live' ? <span className="live">Live</span> : startLabel(r.startTs)}</span>
                <span className="g-name">{r.private && <Lock />}{r.title}{me && <span className="you">in</span>}</span>
                <span className="muted">{gameName(r.mode, r.paper, r.realBets)}{r.category ? ` · ${r.category === 'live' ? 'live sports' : r.category}` : ''}{r.format === 'points' ? ' · points' : ''} · {r.rounds}×{len(r.roundSecs)}</span>
                <span className="r num">{money(r.entry)}</span>
                <span className="r num prize">{money(r.pot)}</span>
                <span className="r num">{r.status === 'open' ? `${r.players.length}/${r.maxPlayers}` : `${alive}/${r.players.length}`}</span>
                <span className={`st st-${r.status}`}>{r.status === 'open' && r.hostStart ? 'Waiting' : r.status === 'open' ? `in ${clock(r.startTs - now)}` : r.status === 'live' ? `Round ${r.round + 1}/${r.rounds}` : STATE[r.status]}</span>
              </button>
            );
          })}
        </div>
      </section>

      <aside className="peek">{picked ? <Peek r={picked} wallet={wallet} now={now} /> : <div className="peek-empty">Pick a room to see its payouts and players.</div>}</aside>

      {creating && <CreateRoom wallet={wallet} onClose={() => setCreating(false)} onDone={(pda) => { setCreating(false); reload(); location.hash = `#/room/${pda}`; }} />}
    </main>
    </div>
  );
}

export const Lock = () => <svg className="lock" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" aria-label="password"><rect x="5" y="11" width="14" height="10" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></svg>;

/** the preview a poker lobby shows next to the list: what it pays, who is in, and the button */
function Peek({ r, wallet, now }: { r: Room; wallet: WalletState; now: number }) {
  const alive = r.players.filter((p) => p.alive).length;
  const shares = payoutShares(r, alive);
  return (
    <div className="peek-in">
      <div className="peek-h">
        <div className="peek-game">{r.mode === 'trading' ? 'Perps trading · Phoenix' : r.paper ? 'Prediction markets' : 'Prediction picks'}{r.private && <> · <Lock /> password</>}</div>
        <h2>{r.title}</h2>
        <div className="peek-when">{r.status === 'open' && r.hostStart ? 'Starts when the host starts it' : r.status === 'open' ? <>Starts {startLabel(r.startTs)} · in <b className="num">{clock(r.startTs - now)}</b></> : STATE[r.status]}</div>
      </div>
      <dl className="facts">
        <div><dt>Buy-in</dt><dd className="num">{money(r.entry)}</dd></div>
        <div><dt>Prize pool</dt><dd className="num prize">{money(r.pot)}</dd></div>
        <div><dt>Rounds</dt><dd className="num">{r.rounds} × {len(r.roundSecs)}</dd></div>
        <div><dt>Players</dt><dd className="num">{r.players.length} / {r.maxPlayers}</dd></div>
      </dl>
      <div className="peek-sec">
        <div className="peek-t">Payouts</div>
        <table className="pay">
          <tbody>
            {r.payout.length ? shares.map((s, i) => <tr key={i}><td>{place(i)}</td><td className="r num muted">{(s * 100).toFixed(s * 100 % 1 ? 1 : 0)}%</td><td className="r num prize">{money(r.pot * s)}</td></tr>)
              : <tr><td>Everyone left</td><td className="r muted">even split</td><td className="r num prize">{money(r.pot / Math.max(1, alive))} each</td></tr>}
          </tbody>
        </table>
      </div>
      <div className="peek-sec">
        <div className="peek-t">Players <span className="faint num">{r.players.length}</span></div>
        <div className="peek-players">
          {r.players.length === 0 ? <span className="muted">No one yet.</span> : r.players.map((p) => <span key={p.wallet} className={`chipw num${p.alive ? '' : ' out'}${p.wallet === wallet.pubkey ? ' me' : ''}`}>{short(p.wallet)}</span>)}
        </div>
      </div>
      <div className="peek-act">
        <a className="btn gold wide" href={`#/room/${r.pda}`}>{r.status === 'open' && !r.players.some((p) => p.wallet === wallet.pubkey) ? `Register · ${money(r.entry)}` : 'Open the room'}</a>
      </div>
    </div>
  );
}

function CreateRoom({ wallet, onClose, onDone }: { wallet: WalletState; onClose: () => void; onDone: (pda: string) => void }) {
  const [made, setMade] = useState<string | null>(null);
  const [f, setF] = useState({ title: '', mode: 'trading' as 'trading' | 'picks', entry: 10, maxPlayers: 9, roundMins: 30, rounds: 3, startInMins: 15, password: '', payout: 'top3', paper: true, anyMarket: true, markets: [] as string[], category: '' as '' | 'crypto' | 'sports' | 'live', bankroll: 10000, format: 'knockout' as 'knockout' | 'points' });
  const [mq, setMq] = useState('');
  const [dm] = usePoll<{ markets: DeskMarket[] }>(f.mode === 'trading' ? '/api/arena/desk/markets' : null, 60_000);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const lengths = f.mode === 'trading' ? [15, 30, 60, 240, 1440] : [15, 30, 60, 240, 720, 1440, 4320];
  useEffect(() => { if (!lengths.includes(f.roundMins)) setF((x) => ({ ...x, roundMins: lengths[0] })); }, [f.mode, f.category]); // eslint-disable-line
  const num = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => setF({ ...f, [k]: Number(e.target.value) });
  const pool = f.entry * f.maxPlayers;
  const STARTS = [[0, 'When I press Start'], [5, 'In 5 minutes'], [15, 'In 15 minutes'], [30, 'In 30 minutes'], [60, 'In 1 hour'], [180, 'In 3 hours'], [720, 'In 12 hours'], [1440, 'Tomorrow, same time']] as const;
  // checked here first, so the button only sends what the server will accept
  const problem = !(f.entry >= 1 && f.entry <= 1000) ? 'Buy-in is $1 to $1,000.'
    : !(f.maxPlayers >= 2 && f.maxPlayers <= 64) ? 'A room has 2 to 64 seats.'
    : !(f.rounds >= 1 && f.rounds <= 10) ? 'A room has 1 to 10 rounds.'
    : !(f.bankroll >= 5 && f.bankroll <= 1_000_000) ? 'The starting balance is $5 to $1,000,000.'
    : f.password && f.password.length < 4 ? 'A password needs at least 4 characters.'
    : f.format === 'points' && f.payout === 'even' ? 'With points everyone plays to the end: pick a payout table.'
    : f.payout === 'even' && f.maxPlayers > 14 ? 'An even split pays at most 14 players: pick a payout table for bigger rooms.'
    : f.mode === 'trading' && !f.anyMarket && !f.markets.length ? 'Pick at least one market, or allow any.'
    : null;
  const rule = f.format === 'points'
    ? `Nobody is knocked out: each round, a trader gets a point for every player they beat on P&L that round, and no trade means no points. The most points at the end wins; a tie goes to the better P&L over the whole game.${f.rounds === 1 ? ' With one round, that is simply the best P&L.' : ''}`
    : 'Each round, players are ranked by P&L over that round: the bottom half is out, and so is anyone who didn’t trade.';
  const toggle = (s: string) => setF({ ...f, markets: f.markets.includes(s) ? f.markets.filter((x) => x !== s) : f.markets.length >= 30 ? f.markets : [...f.markets, s] });
  const mlist = (dm?.markets ?? []).filter((m) => !mq || `${m.symbol} ${m.name}`.toLowerCase().includes(mq.toLowerCase()));
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-label="Create a room">
        <div className="modal-h"><h2>Create a room</h2><button className="x" onClick={onClose} aria-label="Close">×</button></div>
        <div className="form">
          <label className="fl span2"><span>Name</span><input value={f.title} maxLength={60} placeholder="Friday night desk" onChange={(e) => setF({ ...f, title: e.target.value })} /></label>
          <div className="fl span2"><span>Game</span>
            <div className="seg">
              <button className={f.mode === 'trading' ? 'on' : ''} onClick={() => setF({ ...f, mode: 'trading' })}>Perps trading</button>
              <button className={f.mode === 'picks' ? 'on' : ''} onClick={() => setF({ ...f, mode: 'picks', startInMins: f.startInMins })}>Prediction markets</button>
            </div>
          </div>
          {REAL_MODE && (
            <div className="fl span2"><span>Money</span>
              <div className="seg">
                <button className={f.paper ? 'on' : ''} onClick={() => setF({ ...f, paper: true })}>{f.mode === 'trading' ? 'Demo: devnet, virtual $10,000' : 'Demo bets: devnet, virtual stakes'}</button>
                <button className={!f.paper ? 'on' : ''} onClick={() => setF({ ...f, paper: false })}>{f.mode === 'trading' ? 'Real: Phoenix perps, your own USDC' : 'Real bets: USDC via Jupiter'}</button>
              </div>
            </div>
          )}
          {f.mode === 'picks' && (
            <div className="fl span2"><span>Markets</span>
              <div className="seg">
                {([['', 'Any'], ['crypto', 'Crypto'], ['sports', 'Sports'], ['live', 'Live sports']] as const).map(([v, t]) => <button key={v} className={f.category === v ? 'on' : ''} onClick={() => setF({ ...f, category: v })}>{t}</button>)}
              </div>
              {f.category === 'live' && <span className="faint">Games being played right now: trade the score as it changes.</span>}
              {f.category === 'crypto' && <span className="faint">BTC, ETH, SOL and XRP up or down over 5-minute, 15-minute, hourly and 4-hour windows, plus price-level markets.</span>}
            </div>
          )}
          {f.mode === 'trading' && (
            <div className="fl span2"><span>Markets</span>
              <div className="seg">
                <button className={f.anyMarket ? 'on' : ''} onClick={() => setF({ ...f, anyMarket: true })}>Any Phoenix market</button>
                <button className={!f.anyMarket ? 'on' : ''} onClick={() => setF({ ...f, anyMarket: false, markets: f.markets.length ? f.markets : ['SOL'] })}>Only the ones I pick</button>
              </div>
              {!f.anyMarket && (
                <div className="mpick">
                  <div className="mpick-h">
                    <input placeholder="Search: SOL, BTC, gold, Tesla…" value={mq} onChange={(e) => setMq(e.target.value)} />
                    <span className="faint">{f.markets.length === 1 ? `${f.markets[0]} only` : `${f.markets.length} markets`}</span>
                  </div>
                  <div className="mpick-l">
                    {mlist.slice(0, 48).map((m) => <button key={m.symbol} className={`chip${f.markets.includes(m.symbol) ? ' on' : ''}`} title={m.name} onClick={() => toggle(m.symbol)}>{m.symbol}</button>)}
                  </div>
                </div>
              )}
            </div>
          )}
          <label className="fl"><span>Buy-in, $</span><input className="num" type="number" min={1} max={1000} value={f.entry} onChange={num('entry')} /></label>
          <label className="fl"><span>Seats</span><input className="num" type="number" min={2} max={64} value={f.maxPlayers} onChange={num('maxPlayers')} /></label>
          <label className="fl"><span>Rounds</span><input className="num" type="number" min={1} max={10} value={f.rounds} onChange={num('rounds')} /></label>
          <label className="fl"><span>Round length</span><select value={f.roundMins} onChange={num('roundMins')}>{lengths.map((m) => <option key={m} value={m}>{len(m * 60)}</option>)}</select></label>
          <label className="fl"><span>Starts</span><select value={f.startInMins} onChange={num('startInMins')}>{STARTS.map(([m, t]) => <option key={m} value={m}>{t}</option>)}</select></label>
          <label className="fl"><span>Starting balance, $ (virtual)</span><input className="num" type="number" min={5} max={1000000} step="any" list="bankrolls" value={f.bankroll} onChange={num('bankroll')} /><datalist id="bankrolls">{[5, 100, 1000, 10000, 100000, 1000000].map((v) => <option key={v} value={v} />)}</datalist></label>
          <label className="fl"><span>Password</span><input type="password" autoComplete="new-password" placeholder="none: anyone with the link" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
          {(f.mode === 'trading' || f.paper) && <div className="fl span2"><span>Format</span>
            <div className="seg">
              <button className={f.format === 'knockout' ? 'on' : ''} onClick={() => setF({ ...f, format: 'knockout' })}>Knockout: bottom half out each round</button>
              <button className={f.format === 'points' ? 'on' : ''} onClick={() => setF({ ...f, format: 'points', payout: f.payout === 'even' ? 'top3' : f.payout })}>Points: everyone plays every round</button>
            </div>
          </div>}
          <div className="fl span2"><span>Payouts</span>
            <div className="payopts">
              {PAYOUTS.map((p) => <button key={p.id} className={f.payout === p.id ? 'on' : ''} onClick={() => setF({ ...f, payout: p.id })}><b>{p.name}</b><span className={/\d/.test(p.note) ? 'num' : undefined}>{p.note}</span></button>)}
            </div>
          </div>
        </div>
        <p className="fnote">
          {f.mode === 'trading'
            ? f.paper ? `Paper mode: the pot is real, and everyone gets the same virtual ${money(f.bankroll)} to trade perps here at Phoenix live prices, with market and limit orders, take-profit, stop and leverage up to each market’s max. ${rule}` : 'Real money: players trade Phoenix perps from the room with their own USDC, and only orders placed in the room count. Each round, players are ranked by the result of those orders over exactly that round, closed and open, less fees, against the most their Phoenix account held. No trade in a round means out. The bottom half is out.'
            : f.paper ? `Paper mode: the pot is real, and everyone gets the same virtual ${money(f.bankroll)} to trade prediction markets here at the live order book: buy and sell either side any time, as often as they like. A market that closes pays $1 a share to the winning side. ${rule}` : 'Real bets: before each round, every player buys a side of a prediction market that ends inside it, with their own USDC through Jupiter (from $5). The bet only counts once it has landed on Solana, and you keep what it pays. A wrong pick or no pick means out. If everyone misses, everyone stays.'}
          {' '}With every seat taken the prize pool is <b className="num">{money(pool)}</b>.
        </p>
        {(problem || err) && <p className="ferr">{problem ?? err}</p>}
        <div className="modal-f">
          <button className="btn ghost" onClick={onClose}>Cancel</button>
          {made ? <button className="btn gold" onClick={() => onDone(made)}>Open the room</button> : <button className="btn gold" disabled={busy || !wallet.pubkey || !!problem} onClick={async () => {
            setBusy(true); setErr(null);
            try {
              const r = await signAndSend(wallet, '/api/arena/create', { ...f, markets: f.mode === 'trading' && !f.anyMarket ? f.markets : undefined, category: f.mode === 'picks' && f.category ? f.category : undefined });
              // the creator plays too: a second signature pays their own buy-in
              try { await signAndSend(wallet, '/api/arena/join', { room: r.room, password: f.password }); onDone(r.room!); }
              catch (e) { setMade(r.room!); setErr(`The room is created, but you don’t have a seat yet: ${(e as Error).message} You can join from the room.`); }
            } catch (e) { setErr((e as Error).message); }
            setBusy(false);
          }}>{!wallet.pubkey ? 'Connect a wallet first' : busy ? 'Confirm in your wallet…' : `Create and take a seat · ${money(f.entry)}`}</button>}
        </div>
      </div>
    </div>
  );
}

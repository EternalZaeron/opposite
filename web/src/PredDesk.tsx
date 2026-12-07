import { useEffect, useMemo, useRef, useState } from 'react';
import { Buffer } from 'buffer';
import { createChart, type IChartApi, type ISeriesApi, type UTCTimestamp } from 'lightweight-charts';
import { VersionedTransaction } from '@solana/web3.js';
import type { WalletState } from './wallet';
import { clock, explorer, money, post, toB64, usePoll, useNow, type Room } from './lib';

interface Outcome { label: string; token: string; bid?: number; ask?: number }
interface PMarket { marketId: string; event: string; title: string; icon: string | null; closeTime: number; startTime: number | null; volume: number; outcomes: [Outcome, Outcome] }
interface PPos { symbol: string; market: string; outcome: 0 | 1; event: string; title: string; label: string; closeTime: number; shares: number; avg: number; mark: number; value: number; pnl: number; bid: number | null }
interface PFill { symbol: string; size: number; price: number; at_ms: number; kind: string; sig: string | null; label?: string; title?: string }
interface PBook { markets: PMarket[]; start: number; cash?: number; equity?: number; roundStart?: number | null; pos?: PPos[]; fills?: PFill[] }

const UP = '#2fd38a', DOWN = '#ff5c6c';
const cents = (x?: number | null) => (x == null ? '—' : `${(x * 100).toFixed(x < 0.1 || x > 0.9 ? 1 : 0)}¢`);
const signed = (x: number) => `${x >= 0 ? '+' : '−'}${money(Math.abs(x))}`;
const friendly = (e: unknown) => { const m = (e as Error)?.message || String(e); return /reject|cancel|denied/i.test(m) ? 'You cancelled it in your wallet.' : m; };
/** "Bitcoin Up or Down - December 6, 9:55PM-10:00PM ET" reads better as the event plus its window */
const nameOf = (m: { event: string; title: string }) => (m.title && m.title !== m.event ? `${m.event} · ${m.title}` : m.event);

/** Trading desk for a prediction room: buy and sell outcome shares at the live order book with virtual dollars. */
export function PredDesk({ room, wallet }: { room: Room; wallet: WalletState }) {
  const live = room.status === 'live';
  const [b, reload] = usePoll<PBook>(`/api/arena/pred/${room.pda}${wallet.pubkey ? `?wallet=${wallet.pubkey}` : ''}`, 2000);
  const [sel, setSel] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<0 | 1>(0);
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [usd, setUsd] = useState('100');
  const [frac, setFrac] = useState(1);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ t: string; sig?: string; bad?: boolean } | null>(null);
  const now = useNow();
  const markets = b?.markets ?? [];
  const m = sel ? markets.find((x) => x.marketId === sel) : markets[0];
  const gone = !!sel && !m;
  useEffect(() => { if (!sel && markets[0]) setSel(markets[0].marketId); }, [sel, markets]);
  const held = useMemo(() => b?.pos?.find((p) => p.market === (m?.marketId ?? sel) && p.outcome === outcome), [b, m, sel, outcome]);
  if (!b) return <div className="desk pdesk"><div className="dk-loading faint">Loading markets…</div></div>;

  const o = m?.outcomes[outcome];
  const amount = Number(usd) || 0;
  const cash = b.cash ?? b.start;
  const shares = o?.ask ? amount / o.ask : 0;
  const roundPnl = b.equity != null && b.roundStart != null ? b.equity - b.roundStart : null;
  const send = async (q: Record<string, unknown>) => {
    setBusy(true); setMsg(null);
    try {
      const p = wallet.provider() as any;
      if (!p?.signTransaction || !wallet.pubkey) throw new Error('This wallet cannot sign transactions. Use Phantom, Solflare or Backpack.');
      const { tx, nonce } = await post<{ tx: string; nonce: string }>('/api/arena/pred/build', { room: room.pda, wallet: wallet.pubkey, ...q });
      const s = (await p.signTransaction(VersionedTransaction.deserialize(Buffer.from(tx, 'base64')))) as VersionedTransaction;
      const r = await post<{ message: string; signature: string }>('/api/arena/pred/order', { room: room.pda, wallet: wallet.pubkey, nonce, tx: toB64(s.serialize()) });
      setMsg({ t: r.message, sig: r.signature });
      reload();
    } catch (e) { setMsg({ t: friendly(e), bad: true }); }
    setBusy(false);
  };
  const go = () => m && (side === 'buy' ? send({ act: 'buy', market: m.marketId, outcome, usd: amount }) : send({ act: 'sell', market: m.marketId, outcome, frac }));

  return (
    <div className="desk pdesk">
      <div className="dk-bar">
        <div className="dk-stat big"><span>Equity</span><b className="num">{money(b.equity ?? b.start)}</b></div>
        <div className="dk-stat"><span>Cash</span><b className="num">{money(cash)}</b></div>
        <div className="dk-stat"><span>This round</span><b className={`num ${roundPnl == null ? '' : roundPnl >= 0 ? 'up' : 'down'}`}>{roundPnl == null ? '—' : signed(roundPnl)}</b></div>
        <div className="dk-stat"><span>Open positions</span><b className="num">{b.pos?.length ?? 0}</b></div>
        <span className="grow" />
        <span className="dk-mode">Virtual {money(b.start)} each · live order book prices · highest return stays in</span>
      </div>

      <div className="pd-list">
        {!markets.length && <p className="dk-empty faint">No market is open in this room right now.</p>}
        {markets.map((x) => {
          const ends = Math.round(x.closeTime / 1000) - now;
          const notYet = x.startTime != null && x.startTime > now;
          return (
            <div key={x.marketId} className={`pd-row${m?.marketId === x.marketId ? ' on' : ''}`} onClick={() => setSel(x.marketId)}>
              {x.icon ? <img className="pd-icon" src={x.icon} alt="" width={26} height={26} /> : <span className="pd-icon" />}
              <div className="pd-name"><b>{x.event}</b><span className="faint">{x.title !== x.event ? `${x.title} · ` : ''}{notYet ? `opens in ${clock(x.startTime! - now)}` : `ends in ${clock(Math.max(0, ends))}`}</span></div>
              <div className="pd-quick">
                {x.outcomes.map((oc, i) => <button key={i} className={`pd-q ${i === 0 ? 'yes' : 'no'}`} onClick={(e) => { e.stopPropagation(); setSel(x.marketId); setOutcome(i as 0 | 1); setSide('buy'); }}>{oc.label} <span className="num">{cents(oc.ask)}</span></button>)}
              </div>
            </div>
          );
        })}
      </div>

      {m && <PriceChart market={m} outcome={outcome} />}

      <div className="dk-ticket">
        {gone && <p className="faint pd-note">This market is no longer listed (it is about to close or all but decided). Sell its shares from Positions below; at the close it pays $1 a share to the winning side.</p>}
        {m && <div className="pd-title">{m.icon && <img className="pd-icon" src={m.icon} alt="" width={30} height={30} />}<div><b>{m.event}</b>{m.title !== m.event && <span className="faint">{m.title}</span>}</div></div>}
        <div className="dk-side"><button className={side === 'buy' ? 'on' : ''} onClick={() => setSide('buy')}>Buy</button><button className={side === 'sell' ? 'on' : ''} onClick={() => setSide('sell')}>Sell</button></div>
        {m && (
          <div className="pd-outs">
            {m.outcomes.map((oc, i) => (
              <button key={i} className={`pd-out ${i === 0 ? 'yes' : 'no'}${outcome === i ? ' on' : ''}`} onClick={() => setOutcome(i as 0 | 1)}>
                {oc.label} <span className="num">{cents(side === 'buy' ? oc.ask : oc.bid)}</span>
              </button>
            ))}
          </div>
        )}
        {side === 'buy' ? (
          <>
            <label className="pd-amt"><span>Amount</span><input inputMode="decimal" value={usd} onChange={(e) => setUsd(e.target.value.replace(/[^\d.]/g, ''))} /><em>USD</em></label>
            <div className="pd-chips">{[10, 100, 1000].filter((v) => v <= b.start).map((v) => <button key={v} onClick={() => setUsd(String((Number(usd) || 0) + v))}>+{money(v)}</button>)}<button onClick={() => setUsd(String(Math.floor(cash * 100) / 100))}>Max</button></div>
            <dl className="pd-sum">
              <div><dt>Avg price</dt><dd className="num">{cents(o?.ask)}</dd></div>
              <div><dt>Shares</dt><dd className="num">{shares ? shares.toFixed(2) : '—'}</dd></div>
              <div><dt>Pays if {o?.label ?? 'it'} wins</dt><dd className="num up">{shares ? money(shares) : '—'}</dd></div>
            </dl>
          </>
        ) : (
          <>
            <div className="pd-held">{held ? <>You hold <b className="num">{held.shares.toFixed(2)}</b> {held.label} at <span className="num">{cents(held.avg)}</span></> : <span className="faint">You hold no {o?.label ?? ''} shares here.</span>}</div>
            <div className="pd-chips">{[0.25, 0.5, 1].map((v) => <button key={v} className={frac === v ? 'on' : ''} onClick={() => setFrac(v)}>{v === 1 ? 'All' : `${v * 100}%`}</button>)}</div>
            <dl className="pd-sum">
              <div><dt>Sell price</dt><dd className="num">{cents(o?.bid)}</dd></div>
              <div><dt>You receive</dt><dd className="num">{held && o?.bid ? money(held.shares * frac * o.bid) : '—'}</dd></div>
            </dl>
          </>
        )}
        <button className={`btn solid pd-go ${outcome === 0 ? 'yes' : 'no'}`} disabled={busy || !live || !m || (side === 'buy' ? !(amount >= 1) || amount > cash + 1e-6 : !held)} onClick={go}>
          {busy ? 'Confirm in your wallet…' : !live ? 'Trading opens when the room starts' : `${side === 'buy' ? 'Buy' : 'Sell'} ${o?.label ?? ''}`}
        </button>
        {msg && <div className={`acts-msg${msg.bad ? ' bad' : ''}`}>{msg.t} {msg.sig && <a href={explorer(msg.sig)} target="_blank" rel="noreferrer">devnet transaction</a>}</div>}
        <p className="faint pd-note">Each order is a devnet transaction you sign; Opposite pays the fee. Buys fill at the best ask, sells at the best bid. A market that closes pays $1 a share to the winning side.</p>
      </div>

      <div className="dk-pos">
        <table className="pd-table">
          <thead><tr><th>Market</th><th>Side</th><th className="num">Shares</th><th className="num">Avg</th><th className="num">Now</th><th className="num">Value</th><th className="num">PnL</th><th /></tr></thead>
          <tbody>
            {!b.pos?.length && <tr><td colSpan={8} className="faint">No open positions.</td></tr>}
            {b.pos?.map((p) => (
              <tr key={p.symbol}>
                <td className="pd-mcell" onClick={() => { setSel(p.market); setOutcome(p.outcome); }}>{nameOf(p)}<span className="faint">{p.closeTime > now * 1000 ? ` · ends in ${clock(Math.round(p.closeTime / 1000) - now)}` : ' · waiting for the result'}</span></td>
                <td className={p.outcome === 0 ? 'up' : 'down'}>{p.label}</td>
                <td className="num">{p.shares.toFixed(2)}</td>
                <td className="num">{cents(p.avg)}</td>
                <td className="num">{cents(p.mark)}</td>
                <td className="num">{money(p.value)}</td>
                <td className={`num ${p.pnl >= 0 ? 'up' : 'down'}`}>{signed(p.pnl)}</td>
                <td>{live && p.closeTime > now * 1000 && <button className="btn ghost sm" disabled={busy} onClick={() => send({ act: 'sell', market: p.market, outcome: p.outcome, frac: 1 })}>Sell</button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {!!b.fills?.length && (
          <details className="pd-fills">
            <summary>Your trades ({b.fills.length})</summary>
            <ul>{b.fills.map((f, i) => <li key={i}><span className="num faint">{new Date(f.at_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span> {f.kind === 'resolve' ? 'Paid out' : f.size > 0 ? 'Bought' : 'Sold'} <span className="num">{Math.abs(f.size).toFixed(2)}</span> {f.label} at <span className="num">{cents(f.price)}</span> · {f.title} {f.sig && <a href={explorer(f.sig)} target="_blank" rel="noreferrer">tx</a>}</li>)}</ul>
          </details>
        )}
      </div>
    </div>
  );
}

/** the outcome's price over the last hours (one point a minute), with the live mid added as it moves */
function PriceChart({ market, outcome }: { market: PMarket; outcome: 0 | 1 }) {
  const o = market.outcomes[outcome];
  const [h] = usePoll<{ history: { t: number; p: number }[] }>(`/api/arena/pred/history?token=${o.token}`, 60_000);
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const line = useRef<ISeriesApi<'Area'> | null>(null);
  const last = useRef(0);
  useEffect(() => {
    if (!el.current) return;
    const c = createChart(el.current, {
      layout: { background: { color: 'transparent' }, textColor: '#a3aab2', fontFamily: 'GeistMono, monospace', fontSize: 11 },
      grid: { vertLines: { color: 'rgba(255,255,255,.04)' }, horzLines: { color: 'rgba(255,255,255,.05)' } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.12, bottom: 0.08 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 4 },
      crosshair: { horzLine: { color: '#55555a' }, vertLine: { color: '#55555a' } },
      autoSize: true,
    });
    line.current = c.addAreaSeries({ lineWidth: 2, priceFormat: { type: 'custom', formatter: (x: number) => `${(x * 100).toFixed(1)}¢`, minMove: 0.001 } });
    chart.current = c;
    return () => { c.remove(); chart.current = null; line.current = null; };
  }, []);
  useEffect(() => { line.current?.setData([]); last.current = 0; }, [o.token]);
  useEffect(() => {
    const color = outcome === 0 ? UP : DOWN;
    line.current?.applyOptions({ lineColor: color, topColor: `${color}33`, bottomColor: `${color}00` });
  }, [outcome]);
  useEffect(() => {
    const s = line.current;
    if (!s || !h || (h as any).token !== undefined && (h as any).token !== o.token) return;
    const pts = h.history.filter((x, i, a) => i === 0 || x.t > a[i - 1].t).map((x) => ({ time: x.t as UTCTimestamp, value: x.p }));
    s.setData(pts);
    last.current = pts.length ? pts[pts.length - 1].time : 0;
    chart.current?.timeScale().fitContent();
  }, [h]);
  useEffect(() => {
    const s = line.current;
    if (!s || o.bid == null || o.ask == null || !h) return;
    const t = Math.floor(Date.now() / 1000);
    if (t <= last.current) return;
    try { s.update({ time: t as UTCTimestamp, value: (o.bid + o.ask) / 2 }); last.current = t; } catch { /* older point */ }
  }, [o.bid, o.ask]);
  const mid = o.bid != null && o.ask != null ? (o.bid + o.ask) / 2 : null;
  return (
    <div className="dk-chart pd-chart">
      <div className="pd-head">
        <div className="pd-big num" style={{ color: outcome === 0 ? UP : DOWN }}>{mid != null ? `${(mid * 100).toFixed(1)}%` : '—'}<span className="faint"> {o.label}</span></div>
        <div className="faint">Bid {cents(o.bid)} · Ask {cents(o.ask)}</div>
      </div>
      <div className="dk-canvas" ref={el} />
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { Buffer } from 'buffer';
import { createChart, LineStyle, type IChartApi, type IPriceLine, type ISeriesApi, type UTCTimestamp } from 'lightweight-charts';
import { VersionedTransaction } from '@solana/web3.js';
import type { WalletState } from './wallet';
import { clock, explorer, money, post, toB64, usePoll, useNow, type Room } from './lib';

interface Outcome { label: string; token: string; bid?: number; ask?: number }
interface PMarket {
  marketId: string; event: string; title: string; icon: string | null; closeTime: number; startTime: number | null; volume: number; outcomes: [Outcome, Outcome];
  /** up/down markets: the coin, window length, opening price and the coin's price now */
  coin: string | null; span: string | null; priceToBeat: number | null; spot: number | null;
}
interface PPos { symbol: string; market: string; outcome: 0 | 1; event: string; title: string; label: string; closeTime: number; shares: number; avg: number; mark: number; value: number; pnl: number; bid: number | null }
interface PFill { symbol: string; size: number; price: number; at_ms: number; kind: string; sig: string | null; label?: string; title?: string }
interface PBook { markets: PMarket[]; start: number; cash?: number; equity?: number; roundStart?: number | null; pos?: PPos[]; fills?: PFill[] }

const UP = '#3fc59a', DOWN = '#f0616d';
const COINS = ['BTC', 'ETH', 'SOL', 'XRP'];
const COIN_NAME: Record<string, string> = { BTC: 'Bitcoin', ETH: 'Ethereum', SOL: 'Solana', XRP: 'XRP' };
const SPANS = ['5 min', '15 min', '1 hour', '4 hours'];
const SPAN_SHORT: Record<string, string> = { '5 min': '5m', '15 min': '15m', '1 hour': '1h', '4 hours': '4h' };
const CHARTED = ['BTC', 'ETH', 'SOL'];

const cents = (x?: number | null) => (x == null ? '—' : `${(x * 100).toFixed(x < 0.1 || x > 0.9 ? 1 : 0)}¢`);
const signed = (x: number) => `${x >= 0 ? '+' : '−'}${money(Math.abs(x))}`;
const usd = (x: number, ref = x) => `$${x.toLocaleString('en-US', { minimumFractionDigits: ref >= 1 ? 2 : 4, maximumFractionDigits: ref >= 1 ? 2 : 4 })}`;
const localHm = (t: number) => new Date(t * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const hm = (s: number) => new Date(s * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const friendly = (e: unknown) => { const m = (e as Error)?.message || String(e); return /reject|cancel|denied/i.test(m) ? 'You cancelled it in your wallet.' : m; };
/** what to call a market: "Bitcoin · 15 min, 4:15–4:30 AM" for up/down windows, otherwise the event and its line */
const nameOf = (m: { event: string; title: string }) => (m.title && m.title !== m.event ? `${m.event} · ${m.title}` : m.event);
const shortName = (m: PMarket) => (m.coin && m.span && m.startTime ? `${COIN_NAME[m.coin] ?? m.coin} · ${m.span}, ${hm(m.startTime)}–${hm(m.closeTime / 1000)}` : nameOf(m));

/** Trading desk for a prediction room: buy and sell outcome shares at the live order book with virtual dollars. */
export function PredDesk({ room, wallet }: { room: Room; wallet: WalletState }) {
  const live = room.status === 'live';
  const [b, reload] = usePoll<PBook>(`/api/arena/pred/${room.pda}${wallet.pubkey ? `?wallet=${wallet.pubkey}` : ''}`, 2000);
  const [sel, setSel] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<0 | 1>(0);
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [amt, setAmt] = useState('100');
  const [frac, setFrac] = useState(1);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ t: string; sig?: string; bad?: boolean } | null>(null);
  const [menu, setMenu] = useState(false);
  const [q, setQ] = useState('');
  const now = useNow();
  const markets = b?.markets ?? [];
  // up/down windows: for each coin and length, the window running now (else the next one)
  const windows = useMemo(() => {
    const w = new Map<string, PMarket>();
    for (const m of markets) {
      if (!m.coin || !m.span) continue;
      const k = `${m.coin}|${m.span}`, cur = w.get(k);
      const running = (x: PMarket) => (x.startTime ?? 0) <= now;
      if (!cur || (running(m) && !running(cur)) || (running(m) === running(cur) && m.closeTime < cur.closeTime)) w.set(k, m);
    }
    return w;
  }, [markets, now]);
  const others = markets.filter((m) => !m.coin);
  const first = windows.get('BTC|15 min') ?? windows.get('BTC|5 min') ?? [...windows.values()][0] ?? markets[0];
  const m = sel ? markets.find((x) => x.marketId === sel) : first;
  const gone = !!sel && !m;
  useEffect(() => { if (!sel && first) setSel(first.marketId); }, [sel, first]);
  const held = useMemo(() => b?.pos?.find((p) => p.market === (m?.marketId ?? sel) && p.outcome === outcome), [b, m, sel, outcome]);
  if (!b) return <div className="desk pdesk"><div className="dk-loading faint">Loading markets…</div></div>;

  const o = m?.outcomes[outcome];
  const amount = Number(amt) || 0;
  const cash = b.cash ?? b.start;
  const shares = o?.ask ? amount / o.ask : 0;
  const roundPnl = b.equity != null && b.roundStart != null ? b.equity - b.roundStart : null;
  const pick = (id: string) => { setSel(id); setMenu(false); setMsg(null); };
  const send = async (body: Record<string, unknown>) => {
    setBusy(true); setMsg(null);
    try {
      const p = wallet.provider() as any;
      if (!p?.signTransaction || !wallet.pubkey) throw new Error('This wallet cannot sign transactions. Use Phantom, Solflare or Backpack.');
      const { tx, nonce } = await post<{ tx: string; nonce: string }>('/api/arena/pred/build', { room: room.pda, wallet: wallet.pubkey, ...body });
      const s = (await p.signTransaction(VersionedTransaction.deserialize(Buffer.from(tx, 'base64')))) as VersionedTransaction;
      const r = await post<{ message: string; signature: string }>('/api/arena/pred/order', { room: room.pda, wallet: wallet.pubkey, nonce, tx: toB64(s.serialize()) });
      setMsg({ t: r.message, sig: r.signature });
      reload();
    } catch (e) { setMsg({ t: friendly(e), bad: true }); }
    setBusy(false);
  };
  const go = () => m && (side === 'buy' ? send({ act: 'buy', market: m.marketId, outcome, usd: amount }) : send({ act: 'sell', market: m.marketId, outcome, frac }));
  const coinOf = m?.coin, spanOf = m?.span;
  const hasWindows = windows.size > 0;
  const ends = m ? Math.max(0, Math.round(m.closeTime / 1000) - now) : 0;
  const opens = m?.startTime && m.startTime > now ? m.startTime - now : 0;
  const diff = m?.spot != null && m.priceToBeat != null ? m.spot - m.priceToBeat : null;
  const found = others.filter((x) => !q || nameOf(x).toLowerCase().includes(q.toLowerCase())).slice(0, 80);

  return (
    <div className="desk pdesk">
      <div className="dk-bar">
        <div className="dk-stat big"><span>Equity</span><b className="num">{money(b.equity ?? b.start)}</b></div>
        <div className="dk-stat"><span>Cash</span><b className="num">{money(cash)}</b></div>
        <div className="dk-stat"><span>This round</span><b className={`num ${roundPnl == null ? '' : roundPnl >= 0 ? 'up' : 'down'}`}>{roundPnl == null ? '—' : signed(roundPnl)}</b></div>
        <div className="dk-stat"><span>Open positions</span><b className="num">{b.pos?.length ?? 0}</b></div>
        <span className="grow" />
        <span className="dk-mode">Each player starts with a virtual {money(b.start)}</span>
      </div>

      <div className="pd-nav">
        {hasWindows && (
          <>
            <div className="pd-seg">{COINS.filter((c) => SPANS.some((s) => windows.has(`${c}|${s}`))).map((c) => {
              const to = windows.get(`${c}|${spanOf ?? '15 min'}`) ?? SPANS.map((s) => windows.get(`${c}|${s}`)).find(Boolean)!;
              return <button key={c} className={coinOf === c ? 'on' : ''} onClick={() => pick(to.marketId)}>{c}</button>;
            })}</div>
            <div className="pd-seg">{SPANS.filter((s) => windows.has(`${coinOf ?? 'BTC'}|${s}`)).map((s) => (
              <button key={s} className={spanOf === s ? 'on' : ''} onClick={() => pick(windows.get(`${coinOf ?? 'BTC'}|${s}`)!.marketId)}>{SPAN_SHORT[s]}</button>
            ))}</div>
          </>
        )}
        {!!others.length && (
          <div className="dk-pick-wrap">
            <button className={`pd-more${m && !m.coin ? ' on' : ''}`} onClick={() => setMenu(!menu)}>{hasWindows ? `Other markets (${others.length})` : `All markets (${others.length})`} <span className="dk-caret">▾</span></button>
            {menu && (
              <div className="dk-menu pd-menu">
                <input autoFocus placeholder="Search markets" value={q} onChange={(e) => setQ(e.target.value)} />
                <div className="dk-menu-l">
                  {found.map((x) => (
                    <button key={x.marketId} className={x.marketId === m?.marketId ? 'on' : ''} onClick={() => pick(x.marketId)}>
                      <span className="dk-mname">{nameOf(x)}</span>
                      <span className="num up">{cents(x.outcomes[0].ask)}</span>
                    </button>
                  ))}
                  {!found.length && <p className="dk-empty faint">Nothing matches.</p>}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {m ? (
        <div className="pd-hero">
          {m.icon ? <img className="pd-hicon" src={m.icon} alt="" width={44} height={44} /> : <span className="pd-hicon" />}
          <div className="pd-htitle">
            <b>{m.coin ? `${COIN_NAME[m.coin] ?? m.coin} Up or Down · ${m.span}` : m.event}</b>
            <span className="faint">{m.coin && m.startTime ? `${hm(m.startTime)} – ${hm(m.closeTime / 1000)}` : m.title !== m.event ? m.title : `Ends ${new Date(m.closeTime).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`}</span>
          </div>
          {m.coin && (
            <>
              <div className="pd-hstat"><span>Price to beat</span><b className="num">{m.priceToBeat != null ? usd(m.priceToBeat) : opens ? 'at the open' : '—'}</b></div>
              <div className="pd-hstat"><span>{m.coin} now</span><b className={`num ${diff == null ? '' : diff >= 0 ? 'up' : 'down'}`}>{m.spot != null ? usd(m.spot) : '—'}{diff != null && <small> {diff >= 0 ? '▲' : '▼'} {usd(Math.abs(diff), m.spot ?? 1)}</small>}</b></div>
            </>
          )}
          <div className="pd-clock"><span>{opens ? 'Opens in' : 'Ends in'}</span><b className="num">{clock(opens || ends)}</b></div>
        </div>
      ) : gone ? (
        <div className="pd-hero"><p className="faint">That market has closed or is all but decided. Its shares are in Positions below, and at the close it pays $1 a share to the winning side.</p></div>
      ) : (
        <div className="pd-hero"><p className="faint">No market is open in this room right now.</p></div>
      )}

      {m && <PriceChart market={m} outcome={outcome} />}

      <div className="dk-ticket pd-ticket">
        <div className="pd-tabs"><button className={side === 'buy' ? 'on' : ''} onClick={() => setSide('buy')}>Buy</button><button className={side === 'sell' ? 'on' : ''} onClick={() => setSide('sell')}>Sell</button></div>
        {m && (
          <div className="pd-outs">
            {m.outcomes.map((oc, i) => (
              <button key={i} className={`pd-out ${i === 0 ? 'yes' : 'no'}${outcome === i ? ' on' : ''}`} onClick={() => setOutcome(i as 0 | 1)}>
                <span>{oc.label}</span><b className="num">{cents(side === 'buy' ? oc.ask : oc.bid)}</b>
              </button>
            ))}
          </div>
        )}
        {side === 'buy' ? (
          <>
            <label className="pd-amt"><span>Amount</span><b className="num">$</b><input className="num" inputMode="decimal" style={{ width: `${Math.max(1, amt.length) + 0.4}ch` }} value={amt} onChange={(e) => setAmt(e.target.value.replace(/[^\d.]/g, ''))} /></label>
            <div className="pd-chips">{[b.start / 1000, b.start / 100, b.start / 10].map((v) => <button key={v} onClick={() => setAmt(String(Math.round(((Number(amt) || 0) + v) * 100) / 100))}>+{money(v)}</button>)}<button onClick={() => setAmt(String(Math.floor(cash * 100) / 100))}>Max</button></div>
            <div className="pd-win">
              <div><span>To win</span><small className="faint">{shares ? `${shares.toFixed(2)} shares at ${cents(o?.ask)}` : 'Enter an amount'}</small></div>
              <b className="num">{shares ? money(shares) : '$0'}</b>
            </div>
          </>
        ) : (
          <>
            <div className="pd-held">{held ? <>You hold <b className="num">{held.shares.toFixed(2)}</b> {held.label} shares, bought at <span className="num">{cents(held.avg)}</span></> : <span className="faint">You hold no {o?.label ?? ''} shares in this market.</span>}</div>
            <div className="pd-chips">{[0.25, 0.5, 1].map((v) => <button key={v} className={frac === v ? 'on' : ''} onClick={() => setFrac(v)}>{v === 1 ? 'All' : `${v * 100}%`}</button>)}</div>
            <div className="pd-win">
              <div><span>You receive</span><small className="faint">{held && o?.bid ? `${(held.shares * frac).toFixed(2)} shares at ${cents(o.bid)}` : ' '}</small></div>
              <b className="num">{held && o?.bid ? money(held.shares * frac * o.bid) : '$0'}</b>
            </div>
          </>
        )}
        <button className={`pd-go ${outcome === 0 ? 'yes' : 'no'}`} disabled={busy || !live || !m || (side === 'buy' ? !(amount >= 1) || amount > cash + 1e-6 : !held)} onClick={go}>
          {busy ? 'Confirm in your wallet…' : !live ? 'Trading opens when the room starts' : side === 'buy' && amount > cash + 1e-6 ? 'Not enough cash' : `${side === 'buy' ? 'Buy' : 'Sell'} ${o?.label ?? ''}`}
        </button>
        {msg && <div className={`acts-msg${msg.bad ? ' bad' : ''}`}>{msg.t} {msg.sig && <a href={explorer(msg.sig)} target="_blank" rel="noreferrer">View on devnet</a>}</div>}
        <p className="faint pd-note">You sign each order on devnet; Opposite pays the fee. The winning side pays $1 a share.</p>
      </div>

      <div className="dk-pos">
        <div className="pd-ph"><b>Positions</b>{!!b.fills?.length && <span className="faint">{b.fills.length} {b.fills.length === 1 ? 'trade' : 'trades'} this game</span>}</div>
        <table className="pd-table">
          <thead><tr><th>Market</th><th>Side</th><th className="num">Shares</th><th className="num">Avg</th><th className="num">Now</th><th className="num">Value</th><th className="num">PnL</th><th /></tr></thead>
          <tbody>
            {!b.pos?.length && <tr><td colSpan={8} className="faint">No open positions yet.</td></tr>}
            {b.pos?.map((p) => {
              const mk = markets.find((x) => x.marketId === p.market);
              return (
                <tr key={p.symbol}>
                  <td className="pd-mcell" onClick={() => { if (mk) { pick(p.market); setOutcome(p.outcome); } }}>{mk ? shortName(mk) : nameOf(p)}<span className="faint">{p.closeTime > now * 1000 ? ` · ends in ${clock(Math.round(p.closeTime / 1000) - now)}` : ' · waiting for the result'}</span></td>
                  <td><span className={`pd-tag ${p.outcome === 0 ? 'yes' : 'no'}`}>{p.label}</span></td>
                  <td className="num">{p.shares.toFixed(2)}</td>
                  <td className="num">{cents(p.avg)}</td>
                  <td className="num">{cents(p.mark)}</td>
                  <td className="num">{money(p.value)}</td>
                  <td className={`num ${p.pnl >= 0 ? 'up' : 'down'}`}>{signed(p.pnl)}</td>
                  <td>{live && p.closeTime > now * 1000 && <button className="btn ghost sm" disabled={busy} onClick={() => send({ act: 'sell', market: p.market, outcome: p.outcome, frac: 1 })}>Sell</button>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!!b.fills?.length && (
          <details className="pd-fills">
            <summary>Your trades</summary>
            <ul>{b.fills.map((f, i) => <li key={i}><span className="num faint">{new Date(f.at_ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span> {f.kind === 'resolve' ? 'Paid out' : f.size > 0 ? 'Bought' : 'Sold'} <span className="num">{Math.abs(f.size).toFixed(2)}</span> {f.label} at <span className="num">{cents(f.price)}</span> · {f.title} {f.sig && <a href={explorer(f.sig)} target="_blank" rel="noreferrer">tx</a>}</li>)}</ul>
          </details>
        )}
      </div>
    </div>
  );
}

/** up/down windows chart the coin itself against the price to beat; everything else charts the outcome's chance */
function PriceChart({ market, outcome }: { market: PMarket; outcome: 0 | 1 }) {
  const coinChart = !!market.coin && CHARTED.includes(market.coin);
  const [view, setView] = useState<'price' | 'chance'>(coinChart ? 'price' : 'chance');
  useEffect(() => setView(coinChart ? 'price' : 'chance'), [coinChart, market.coin]);
  const o = market.outcomes[outcome];
  const mid = o.bid != null && o.ask != null ? (o.bid + o.ask) / 2 : null;
  return (
    <div className="dk-chart pd-chart">
      <div className="pd-chead">
        <div className="pd-big num">{mid != null ? `${Math.round(mid * 100)}%` : '—'}<span> chance of {o.label}</span></div>
        {coinChart && <div className="pd-seg sm"><button className={view === 'price' ? 'on' : ''} onClick={() => setView('price')}>{market.coin} price</button><button className={view === 'chance' ? 'on' : ''} onClick={() => setView('chance')}>Chance</button></div>}
      </div>
      {view === 'price' && coinChart ? <CoinChart market={market} /> : <ChanceChart market={market} outcome={outcome} />}
    </div>
  );
}

function useLineChart(fmt: (x: number) => string, color: string) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const line = useRef<ISeriesApi<'Area'> | null>(null);
  useEffect(() => {
    if (!el.current) return;
    const c = createChart(el.current, {
      layout: { background: { color: 'transparent' }, textColor: '#7d858e', fontFamily: 'GeistMono, monospace', fontSize: 11 },
      grid: { vertLines: { visible: false }, horzLines: { color: 'rgba(255,255,255,.045)' } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.15, bottom: 0.1 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 6, tickMarkFormatter: (t: number) => localHm(t) },
      crosshair: { horzLine: { color: '#55555a', labelBackgroundColor: '#262b31' }, vertLine: { color: '#55555a', labelBackgroundColor: '#262b31' } },
      handleScroll: false, handleScale: false,
      localization: { timeFormatter: (t: number) => localHm(t) },
      autoSize: true,
    });
    line.current = c.addAreaSeries({ lineWidth: 2, lineColor: color, topColor: `${color}30`, bottomColor: `${color}00`, priceLineVisible: false, lastValueVisible: true, priceFormat: { type: 'custom', formatter: fmt, minMove: 0.0001 } });
    chart.current = c;
    return () => { c.remove(); chart.current = null; line.current = null; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return { el, chart, line };
}

/** the coin's one-minute price since shortly before the window opened, with the price to beat as a dashed line */
function CoinChart({ market }: { market: PMarket }) {
  const coin = market.coin!;
  const [d] = usePoll<{ symbol: string; candles: { t: number; c: number }[] }>(`/api/arena/candles?symbol=${coin}&tf=1m`, 15_000);
  const { el, chart, line } = useLineChart((x) => (x >= 1000 ? `$${Math.round(x).toLocaleString('en-US')}` : usd(x)), '#c4c9cf');
  const target = useRef<IPriceLine | null>(null);
  const last = useRef(0);
  const from = (market.startTime ?? Date.now() / 1000) - Math.max(15 * 60, (market.closeTime / 1000 - (market.startTime ?? 0)));
  useEffect(() => { line.current?.setData([]); last.current = 0; }, [coin, market.marketId]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const s = line.current;
    if (!s || !d || d.symbol !== coin) return;
    const pts = d.candles.filter((k) => k.t >= from).map((k) => ({ time: k.t as UTCTimestamp, value: k.c }));
    if (!pts.length) return;
    s.setData(pts);
    last.current = pts[pts.length - 1].time;
    chart.current?.timeScale().fitContent();
  }, [d, coin, from]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const s = line.current;
    if (!s || market.spot == null || !last.current) return;
    const t = Math.floor(Date.now() / 60_000) * 60;
    if (t < last.current) return;
    try { s.update({ time: t as UTCTimestamp, value: market.spot }); last.current = t; } catch { /* older */ }
  }, [market.spot]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const s = line.current;
    if (!s) return;
    if (target.current) { s.removePriceLine(target.current); target.current = null; }
    if (market.priceToBeat != null) target.current = s.createPriceLine({ price: market.priceToBeat, color: '#7d858e', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: 'Price to beat' });
  }, [market.priceToBeat, market.marketId]); // eslint-disable-line react-hooks/exhaustive-deps
  return <div className="dk-canvas" ref={el} />;
}

/** the outcome's chance over time (one point a minute), with the live mid added as it moves */
function ChanceChart({ market, outcome }: { market: PMarket; outcome: 0 | 1 }) {
  const o = market.outcomes[outcome];
  const [h] = usePoll<{ history: { t: number; p: number }[] }>(`/api/arena/pred/history?token=${o.token}`, 60_000);
  const color = outcome === 0 ? UP : DOWN;
  const { el, chart, line } = useLineChart((x) => `${Math.round(x * 100)}%`, color);
  const last = useRef(0);
  useEffect(() => { line.current?.setData([]); last.current = 0; }, [o.token]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { line.current?.applyOptions({ lineColor: color, topColor: `${color}30`, bottomColor: `${color}00` }); }, [color]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const s = line.current;
    if (!s || !h) return;
    // an up/down window has no price before it opens: start the line there
    const since = market.startTime ? market.startTime - 60 : 0;
    const pts = h.history.filter((x, i, a) => x.t >= since && (i === 0 || x.t > a[i - 1].t)).map((x) => ({ time: x.t as UTCTimestamp, value: x.p }));
    s.setData(pts);
    last.current = pts.length ? pts[pts.length - 1].time : 0;
    chart.current?.timeScale().fitContent();
  }, [h]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const s = line.current;
    if (!s || o.bid == null || o.ask == null || !h) return;
    const t = Math.floor(Date.now() / 1000);
    if (t <= last.current) return;
    try { s.update({ time: t as UTCTimestamp, value: (o.bid + o.ask) / 2 }); last.current = t; } catch { /* older */ }
  }, [o.bid, o.ask]); // eslint-disable-line react-hooks/exhaustive-deps
  return <div className="dk-canvas" ref={el} />;
}

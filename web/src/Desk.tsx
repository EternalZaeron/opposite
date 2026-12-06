import { useEffect, useMemo, useRef, useState } from 'react';
import { Buffer } from 'buffer';
import { createChart, type IChartApi, type ISeriesApi, type IPriceLine, type UTCTimestamp } from 'lightweight-charts';
import { ComputeBudgetProgram, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import type { WalletState } from './wallet';
import { FREE_PHOENIX, freePhoenix, money, post, readToken, saveToken, signIn, usePoll, type Room } from './lib';

// ---------- shared shapes ----------
export interface DeskMarket { symbol: string; name: string; kind: string; logo: string | null; maxLev: number; mark: number; prev: number; vol: number; funding: number }
interface DPos { key: string; symbol: string; size: number; entry: number; mark: number; pnl: number; lev?: number; margin?: number; close: () => Promise<void> }
interface Fill { symbol: string; size: number; price: number; fee: number; at_ms: number }
interface Side { k: string; v: string; tone?: 'up' | 'down' }
interface Engine {
  ready: boolean;
  /** what the ticket can spend on margin */
  free: number;
  account: Side[];
  positions: DPos[];
  fills?: Fill[];
  minUsd: number;
  feeRate: number | null;
  /** blocks the ticket with a message and an action (no Phoenix account, nothing to trade with) */
  gate?: { text: string; action?: { label: string; run: () => Promise<void> }; alt?: { label: string; run: () => Promise<void> } };
  place: (p: { symbol: string; side: 'buy' | 'sell'; usd: number; lev: number }) => Promise<string>;
}

export const price = (x: number) => (!isFinite(x) ? '—' : x >= 1000 ? x.toLocaleString('en-US', { maximumFractionDigits: 1 }) : x >= 1 ? x.toFixed(2) : x.toPrecision(4));
const pct = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(2)}%`;
const compact = (x: number) => (x >= 1e9 ? `$${(x / 1e9).toFixed(2)}B` : x >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : x >= 1e3 ? `$${(x / 1e3).toFixed(1)}K` : `$${x.toFixed(0)}`);
const friendly = (e: unknown) => { const m = (e as Error)?.message || String(e); return /reject|cancel|denied/i.test(m) ? 'You cancelled it in your wallet.' : m; };

// ---------- paper: virtual dollars at Phoenix prices ----------
interface PaperBook { equity: number; free: number; used: number; start: number; pos: { symbol: string; size: number; entry: number; mark: number; pnl: number; lev: number; margin: number; notional: number }[]; fills: Fill[] }
function usePaper(room: Room, wallet: WalletState, on: boolean): Engine {
  const [b, reload] = usePoll<PaperBook>(on ? `/api/arena/paper/${room.pda}?wallet=${wallet.pubkey}` : null, 3000);
  const send = async (body: Record<string, unknown>) => {
    let token = readToken(wallet.pubkey!) ?? await signIn(wallet);
    const go = () => post<{ price: number }>('/api/arena/paper/order', { room: room.pda, ...body }, { 'x-arena-token': token });
    let r;
    try { r = await go(); } catch (e) { if (!/Sign in/.test((e as Error).message)) throw e; saveToken(wallet.pubkey!, null); token = await signIn(wallet); r = await go(); }
    reload();
    return `Filled at ${price(r.price)}.`;
  };
  const ret = b ? (b.equity / b.start - 1) * 100 : 0;
  return {
    ready: !!b,
    free: Math.max(0, b?.free ?? 0),
    minUsd: 10,
    feeRate: 0.0005,
    account: b ? [
      { k: 'Equity', v: money(b.equity) },
      { k: 'Return', v: pct(ret), tone: ret >= 0 ? 'up' : 'down' },
      { k: 'Free margin', v: money(Math.max(0, b.free)) },
    ] : [],
    positions: (b?.pos ?? []).map((p) => ({ key: p.symbol, symbol: p.symbol, size: p.size, entry: p.entry, mark: p.mark, pnl: p.pnl, lev: p.lev, margin: p.margin, close: async () => { await send({ symbol: p.symbol, close: true }); } })),
    fills: b?.fills,
    place: (p) => send({ symbol: p.symbol, side: p.side, usd: p.usd, leverage: p.lev }),
  };
}

// ---------- real: Phoenix orders built by Opposite, signed in the player's wallet ----------
interface ApiIx { programId: string; keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: number[] }
interface Built { instructions: ApiIx[]; blockhash: string; lastValidBlockHeight: number }
interface Acct { registered: boolean; crossCollateral: number; positions: { symbol: string; size: number; entry: number; subaccount: number; collateral: number; mark: number }[]; orders: number }
function toTx(b: Built, payer: string, computeUnits?: number) {
  const ixs = b.instructions.map((i) => new TransactionInstruction({
    programId: new PublicKey(i.programId),
    keys: i.keys.map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
    data: Buffer.from(i.data),
  }));
  if (computeUnits) ixs.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }));
  return new VersionedTransaction(new TransactionMessage({ payerKey: new PublicKey(payer), recentBlockhash: b.blockhash, instructions: ixs }).compileToV0Message());
}
function useReal(room: Room, wallet: WalletState, on: boolean): Engine {
  const [a, reload] = usePoll<Acct>(on ? `/api/arena/real/${room.pda}?wallet=${wallet.pubkey}` : null, 6000);
  const [selfPay, setSelfPay] = useState(!FREE_PHOENIX);
  const prov = () => { const p = wallet.provider() as any; if (!p?.signTransaction) throw new Error('This wallet cannot sign transactions. Use Phantom, Solflare or Backpack.'); return p; };
  const run = async (build: () => Promise<Built>) => {
    const b = await build();
    const signed = (await prov().signTransaction(toTx(b, wallet.pubkey!, 600_000))) as VersionedTransaction;
    await post<{ signature: string }>('/api/arena/real/send', { room: room.pda, wallet: wallet.pubkey, tx: Buffer.from(signed.serialize()).toString('base64') });
    setTimeout(reload, 2500);
    return 'Sent to Phoenix.';
  };
  const register = async () => {
    const b = await post<Built>('/api/arena/real/register', { wallet: wallet.pubkey });
    const signed = (await prov().signTransaction(toTx(b, wallet.pubkey!))) as VersionedTransaction;
    await post('/api/arena/real/register', { wallet: wallet.pubkey, transaction: Buffer.from(signed.serialize()).toString('base64') });
    setTimeout(reload, 2500);
  };
  const free = a ? Math.floor(a.crossCollateral * 100) / 100 : 0;
  const gate: Engine['gate'] = !a ? undefined : !a.registered ? {
    text: FREE_PHOENIX && !selfPay ? 'This wallet has no Phoenix account yet. Opposite opens it for you and pays its Solana rent.' : 'This wallet has no Phoenix account yet. Opening one is one signature and about 0.0084 SOL of Solana rent.',
    action: FREE_PHOENIX && !selfPay
      ? { label: 'Open my Phoenix account, free', run: async () => { try { await freePhoenix(wallet); setTimeout(reload, 2500); } catch (e) { if (/yourself/.test((e as Error).message)) setSelfPay(true); throw e; } } }
      : { label: 'Open my Phoenix account', run: register },
  } : free < 1 ? { text: `You have ${money(free)} free on Phoenix. Deposit USDC there to trade in this room; it shows up here in a few seconds.`, action: { label: 'Deposit on Phoenix', run: async () => { open('https://app.phoenix.trade', '_blank', 'noopener'); } } } : undefined;
  return {
    ready: !!a,
    free,
    minUsd: 5,
    feeRate: null,
    gate,
    account: a?.registered ? [
      { k: 'Free on Phoenix', v: money(free) },
      { k: 'Orders here', v: String(a.orders) },
    ] : [],
    positions: (a?.positions ?? []).filter((p) => p.subaccount > 0).map((p) => ({
      key: String(p.subaccount), symbol: p.symbol, size: p.size, entry: p.entry, mark: p.mark, pnl: p.mark ? p.size * (p.mark - p.entry) : 0, margin: p.collateral,
      close: async () => { await run(() => post<Built>('/api/arena/real/close', { room: room.pda, wallet: wallet.pubkey, symbol: p.symbol, subaccount: p.subaccount })); },
    })),
    place: (p) => run(() => post<Built>('/api/arena/real/order', { room: room.pda, wallet: wallet.pubkey, symbol: p.symbol, side: p.side, usd: p.usd, leverage: p.lev })),
  };
}

// ---------- the chart ----------
const TFS = ['1m', '5m', '15m', '1h', '4h', '1d'] as const;
interface Candle { t: number; o: number; h: number; l: number; c: number; v: number }
function Chart({ symbol, entry }: { symbol: string; entry?: { price: number; long: boolean } }) {
  const [tf, setTf] = useState<(typeof TFS)[number]>('15m');
  const [d, , err] = usePoll<{ symbol: string; tf: string; candles: Candle[] }>(`/api/arena/candles?symbol=${symbol}&tf=${tf}`, 5000);
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const cs = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const vs = useRef<ISeriesApi<'Histogram'> | null>(null);
  const line = useRef<IPriceLine | null>(null);
  const fitted = useRef('');
  useEffect(() => {
    if (!el.current) return;
    const c = createChart(el.current, {
      layout: { background: { color: 'transparent' }, textColor: '#7d858e', fontFamily: 'GeistMono, monospace', fontSize: 11 },
      grid: { vertLines: { color: 'rgba(255,255,255,.035)' }, horzLines: { color: 'rgba(255,255,255,.035)' } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.08, bottom: 0.2 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 6 },
      crosshair: { horzLine: { color: '#4a5058', labelBackgroundColor: '#262b31' }, vertLine: { color: '#4a5058', labelBackgroundColor: '#262b31' } },
      autoSize: true,
    });
    cs.current = c.addCandlestickSeries({ upColor: '#3fc59a', downColor: '#f0616d', borderVisible: false, wickUpColor: '#3fc59a', wickDownColor: '#f0616d', priceLineColor: '#a3aab2' });
    vs.current = c.addHistogramSeries({ priceScaleId: 'v', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
    c.priceScale('v').applyOptions({ scaleMargins: { top: 0.84, bottom: 0 } });
    chart.current = c;
    return () => { c.remove(); chart.current = null; cs.current = null; vs.current = null; line.current = null; };
  }, []);
  useEffect(() => {
    if (!d || d.symbol !== symbol || d.tf !== tf || !cs.current || !vs.current) return;
    const decimals = d.candles.length ? Math.min(8, Math.max(1, 3 - Math.floor(Math.log10(Math.max(1e-9, d.candles[d.candles.length - 1].c))))) : 2;
    cs.current.applyOptions({ priceFormat: { type: 'price', precision: decimals, minMove: 10 ** -decimals } });
    cs.current.setData(d.candles.map((k) => ({ time: k.t as UTCTimestamp, open: k.o, high: k.h, low: k.l, close: k.c })));
    vs.current.setData(d.candles.map((k) => ({ time: k.t as UTCTimestamp, value: k.v, color: k.c >= k.o ? 'rgba(63,197,154,.22)' : 'rgba(240,97,109,.22)' })));
    if (fitted.current !== symbol + tf) { chart.current?.timeScale().fitContent(); fitted.current = symbol + tf; }
  }, [d, symbol, tf]);
  useEffect(() => {
    if (!cs.current) return;
    if (line.current) { cs.current.removePriceLine(line.current); line.current = null; }
    if (entry) line.current = cs.current.createPriceLine({ price: entry.price, color: entry.long ? '#3fc59a' : '#f0616d', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: entry.long ? 'Long entry' : 'Short entry' });
  }, [entry?.price, entry?.long]);
  return (
    <div className="dk-chart">
      <div className="dk-tfs">{TFS.map((x) => <button key={x} className={tf === x ? 'on' : ''} onClick={() => setTf(x)}>{x}</button>)}{err && !d && <span className="faint">{err}</span>}</div>
      <div className="dk-canvas" ref={el} />
    </div>
  );
}

// ---------- market picker ----------
function Logo({ m, size = 20 }: { m: DeskMarket; size?: number }) {
  const [bad, setBad] = useState(false);
  return m.logo && !bad ? <img className="dk-logo" src={m.logo} alt="" width={size} height={size} onError={() => setBad(true)} /> : <span className="dk-logo dk-logo-fb" style={{ width: size, height: size }}>{m.symbol.slice(0, 1)}</span>;
}
function Picker({ list, value, onPick }: { list: DeskMarket[]; value: DeskMarket; onPick: (s: string) => void }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const f = (e: MouseEvent) => { if (box.current && !box.current.contains(e.target as Node)) setOpen(false); };
    addEventListener('mousedown', f);
    return () => removeEventListener('mousedown', f);
  }, [open]);
  const shown = list.filter((m) => !q || `${m.symbol} ${m.name}`.toLowerCase().includes(q.toLowerCase())).slice(0, 80);
  if (list.length < 2) return <div className="dk-pick static"><Logo m={value} /><b>{value.symbol}-PERP</b></div>;
  return (
    <div className="dk-pick-wrap" ref={box}>
      <button className="dk-pick" onClick={() => setOpen((x) => !x)}><Logo m={value} /><b>{value.symbol}-PERP</b><svg className="dk-caret" width="10" height="10" viewBox="0 0 10 10" aria-hidden><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.4" /></svg></button>
      {open && (
        <div className="dk-menu">
          <input autoFocus placeholder="Search markets" value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="dk-menu-l">
            {shown.map((m) => {
              const ch = (m.mark / m.prev - 1) * 100;
              return (
                <button key={m.symbol} className={m.symbol === value.symbol ? 'on' : ''} onClick={() => { onPick(m.symbol); setOpen(false); setQ(''); }}>
                  <Logo m={m} size={18} /><b>{m.symbol}</b><span className="faint dk-mname">{m.name}</span>
                  <span className="num">{price(m.mark)}</span><span className={`num ${ch >= 0 ? 'up' : 'down'}`}>{pct(ch)}</span>
                </button>
              );
            })}
            {!shown.length && <p className="faint dk-empty">Nothing matches.</p>}
          </div>
        </div>
      )}
    </div>
  );
}

// ---------- the desk ----------
/** a perp exchange screen inside the room: market bar, chart, ticket, positions. Paper and real money share it. */
export function Desk({ room, wallet }: { room: Room; wallet: WalletState }) {
  const paper = room.paper;
  const pe = usePaper(room, wallet, paper);
  const re = useReal(room, wallet, !paper);
  const e = paper ? pe : re;
  const [all] = usePoll<{ markets: DeskMarket[] }>('/api/arena/desk/markets', 5000);
  const list = useMemo(() => (all?.markets ?? []).filter((m) => !room.markets || room.markets.includes(m.symbol)), [all, room.markets]);
  const [symbol, setSymbol] = useState(room.markets?.[0] ?? 'SOL');
  const m = list.find((x) => x.symbol === symbol) ?? list[0];
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [usdText, setUsdText] = useState('');
  const [lev, setLev] = useState(5);
  const [tab, setTab] = useState<'pos' | 'fills'>('pos');
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ t: string; bad?: boolean } | null>(null);
  useEffect(() => { if (m && lev > m.maxLev) setLev(m.maxLev); }, [m?.symbol]);
  if (!m) return <div className="desk"><div className="dk-loading faint">Loading Phoenix markets…</div></div>;

  const live = room.status === 'live';
  const usd = Number(usdText) || 0;
  const margin = usd / lev;
  const power = e.free * lev;
  const ch = (m.mark / m.prev - 1) * 100;
  const held = e.positions.find((p) => p.symbol === m.symbol);
  const why = !live ? 'Trading opens when the room starts.' : usd < e.minUsd ? `Minimum order is ${money(e.minUsd)}.` : margin > e.free + 1e-9 ? `Needs ${money(margin)} of margin; ${money(e.free)} is free.` : null;
  const act = async (label: string, f: () => Promise<string | void>) => {
    setBusy(label); setMsg(null);
    try { const t = await f(); if (t) setMsg({ t }); } catch (x) { setMsg({ t: friendly(x), bad: true }); }
    setBusy(null);
  };

  return (
    <div className="desk">
      <div className="dk-bar">
        <Picker list={list} value={m} onPick={setSymbol} />
        <div className="dk-stat big"><b className="num">{price(m.mark)}</b></div>
        <div className="dk-stat"><span>24h</span><b className={`num ${ch >= 0 ? 'up' : 'down'}`}>{pct(ch)}</b></div>
        <div className="dk-stat hide-n"><span>24h volume</span><b className="num">{compact(m.vol)}</b></div>
        <div className="dk-stat hide-n"><span>Max leverage</span><b className="num">{m.maxLev}×</b></div>
        <span className="grow" />
        <span className="dk-mode">{paper ? 'Paper · Phoenix prices' : 'Real USDC · Phoenix mainnet'}</span>
      </div>

      <Chart symbol={m.symbol} entry={held ? { price: held.entry, long: held.size > 0 } : undefined} />

      <div className="dk-ticket">
        {e.account.length > 0 && <div className="dk-acct">{e.account.map((a) => <div key={a.k}><span>{a.k}</span><b className={`num ${a.tone ?? ''}`}>{a.v}</b></div>)}</div>}
        {e.gate ? (
          <div className="dk-gate">
            <p>{e.gate.text}</p>
            {e.gate.action && <button className="btn gold wide" disabled={!!busy} onClick={() => act('gate', async () => { await e.gate!.action!.run(); })}>{busy === 'gate' ? 'Working…' : e.gate.action.label}</button>}
          </div>
        ) : (
          <>
            <div className="dk-side" role="tablist">
              <button className={side === 'buy' ? 'on buy' : ''} onClick={() => setSide('buy')}>Long</button>
              <button className={side === 'sell' ? 'on sell' : ''} onClick={() => setSide('sell')}>Short</button>
            </div>
            <label className="dk-field">
              <span>Size</span>
              <div className="dk-input"><input className="num" inputMode="decimal" placeholder="0" value={usdText} onChange={(x) => setUsdText(x.target.value.replace(/[^\d.]/g, ''))} /><em>USD</em></div>
            </label>
            <div className="dk-quick">{[0.1, 0.25, 0.5, 1].map((f) => <button key={f} disabled={power <= 0} onClick={() => setUsdText(String(Math.floor(power * f)))}>{f * 100}%</button>)}</div>
            <div className="dk-field">
              <span>Leverage <b className="num">{lev}×</b></span>
              <input type="range" min={1} max={m.maxLev} step={1} value={lev} onChange={(x) => setLev(Number(x.target.value))} style={{ ['--p' as string]: `${((lev - 1) / Math.max(1, m.maxLev - 1)) * 100}%` }} />
              <div className="dk-ticks num"><span>1×</span><span>{Math.round(m.maxLev / 2)}×</span><span>{m.maxLev}×</span></div>
            </div>
            <dl className="dk-sum">
              <div><dt>Size</dt><dd className="num">{usd > 0 ? `${(usd / m.mark).toPrecision(4)} ${m.symbol}` : '—'}</dd></div>
              <div><dt>Margin</dt><dd className="num">{usd > 0 ? money(margin) : '—'}</dd></div>
              <div><dt>Fee</dt><dd className="num">{e.feeRate != null ? (usd > 0 ? money(usd * e.feeRate) : '—') : 'Phoenix taker fee'}</dd></div>
            </dl>
            <button className="btn gold wide" disabled={!!why || !!busy} onClick={() => act('order', () => e.place({ symbol: m.symbol, side, usd, lev }))}>
              {busy === 'order' ? (paper ? 'Filling…' : 'Confirm in your wallet…') : `${side === 'buy' ? 'Long' : 'Short'} ${m.symbol}`}
            </button>
            {why && usd > 0 && <p className="dk-why">{why}</p>}
            {!live && !usd && <p className="dk-why">{why}</p>}
          </>
        )}
        {msg && <p className={`dk-msg${msg.bad ? ' bad' : ''}`}>{msg.t}</p>}
        <p className="dk-note">{paper ? 'Virtual dollars. Each round is judged on the change in your equity.' : 'Only orders placed here count for this room. Each opens its own isolated position on Phoenix.'}</p>
      </div>

      <div className="dk-pos">
        <div className="dk-tabs">
          <button className={tab === 'pos' ? 'on' : ''} onClick={() => setTab('pos')}>Positions <span className="num faint">{e.positions.length || ''}</span></button>
          {e.fills && <button className={tab === 'fills' ? 'on' : ''} onClick={() => setTab('fills')}>Trades</button>}
        </div>
        {tab === 'pos' ? (
          e.positions.length === 0 ? <p className="dk-empty faint">No open positions.</p> : (
            <div className="dk-table"><table>
              <thead><tr><th>Market</th><th className="r">Size</th><th className="r hide-n">Entry</th><th className="r hide-n">Mark</th><th className="r hide-n">Margin</th><th className="r">PnL</th><th /></tr></thead>
              <tbody>{e.positions.map((p) => {
                const notional = Math.abs(p.size) * (p.mark || p.entry);
                const roe = p.margin ? (p.pnl / p.margin) * 100 : null;
                return (
                  <tr key={p.key} className={p.symbol === m.symbol ? 'cur' : ''} onClick={() => setSymbol(p.symbol)}>
                    <td><span className={`dk-dir ${p.size > 0 ? 'up' : 'down'}`}>{p.size > 0 ? 'Long' : 'Short'}</span> <b>{p.symbol}</b>{p.lev ? <span className="faint num"> {p.lev}×</span> : null}</td>
                    <td className="r num">{money(notional)}</td>
                    <td className="r num hide-n">{price(p.entry)}</td>
                    <td className="r num hide-n">{p.mark ? price(p.mark) : '—'}</td>
                    <td className="r num hide-n">{p.margin != null ? money(p.margin) : '—'}</td>
                    <td className={`r num ${p.pnl >= 0 ? 'up' : 'down'}`}>{p.pnl >= 0 ? '+' : ''}{money(p.pnl)}{roe != null && <span className="dk-roe hide-n"> {pct(roe)}</span>}</td>
                    <td className="r"><button className="btn sm" disabled={!live || !!busy} onClick={(x) => { x.stopPropagation(); act('close' + p.key, async () => { await p.close(); return `Closed ${p.symbol}.`; }); }}>{busy === 'close' + p.key ? '…' : 'Close'}</button></td>
                  </tr>
                );
              })}</tbody>
            </table></div>
          )
        ) : (
          !e.fills?.length ? <p className="dk-empty faint">No trades yet.</p> : (
            <div className="dk-table"><table>
              <thead><tr><th>Time</th><th>Market</th><th className="r">Size</th><th className="r">Price</th><th className="r hide-n">Fee</th></tr></thead>
              <tbody>{e.fills.map((f, i) => (
                <tr key={i}>
                  <td className="num faint">{new Date(f.at_ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}</td>
                  <td><span className={`dk-dir ${f.size > 0 ? 'up' : 'down'}`}>{f.size > 0 ? 'Buy' : 'Sell'}</span> <b>{f.symbol}</b></td>
                  <td className="r num">{money(Math.abs(f.size) * f.price)}</td>
                  <td className="r num">{price(f.price)}</td>
                  <td className="r num hide-n">{money(f.fee)}</td>
                </tr>
              ))}</tbody>
            </table></div>
          )
        )}
      </div>
    </div>
  );
}

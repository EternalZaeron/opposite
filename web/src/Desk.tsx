import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import { Buffer } from 'buffer';
import { createChart, LineStyle, type IChartApi, type ISeriesApi, type IPriceLine, type UTCTimestamp } from 'lightweight-charts';
import { ComputeBudgetProgram, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import type { WalletState } from './wallet';
import { useLiveCandle, type LiveBar } from './phoenixLive';
import { explorer, FREE_PHOENIX, freePhoenix, money, post, toB64, usePoll, type Room } from './lib';

// ---------- shared shapes ----------
export interface DeskMarket { symbol: string; name: string; kind: string; logo: string | null; maxLev: number; mark: number; prev: number; vol: number; funding: number }
interface DPos { key: string; symbol: string; size: number; entry: number; mark: number; pnl: number; lev?: number; margin?: number; liq?: number | null; tp?: number | null; sl?: number | null; close: () => Promise<string>; setTpSl?: (tp: number | null, sl: number | null) => Promise<string> }
interface DOrder { id: number; symbol: string; side: 'buy' | 'sell'; usd: number; lev: number; price: number; tp: number | null; sl: number | null; cancel: () => Promise<string> }
interface Fill { symbol: string; size: number; price: number; fee: number; at_ms: number; kind?: string; sig?: string | null }
interface Stat { k: string; v: string; tone?: 'up' | 'down' }
interface Ticket { symbol: string; side: 'buy' | 'sell'; usd: number; lev: number; type: 'market' | 'limit'; price?: number; tp?: number | null; sl?: number | null }
interface Engine {
  free: number;
  account: Stat[];
  positions: DPos[];
  orders?: DOrder[];
  fills?: Fill[];
  minUsd: number;
  feeRate: number | null;
  limits: boolean;
  /** what a fill would be liquidated at; null: the venue decides */
  liq: ((entry: number, long: boolean, lev: number) => number) | null;
  gate?: { text: string; action?: { label: string; run: () => Promise<void> } };
  place: (t: Ticket) => Promise<string>;
  signs: string;
}

/** a market price with the same digits across a row: 46,856 · 4,051.2 · 182.40 · 62.31 · 1.2934 · 0.0004512 */
export const price = (x: number) => (x == null || !isFinite(x) ? '—' : x >= 10_000 ? x.toLocaleString('en-US', { maximumFractionDigits: 0 }) : x >= 1000 ? x.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) : x >= 10 ? x.toFixed(2) : x >= 1 ? x.toFixed(4) : x.toPrecision(4));
const pct = (x: number) => (Math.abs(x) < 0.005 ? '0.00%' : `${x > 0 ? '+' : ''}${x.toFixed(2)}%`);
const compact = (x: number) => (x >= 1e9 ? `$${(x / 1e9).toFixed(2)}B` : x >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : x >= 1e3 ? `$${(x / 1e3).toFixed(1)}K` : `$${x.toFixed(0)}`);
const friendly = (e: unknown) => { const m = (e as Error)?.message || String(e); return /reject|cancel|denied/i.test(m) ? 'You cancelled it in your wallet.' : m; };
const numOrNull = (s: string) => { const n = Number(s); return s.trim() && n > 0 ? n : null; };
const KIND: Record<string, string> = { order: 'Market', limit: 'Limit', tp: 'Take-profit', sl: 'Stop', liq: 'Liquidation' };
const prov = (wallet: WalletState) => { const p = wallet.provider() as any; if (!p?.signTransaction || !wallet.pubkey) throw new Error('This wallet cannot sign transactions. Use Phantom, Solflare or Backpack.'); return p; };

// ---------- demo: virtual dollars at Phoenix prices; every action is a devnet transaction the player signs ----------
interface PaperBook {
  equity: number; free: number; used: number; start: number;
  pos: { symbol: string; size: number; entry: number; mark: number; pnl: number; lev: number; margin: number; liq: number; tp: number | null; sl: number | null }[];
  orders: Omit<DOrder, 'cancel'>[]; fills: Fill[];
}
function usePaper(room: Room, wallet: WalletState, on: boolean): Engine {
  const [b, reload] = usePoll<PaperBook>(on ? `/api/arena/paper/${room.pda}?wallet=${wallet.pubkey}` : null, 3000);
  const send = async (q: Record<string, unknown>) => {
    const p = prov(wallet);
    const { tx, nonce } = await post<{ tx: string; nonce: string }>('/api/arena/paper/build', { room: room.pda, wallet: wallet.pubkey, ...q });
    const signed = (await p.signTransaction(VersionedTransaction.deserialize(Buffer.from(tx, 'base64')))) as VersionedTransaction;
    const r = await post<{ message: string; signature: string }>('/api/arena/paper/order', { room: room.pda, wallet: wallet.pubkey, nonce, tx: toB64(signed.serialize()) });
    reload();
    return r.message;
  };
  const ret = b ? (b.equity / b.start - 1) * 100 : 0;
  return {
    free: Math.max(0, b?.free ?? 0),
    minUsd: 10, feeRate: 0.0005, limits: true,
    signs: 'Each order is a devnet transaction you sign; Opposite pays the fee. Virtual dollars at Phoenix prices.',
    liq: (entry, long, lev) => (long ? entry * (1 - 0.9 / lev) : entry * (1 + 0.9 / lev)),
    account: b ? [
      { k: 'Equity', v: money(b.equity) },
      { k: 'Return', v: pct(ret), tone: ret >= 0 ? 'up' : 'down' },
      { k: 'Free margin', v: money(Math.max(0, b.free)) },
      { k: 'In positions', v: money(b.used) },
    ] : [],
    positions: (b?.pos ?? []).map((p) => ({
      key: p.symbol, symbol: p.symbol, size: p.size, entry: p.entry, mark: p.mark, pnl: p.pnl, lev: p.lev, margin: p.margin, liq: p.liq, tp: p.tp, sl: p.sl,
      close: () => send({ act: 'close', symbol: p.symbol }),
      setTpSl: (tp, sl) => send({ act: 'tpsl', symbol: p.symbol, tp, sl }),
    })),
    orders: (b?.orders ?? []).map((o) => ({ ...o, cancel: () => send({ act: 'cancel', symbol: o.symbol, id: o.id }) })),
    fills: b?.fills,
    place: (t) => send({ act: t.type, symbol: t.symbol, side: t.side, usd: t.usd, leverage: t.lev, price: t.price, tp: t.tp, sl: t.sl }),
  };
}

// ---------- real: Phoenix orders built by Opposite, signed in the player's wallet ----------
interface ApiIx { programId: string; keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: number[] }
interface Built { instructions: ApiIx[]; blockhash: string; lastValidBlockHeight: number; build?: string }
interface Acct { registered: boolean; crossCollateral: number; positions: { symbol: string; size: number; entry: number; subaccount: number; collateral: number; mark: number; tp: number | null; sl: number | null }[]; orders: number }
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
  const run = async (build: () => Promise<Built>) => {
    const b = await build();
    const signed = (await prov(wallet).signTransaction(toTx(b, wallet.pubkey!, 600_000))) as VersionedTransaction;
    await post<{ signature: string }>('/api/arena/real/send', { room: room.pda, wallet: wallet.pubkey, build: b.build, tx: Buffer.from(signed.serialize()).toString('base64') });
    setTimeout(reload, 2500);
    return 'Sent to Phoenix.';
  };
  const register = async () => {
    const b = await post<Built>('/api/arena/real/register', { wallet: wallet.pubkey });
    const signed = (await prov(wallet).signTransaction(toTx(b, wallet.pubkey!))) as VersionedTransaction;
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
    free, minUsd: 5, feeRate: null, limits: false, liq: null,
    signs: 'Real USDC on Phoenix mainnet. Only orders placed here count for this room; each opens its own isolated position.',
    gate,
    account: a?.registered ? [{ k: 'Free on Phoenix', v: money(free) }, { k: 'Orders here', v: String(a.orders) }] : [],
    positions: (a?.positions ?? []).filter((p) => p.subaccount > 0).map((p) => ({
      key: String(p.subaccount), symbol: p.symbol, size: p.size, entry: p.entry, mark: p.mark, pnl: p.mark ? p.size * (p.mark - p.entry) : 0, margin: p.collateral, tp: p.tp, sl: p.sl,
      close: () => run(() => post<Built>('/api/arena/real/close', { room: room.pda, wallet: wallet.pubkey, symbol: p.symbol, subaccount: p.subaccount })),
    })),
    place: (t) => run(() => post<Built>('/api/arena/real/order', { room: room.pda, wallet: wallet.pubkey, symbol: t.symbol, side: t.side, usd: t.usd, leverage: t.lev, tp: t.tp, sl: t.sl })),
  };
}

// ---------- the chart: the terminal's candles, with the live bar from Phoenix's socket ----------
const TFS = ['1m', '5m', '15m', '1h', '4h', '1d'] as const;
type Tf = (typeof TFS)[number];
const UP = '#3ecf8e', DOWN = '#ff6161';
interface Candle { t: number; o: number; h: number; l: number; c: number; v: number }
interface Line { price: number; color: string; title: string; dashed?: boolean }
function Chart({ symbol, tf, setTf, live, lines }: { symbol: string; tf: Tf; setTf: (t: Tf) => void; live: LiveBar | null; lines: Line[] }) {
  const [d, , err] = usePoll<{ symbol: string; tf: string; candles: Candle[] }>(`/api/arena/candles?symbol=${symbol}&tf=${tf}`, 15_000);
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const cs = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const drawn = useRef<IPriceLine[]>([]);
  const fitted = useRef('');
  const lastT = useRef(0);
  useEffect(() => {
    if (!el.current) return;
    const c = createChart(el.current, {
      layout: { background: { color: 'transparent' }, textColor: '#a3aab2', fontFamily: 'GeistMono, monospace', fontSize: 11 },
      grid: { vertLines: { color: 'rgba(255,255,255,.05)' }, horzLines: { color: 'rgba(255,255,255,.05)' } },
      rightPriceScale: { borderVisible: false, scaleMargins: { top: 0.1, bottom: 0.1 } },
      timeScale: { borderVisible: false, timeVisible: true, secondsVisible: false, rightOffset: 10 },
      crosshair: { horzLine: { color: '#55555a' }, vertLine: { color: '#55555a' } },
      autoSize: true,
    });
    cs.current = c.addCandlestickSeries({ upColor: UP, downColor: DOWN, wickUpColor: UP, wickDownColor: DOWN, borderVisible: false, priceLineVisible: true });
    chart.current = c;
    return () => { c.remove(); chart.current = null; cs.current = null; drawn.current = []; fitted.current = ''; };
  }, []);
  useEffect(() => {
    const s = cs.current;
    if (!d || d.symbol !== symbol || d.tf !== tf || !s || !d.candles.length) return;
    const last = d.candles[d.candles.length - 1].c;
    const precision = last >= 1000 ? 0 : last >= 10 ? 2 : last >= 1 ? 3 : 4;
    s.applyOptions({ priceFormat: { type: 'price', precision, minMove: 1 / 10 ** precision } });
    s.setData(d.candles.map((k) => ({ time: k.t as UTCTimestamp, open: k.o, high: k.h, low: k.l, close: k.c })));
    lastT.current = d.candles[d.candles.length - 1].t;
    // the last 120 candles, with room on the right: a new market or timeframe is a new chart
    if (fitted.current !== symbol + tf) { chart.current?.timeScale().setVisibleLogicalRange({ from: d.candles.length - 120, to: d.candles.length + 12 }); fitted.current = symbol + tf; }
  }, [d, symbol, tf]);
  useEffect(() => {
    const s = cs.current;
    if (!s || !live || !lastT.current || live.t < lastT.current) return;
    try { s.update({ time: live.t as UTCTimestamp, open: live.o, high: live.h, low: live.l, close: live.c }); lastT.current = live.t; } catch { /* older than the last bar */ }
  }, [live]);
  const key = lines.map((l) => `${l.title}${l.price}`).join('|');
  useEffect(() => {
    const s = cs.current;
    if (!s) return;
    for (const l of drawn.current) s.removePriceLine(l);
    drawn.current = lines.map((l) => s.createPriceLine({ price: l.price, color: l.color, lineWidth: 1, lineStyle: l.dashed ? LineStyle.Dashed : LineStyle.Dotted, axisLabelVisible: true, title: l.title }));
  }, [key]);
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

/** inline take-profit / stop editor under a position */
function TpSlEdit({ p, onSave, onDone }: { p: DPos; onSave: (tp: number | null, sl: number | null) => Promise<void>; onDone: () => void }) {
  const [tp, setTp] = useState(p.tp ? String(p.tp) : '');
  const [sl, setSl] = useState(p.sl ? String(p.sl) : '');
  const long = p.size > 0;
  const off = (x: string) => { const n = numOrNull(x); return n ? pct(((n / p.entry - 1) * 100) * (long ? 1 : -1) * (p.lev ?? 1)) : ''; };
  return (
    <div className="dk-tpsl-edit">
      <label><span>Take-profit</span><div className="dk-input sm"><input className="num" inputMode="decimal" placeholder={long ? 'above entry' : 'below entry'} value={tp} onChange={(e) => setTp(e.target.value.replace(/[^\d.]/g, ''))} /><em>{off(tp)}</em></div></label>
      <label><span>Stop</span><div className="dk-input sm"><input className="num" inputMode="decimal" placeholder={long ? 'below entry' : 'above entry'} value={sl} onChange={(e) => setSl(e.target.value.replace(/[^\d.]/g, ''))} /><em>{off(sl)}</em></div></label>
      <div className="dk-tpsl-b">
        <button className="btn sm" onClick={onDone}>Cancel</button>
        <button className="btn gold sm" onClick={() => onSave(numOrNull(tp), numOrNull(sl)).then(onDone, () => {})}>Save</button>
      </div>
    </div>
  );
}

// ---------- the desk ----------
/** a perp exchange screen inside the room: market bar, chart, ticket, positions, orders, trades */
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
  const [type, setType] = useState<'market' | 'limit'>('market');
  const [usdText, setUsdText] = useState('');
  const [limitText, setLimitText] = useState('');
  const [withTpSl, setWithTpSl] = useState(false);
  const [tpText, setTpText] = useState('');
  const [slText, setSlText] = useState('');
  const [lev, setLev] = useState(5);
  const [tab, setTab] = useState<'pos' | 'orders' | 'fills'>('pos');
  const [tf, setTf] = useState<Tf>('15m');
  const bar = useLiveCandle(m?.symbol ?? symbol, tf);
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ t: string; bad?: boolean } | null>(null);
  useEffect(() => { if (m && lev > m.maxLev) setLev(m.maxLev); setLimitText(''); setTpText(''); setSlText(''); }, [m?.symbol]); // eslint-disable-line
  useEffect(() => { if (!e.limits) setType('market'); }, [e.limits]);
  if (!m) return <div className="desk"><div className="dk-loading faint">Loading Phoenix markets…</div></div>;

  const live = room.status === 'live';
  const usd = Number(usdText) || 0;
  const limit = type === 'limit' ? numOrNull(limitText) : null;
  const ref = limit ?? m.mark;
  const margin = usd / lev;
  const power = e.free * lev;
  const mark = bar?.c ?? m.mark;
  const ch = (mark / m.prev - 1) * 100;
  const long = side === 'buy';
  const tp = withTpSl ? numOrNull(tpText) : null;
  const sl = withTpSl ? numOrNull(slText) : null;
  // what the position becomes: an add merges entry and margin (as the server does), a reduce keeps the old one
  const heldNow = e.positions.find((p) => p.symbol === m.symbol);
  const delta = (long ? usd : -usd) / ref;
  const after = (heldNow?.size ?? 0) + delta;
  const reduces = !!heldNow && Math.sign(heldNow.size) !== Math.sign(delta) && (Math.abs(after * ref) < 0.01 || Math.sign(after) === Math.sign(heldNow.size));
  const adds = !!heldNow && Math.sign(heldNow.size) === Math.sign(delta);
  const mergedEntry = adds ? (heldNow!.size * heldNow!.entry + delta * ref) / after : ref;
  const mergedLev = adds && heldNow!.lev ? (Math.abs(after) * mergedEntry) / ((Math.abs(heldNow!.size) * heldNow!.entry) / heldNow!.lev + usd / lev) : lev;
  const estLiq = !e.liq ? null : reduces ? heldNow!.liq ?? null : e.liq(mergedEntry, long, mergedLev);
  // margin this order takes, as the server counts it: a limit holds all of it; a reduce none; a flip frees the old position's first
  const needs = type === 'limit' || !heldNow || adds ? margin : reduces ? 0 : Math.max(0, Math.abs(after * ref) / lev - (heldNow.margin ?? 0));
  const why = !live ? 'Trading opens when the room starts.'
    : type === 'limit' && !limit ? 'Set a limit price.'
    : type === 'limit' && (long ? limit! >= m.mark : limit! <= m.mark) ? `A limit ${long ? 'buy goes below' : 'sell goes above'} the current price. For an instant fill use Market.`
    : usd < e.minUsd ? `Minimum order is ${money(e.minUsd)}.`
    : needs > e.free + 1e-9 ? `Needs ${money(needs)} of margin; ${money(Math.max(0, e.free))} is free.`
    : withTpSl && (tp != null || sl != null) && reduces ? 'This order only reduces your position, so it can’t carry a take-profit or stop. Use TP/SL on the position.'
    : tp != null && !(long ? tp > ref : tp < ref) ? `Take-profit goes ${long ? 'above' : 'below'} the entry for a ${long ? 'long' : 'short'}.`
    : sl != null && !(long ? sl < ref : sl > ref) ? `Stop goes ${long ? 'below' : 'above'} the entry for a ${long ? 'long' : 'short'}.`
    : null;
  const act = async (label: string, f: () => Promise<string | void>) => {
    setBusy(label); setMsg(null);
    try { const t = await f(); if (t) setMsg({ t }); } catch (x) { setMsg({ t: friendly(x), bad: true }); throw x; } finally { setBusy(null); }
  };
  const held = e.positions.find((p) => p.symbol === m.symbol);
  const lines: Line[] = [
    ...(held ? [{ price: held.entry, color: held.size > 0 ? UP : DOWN, title: held.size > 0 ? 'Long' : 'Short' }] : []),
    ...(held?.liq ? [{ price: held.liq, color: '#e0a63a', title: 'Liq.', dashed: true }] : []),
    ...(held?.tp ? [{ price: held.tp, color: '#a3aab2', title: 'TP', dashed: true }] : []),
    ...(held?.sl ? [{ price: held.sl, color: '#a3aab2', title: 'Stop', dashed: true }] : []),
    ...(e.orders ?? []).filter((o) => o.symbol === m.symbol).map((o) => ({ price: o.price, color: '#c4c9cf', title: `Limit ${o.side === 'buy' ? 'buy' : 'sell'}`, dashed: true })),
  ];
  const tpPct = (x: number | null) => (x ? pct(((x / ref - 1) * 100) * (long ? 1 : -1) * lev) : '');

  return (
    <div className="desk">
      <div className="dk-bar">
        <Picker list={list} value={m} onPick={setSymbol} />
        <div className="dk-stat big"><b className={`num ${bar ? (bar.c >= bar.o ? 'up' : 'down') : ''}`}>{price(mark)}</b></div>
        <div className="dk-stat"><span>24h</span><b className={`num ${ch >= 0 ? 'up' : 'down'}`}>{pct(ch)}</b></div>
        <div className="dk-stat hide-n"><span>24h volume</span><b className="num">{compact(m.vol)}</b></div>
        <div className="dk-stat hide-n"><span>Max leverage</span><b className="num">{m.maxLev}×</b></div>
        <span className="grow" />
        <span className="dk-mode">{paper ? 'Demo · devnet · Phoenix prices' : 'Real USDC · Phoenix mainnet'}</span>
      </div>

      <Chart symbol={m.symbol} tf={tf} setTf={setTf} live={bar} lines={lines} />

      <div className="dk-ticket">
        {e.account.length > 0 && <div className="dk-acct">{e.account.map((a) => <div key={a.k}><span>{a.k}</span><b className={`num ${a.tone ?? ''}`}>{a.v}</b></div>)}</div>}
        {e.gate ? (
          <div className="dk-gate">
            <p>{e.gate.text}</p>
            {e.gate.action && <button className="btn gold wide" disabled={!!busy} onClick={() => act('gate', async () => { await e.gate!.action!.run(); }).catch(() => {})}>{busy === 'gate' ? 'Working…' : e.gate.action.label}</button>}
          </div>
        ) : (
          <>
            <div className="dk-side" role="tablist">
              <button className={long ? 'on buy' : ''} onClick={() => setSide('buy')}>Long</button>
              <button className={!long ? 'on sell' : ''} onClick={() => setSide('sell')}>Short</button>
            </div>
            <div className="dk-types">
              <button className={type === 'market' ? 'on' : ''} onClick={() => setType('market')}>Market</button>
              <button className={type === 'limit' ? 'on' : ''} disabled={!e.limits} title={e.limits ? '' : 'Limit orders are in demo rooms for now'} onClick={() => setType('limit')}>Limit</button>
            </div>
            {type === 'limit' && (
              <label className="dk-field">
                <span>Limit price <button className="dk-link" onClick={(x) => { x.preventDefault(); setLimitText(String(m.mark)); }}>Mark {price(m.mark)}</button></span>
                <div className="dk-input"><input className="num" inputMode="decimal" placeholder={price(m.mark)} value={limitText} onChange={(x) => setLimitText(x.target.value.replace(/[^\d.]/g, ''))} /><em>USD</em></div>
              </label>
            )}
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
            <label className="dk-check"><input type="checkbox" checked={withTpSl} onChange={(x) => setWithTpSl(x.target.checked)} /> Take-profit / Stop</label>
            {withTpSl && (
              <div className="dk-tpsl">
                <div className="dk-input sm"><input className="num" inputMode="decimal" placeholder="TP price" value={tpText} onChange={(x) => setTpText(x.target.value.replace(/[^\d.]/g, ''))} /><em className={tp ? 'up' : ''}>{tpPct(tp)}</em></div>
                <div className="dk-input sm"><input className="num" inputMode="decimal" placeholder="Stop price" value={slText} onChange={(x) => setSlText(x.target.value.replace(/[^\d.]/g, ''))} /><em className={sl ? 'down' : ''}>{tpPct(sl)}</em></div>
              </div>
            )}
            <dl className="dk-sum">
              <div><dt>Size</dt><dd className="num">{usd > 0 ? `${(usd / ref).toPrecision(4)} ${m.symbol}` : '—'}</dd></div>
              <div><dt>Margin</dt><dd className="num">{usd > 0 ? money(margin) : '—'}</dd></div>
              <div><dt>{adds ? 'Liq. price after' : 'Liq. price'}</dt><dd className="num">{!e.liq ? 'set by Phoenix' : usd > 0 && estLiq != null ? price(estLiq) : '—'}</dd></div>
              <div><dt>Fee</dt><dd className="num">{e.feeRate != null ? (usd > 0 ? money(usd * e.feeRate) : '—') : 'Phoenix taker fee'}</dd></div>
            </dl>
            <button className={`btn gold wide dk-go ${long ? 'buy' : 'sell'}`} disabled={!!why || !!busy} onClick={() => act('order', () => e.place({ symbol: m.symbol, side, usd, lev, type, price: limit ?? undefined, tp, sl })).then(() => { setUsdText(''); }, () => {})}>
              {busy === 'order' ? 'Confirm in your wallet…' : `${type === 'limit' ? 'Place limit ' : ''}${long ? 'Long' : 'Short'} ${m.symbol}`}
            </button>
            {why && (usd > 0 || !live) && <p className="dk-why">{why}</p>}
          </>
        )}
        {msg && <p className={`dk-msg${msg.bad ? ' bad' : ''}`}>{msg.t}</p>}
        <p className="dk-note">{e.signs}</p>
      </div>

      <div className="dk-pos">
        <div className="dk-tabs">
          <button className={tab === 'pos' ? 'on' : ''} onClick={() => setTab('pos')}>Positions <span className="num faint">{e.positions.length || ''}</span></button>
          {e.orders && <button className={tab === 'orders' ? 'on' : ''} onClick={() => setTab('orders')}>Open orders <span className="num faint">{e.orders.length || ''}</span></button>}
          {e.fills && <button className={tab === 'fills' ? 'on' : ''} onClick={() => setTab('fills')}>Trades</button>}
        </div>
        {tab === 'pos' && (e.positions.length === 0 ? <p className="dk-empty faint">No open positions.</p> : (
          <div className="dk-table"><table>
            <thead><tr><th>Market</th><th className="r hide-n">Size</th><th className="r hide-n">Entry</th><th className="r hide-n">Mark</th><th className="r hide-n">Liq.</th><th className="r hide-n">TP / Stop</th><th className="r">PnL</th><th /></tr></thead>
            <tbody>{e.positions.map((p) => {
              const notional = Math.abs(p.size) * (p.mark || p.entry);
              const roe = p.margin ? (p.pnl / p.margin) * 100 : null;
              return (
                <Fragment key={p.key}>
                  <tr className={p.symbol === m.symbol ? 'cur' : ''} onClick={() => setSymbol(p.symbol)}>
                    <td><span className={`dk-dir ${p.size > 0 ? 'up' : 'down'}`}>{p.size > 0 ? 'Long' : 'Short'}</span> <b>{p.symbol}</b>{p.lev ? <span className="faint num"> {+p.lev.toFixed(1)}×</span> : null}</td>
                    <td className="r num hide-n">{money(notional)}</td>
                    <td className="r num hide-n">{price(p.entry)}</td>
                    <td className="r num hide-n">{p.mark ? price(p.mark) : '—'}</td>
                    <td className="r num hide-n dk-liq">{p.liq ? price(p.liq) : '—'}</td>
                    <td className="r num hide-n">{p.tp || p.sl ? `${p.tp ? price(p.tp) : '—'} / ${p.sl ? price(p.sl) : '—'}` : '—'}</td>
                    <td className={`r num ${p.pnl >= 0 ? 'up' : 'down'}`}>{p.pnl >= 0 ? '+' : ''}{money(p.pnl)}{roe != null && <span className="dk-roe hide-n"> {pct(roe)}</span>}</td>
                    <td className="r"><div className="dk-acts">
                      {p.setTpSl && <button className="btn sm" disabled={!live || !!busy} onClick={(x) => { x.stopPropagation(); setEditing(editing === p.key ? null : p.key); }}>TP/SL</button>}
                      <button className="btn sm" disabled={!live || !!busy} onClick={(x) => { x.stopPropagation(); act('close' + p.key, p.close).catch(() => {}); }}>{busy === 'close' + p.key ? '…' : 'Close'}</button>
                    </div></td>
                  </tr>
                  {editing === p.key && p.setTpSl && <tr className="dk-edit-row"><td colSpan={8}><TpSlEdit p={p} onSave={(a, b) => act('tpsl', () => p.setTpSl!(a, b)).then(() => {})} onDone={() => setEditing(null)} /></td></tr>}
                </Fragment>
              );
            })}</tbody>
          </table></div>
        ))}
        {tab === 'orders' && (!e.orders?.length ? <p className="dk-empty faint">No open orders. Limit orders wait here until the price reaches them.</p> : (
          <div className="dk-table"><table>
            <thead><tr><th>Market</th><th className="r">Size</th><th className="r">Price</th><th className="r hide-n">Leverage</th><th className="r hide-n">TP / Stop</th><th /></tr></thead>
            <tbody>{e.orders.map((o) => (
              <tr key={o.id} onClick={() => setSymbol(o.symbol)}>
                <td><span className={`dk-dir ${o.side === 'buy' ? 'up' : 'down'}`}>{o.side === 'buy' ? 'Buy' : 'Sell'}</span> <b>{o.symbol}</b> <span className="faint">limit</span></td>
                <td className="r num">{money(o.usd)}</td>
                <td className="r num">{price(o.price)}</td>
                <td className="r num hide-n">{o.lev}×</td>
                <td className="r num hide-n">{o.tp || o.sl ? `${o.tp ? price(o.tp) : '—'} / ${o.sl ? price(o.sl) : '—'}` : '—'}</td>
                <td className="r"><button className="btn sm" disabled={!live || !!busy} onClick={(x) => { x.stopPropagation(); act('cancel' + o.id, o.cancel).catch(() => {}); }}>{busy === 'cancel' + o.id ? '…' : 'Cancel'}</button></td>
              </tr>
            ))}</tbody>
          </table></div>
        ))}
        {tab === 'fills' && (!e.fills?.length ? <p className="dk-empty faint">No trades yet.</p> : (
          <div className="dk-table"><table>
            <thead><tr><th className="hide-xs">Time</th><th>Market</th><th className="hide-n">Type</th><th className="r">Size</th><th className="r">Price</th><th className="r hide-n">Fee</th><th className="r">Devnet</th></tr></thead>
            <tbody>{e.fills.map((f, i) => (
              <tr key={i}>
                <td className="num faint hide-xs">{new Date(f.at_ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}</td>
                <td><span className={`dk-dir ${f.size > 0 ? 'up' : 'down'}`}>{f.size > 0 ? 'Buy' : 'Sell'}</span> <b>{f.symbol}</b></td>
                <td className="hide-n faint">{KIND[f.kind ?? 'order'] ?? f.kind}</td>
                <td className="r num">{money(Math.abs(f.size) * f.price)}</td>
                <td className="r num">{price(f.price)}</td>
                <td className="r num hide-n">{money(f.fee)}</td>
                <td className="r">{f.sig ? <a href={explorer(f.sig)} target="_blank" rel="noreferrer" onClick={(x) => x.stopPropagation()}>View</a> : <span className="faint">auto</span>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        ))}
      </div>
    </div>
  );
}

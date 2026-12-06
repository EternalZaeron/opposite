import { useMemo, useState } from 'react';
import type { WalletState } from './wallet';
import { money, post, readToken, saveToken, signIn, usePoll, type Room } from './lib';

interface Pos { symbol: string; size: number; entry: number; mark: number; pnl: number; notional: number }
interface Book { markets: { symbol: string; mark: number }[]; cash: number; equity: number; exposure: number; pos: Pos[]; start: number; maxLeverage: number }
const FIRST = ['SOL', 'BTC', 'ETH'];
const price = (x: number) => (x >= 1000 ? x.toLocaleString('en-US', { maximumFractionDigits: 1 }) : x >= 1 ? x.toFixed(2) : x.toPrecision(4));

/** paper perps: virtual dollars at Phoenix's live prices; the round is judged on the change in equity */
export function PaperDesk({ room, wallet }: { room: Room; wallet: WalletState }) {
  const [b, reload] = usePoll<Book>(`/api/arena/paper/${room.pda}?wallet=${wallet.pubkey}`, 4000);
  const [symbol, setSymbol] = useState('SOL');
  const [usd, setUsd] = useState(1000);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ t: string; bad?: boolean } | null>(null);
  const markets = useMemo(() => (b?.markets ?? []).slice().sort((x, y) => (FIRST.indexOf(y.symbol) + 1 || -1) - (FIRST.indexOf(x.symbol) + 1 || -1) || x.symbol.localeCompare(y.symbol)), [b?.markets]);
  if (!b) return null;
  const mark = b.markets.find((m) => m.symbol === symbol)?.mark;
  const open = room.status === 'live';

  const order = async (body: Record<string, unknown>, label: string) => {
    if (!wallet.pubkey) return;
    setBusy(label); setMsg(null);
    try {
      let token = readToken(wallet.pubkey) ?? await signIn(wallet);
      const send = () => post<{ price: number }>('/api/arena/paper/order', { room: room.pda, ...body }, { 'x-arena-token': token });
      let r;
      try { r = await send(); } catch (e) { if (!/Sign in/.test((e as Error).message)) throw e; saveToken(wallet.pubkey, null); token = await signIn(wallet); r = await send(); }
      setMsg({ t: `Filled at ${price(r.price)}.` }); reload();
    } catch (e) { setMsg({ t: (e as Error).message, bad: true }); }
    setBusy(null);
  };
  const ret = (b.equity / b.start - 1) * 100;

  return (
    <div className="panel paper">
      <div className="panel-h">
        <b>Paper desk</b>
        <span className="muted">Virtual {money(b.start)} at Phoenix live prices · up to {b.maxLeverage}×</span>
        <span className="grow" />
        <span className="paper-eq"><span className="muted">Equity</span> <b className="num">{money(b.equity)}</b> <span className={`num ${ret >= 0 ? 'up' : 'down'}`}>{ret >= 0 ? '+' : ''}{ret.toFixed(2)}%</span></span>
      </div>
      <div className="paper-ticket">
        <label className="fl"><span>Market</span>
          <select value={symbol} onChange={(e) => setSymbol(e.target.value)}>{markets.map((m) => <option key={m.symbol} value={m.symbol}>{m.symbol}-PERP · {price(m.mark)}</option>)}</select>
        </label>
        <label className="fl"><span>Size, $</span><input className="num" type="number" min={10} step={100} value={usd} onChange={(e) => setUsd(Number(e.target.value))} /></label>
        <div className="paper-sizes">{[500, 1000, 5000, 10000].map((v) => <button key={v} className={`chip${usd === v ? ' on' : ''}`} onClick={() => setUsd(v)}>{money(v)}</button>)}</div>
        <div className="paper-go">
          <button className="btn gold" disabled={!open || !!busy || !mark} onClick={() => order({ symbol, side: 'buy', usd }, 'buy')}>{busy === 'buy' ? 'Filling…' : `Long ${symbol}`}</button>
          <button className="btn" disabled={!open || !!busy || !mark} onClick={() => order({ symbol, side: 'sell', usd }, 'sell')}>{busy === 'sell' ? 'Filling…' : `Short ${symbol}`}</button>
        </div>
        {!open && <p className="pnote">Trading opens when the room starts.</p>}
        {msg && <p className={`pnote${msg.bad ? ' bad' : ''}`}>{msg.t}</p>}
      </div>
      {b.pos.length > 0 && (
        <div className="paper-pos"><table className="pay big">
          <thead><tr><th>Position</th><th className="r">Size</th><th className="r hide-n">Entry</th><th className="r hide-n">Mark</th><th className="r">PnL</th><th /></tr></thead>
          <tbody>{b.pos.map((p) => (
            <tr key={p.symbol}>
              <td><span className={p.size > 0 ? 'up' : 'down'}>{p.size > 0 ? 'Long' : 'Short'}</span> {p.symbol}</td>
              <td className="r num">{money(p.notional)}</td><td className="r num hide-n">{price(p.entry)}</td><td className="r num hide-n">{price(p.mark)}</td>
              <td className={`r num ${p.pnl >= 0 ? 'up' : 'down'}`}>{p.pnl >= 0 ? '+' : ''}{money(p.pnl)}</td>
              <td className="r"><button className="btn sm" disabled={!open || !!busy} onClick={() => order({ symbol: p.symbol, close: true }, 'close' + p.symbol)}>{busy === 'close' + p.symbol ? '…' : 'Close'}</button></td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </div>
  );
}

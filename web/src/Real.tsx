import { useState } from 'react';
import { Buffer } from 'buffer';
import { ComputeBudgetProgram, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import type { WalletState } from './wallet';
import { FREE_PHOENIX, freePhoenix, money, post, usePoll, type Room } from './lib';

interface ApiIx { programId: string; keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: number[] }
interface Built { instructions: ApiIx[]; blockhash: string; lastValidBlockHeight: number }
interface Pos { symbol: string; size: number; entry: number; subaccount: number; collateral: number; mark: number }
interface Acct { registered: boolean; crossCollateral: number; positions: Pos[]; markets: { symbol: string; mark: number }[]; orders: number }

const FIRST = ['SOL', 'BTC', 'ETH'];
const price = (x: number) => (x >= 1000 ? x.toLocaleString('en-US', { maximumFractionDigits: 1 }) : x >= 1 ? x.toFixed(2) : x.toPrecision(4));
const solscan = (sig: string) => `https://solscan.io/tx/${sig}`;

/** Phoenix's instructions → a transaction the player's wallet pays for and signs */
function toTx(b: Built, payer: string, computeUnits?: number) {
  const ixs = b.instructions.map((i) => new TransactionInstruction({
    programId: new PublicKey(i.programId),
    keys: i.keys.map((k) => ({ pubkey: new PublicKey(k.pubkey), isSigner: k.isSigner, isWritable: k.isWritable })),
    data: Buffer.from(i.data),
  }));
  if (computeUnits) ixs.unshift(ComputeBudgetProgram.setComputeUnitLimit({ units: computeUnits }));
  return new VersionedTransaction(new TransactionMessage({ payerKey: new PublicKey(payer), recentBlockhash: b.blockhash, instructions: ixs }).compileToV0Message());
}
const friendly = (e: unknown) => { const m = (e as Error)?.message || String(e); return /reject|cancel|denied/i.test(m) ? 'You cancelled it in your wallet.' : m; };

/** real perps on Phoenix (mainnet USDC). Only orders sent from here count for the room */
export function RealDesk({ room, wallet }: { room: Room; wallet: WalletState }) {
  const [a, reload, err] = usePoll<Acct>(`/api/arena/real/${room.pda}?wallet=${wallet.pubkey}`, 8000);
  const [symbol, setSymbol] = useState('SOL');
  const [usd, setUsd] = useState(50);
  const [lev, setLev] = useState(5);
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<{ t: string; sig?: string; bad?: boolean } | null>(null);
  if (!a) return err ? <div className="panel paper"><div className="panel-h"><b>Phoenix desk</b><span className="muted">{err}</span></div></div> : null;
  const markets = a.markets.slice().sort((x, y) => (FIRST.indexOf(y.symbol) + 1 || -1) - (FIRST.indexOf(x.symbol) + 1 || -1) || x.symbol.localeCompare(y.symbol));
  const mark = a.markets.find((m) => m.symbol === symbol)?.mark;
  const open = room.status === 'live';
  const prov = () => { const p = wallet.provider() as any; if (!p?.signTransaction) throw new Error('This wallet cannot sign transactions. Use Phantom, Solflare or Backpack.'); return p; };

  const run = async (label: string, build: () => Promise<Built>) => {
    setBusy(label); setMsg(null);
    try {
      const b = await build();
      const signed = (await prov().signTransaction(toTx(b, wallet.pubkey!, 600_000))) as VersionedTransaction;
      const r = await post<{ signature: string }>('/api/arena/real/send', { room: room.pda, wallet: wallet.pubkey, tx: Buffer.from(signed.serialize()).toString('base64') });
      setMsg({ t: 'Sent to Phoenix.', sig: r.signature });
      setTimeout(reload, 2500);
    } catch (e) { setMsg({ t: friendly(e), bad: true }); }
    setBusy(null);
  };
  const [selfPay, setSelfPay] = useState(false);
  const registerFree = async () => {
    setBusy('free'); setMsg(null);
    try { await freePhoenix(wallet); setMsg({ t: 'Your Phoenix account is open. Opposite paid for it.' }); setTimeout(reload, 2500); }
    catch (e) { const t = friendly(e); setMsg({ t, bad: true }); if (/yourself/.test(t)) setSelfPay(true); }
    setBusy(null);
  };
  const register = async () => {
    setBusy('register'); setMsg(null);
    try {
      const b = await post<Built>('/api/arena/real/register', { wallet: wallet.pubkey });
      const signed = (await prov().signTransaction(toTx(b, wallet.pubkey!))) as VersionedTransaction;
      const r = await post<{ signature: string }>('/api/arena/real/register', { wallet: wallet.pubkey, transaction: Buffer.from(signed.serialize()).toString('base64') });
      setMsg({ t: 'Your Phoenix account is created.', sig: r.signature }); setTimeout(reload, 2500);
    } catch (e) { setMsg({ t: friendly(e), bad: true }); }
    setBusy(null);
  };
  const margin = usd / lev;
  const isolated = a.positions.filter((p) => p.subaccount > 0);

  return (
    <div className="panel paper">
      <div className="panel-h">
        <b>Phoenix desk</b>
        <span className="muted">Real USDC on Solana mainnet · only orders placed here count for this room</span>
        <span className="grow" />
        {a.registered && <span className="paper-eq"><span className="muted">Free on Phoenix</span> <b className="num">{money(Math.floor(a.crossCollateral * 100) / 100)}</b></span>}
      </div>
      {!a.registered ? (
        <div className="paper-ticket">
          <p className="pnote" style={{ gridColumn: '1 / -1' }}>{FREE_PHOENIX ? 'This wallet has no Phoenix account yet. Opposite opens it for you and pays its Solana rent: free, and nothing to sign but the sign-in message.' : 'This wallet has no Phoenix account yet. Opening one is a single signature and about 0.0084 SOL of Solana rent from this wallet.'}</p>
          <div className="paper-go">
            {FREE_PHOENIX && <button className="btn gold" disabled={!!busy} onClick={registerFree}>{busy === 'free' ? 'Opening your account…' : 'Open my Phoenix account, free'}</button>}
            {(selfPay || !FREE_PHOENIX) && <button className={FREE_PHOENIX ? 'btn' : 'btn gold'} disabled={!!busy} onClick={register}>{busy === 'register' ? 'Confirm in your wallet…' : FREE_PHOENIX ? 'Pay it myself, ~0.0084 SOL' : 'Open my Phoenix account'}</button>}
          </div>
          {msg && <p className={`pnote${msg.bad ? ' bad' : ''}`}>{msg.t}</p>}
        </div>
      ) : (
        <div className="paper-ticket">
          <label className="fl"><span>Market</span>
            <select value={symbol} onChange={(e) => setSymbol(e.target.value)}>{markets.map((m) => <option key={m.symbol} value={m.symbol}>{m.symbol}-PERP · {price(m.mark)}</option>)}</select>
          </label>
          <label className="fl"><span>Size, $</span><input className="num" type="number" min={5} step={10} value={usd} onChange={(e) => setUsd(Number(e.target.value))} /></label>
          <div className="paper-sizes">{[2, 5, 10].map((v) => <button key={v} className={`chip${lev === v ? ' on' : ''}`} onClick={() => setLev(v)}>{v}×</button>)}</div>
          <p className="pnote">Margin {money(Math.ceil(margin * 100) / 100)} moves from your Phoenix balance into this position.{a.crossCollateral < margin && <> You have {money(Math.floor(a.crossCollateral * 100) / 100)} free: <a href="https://app.phoenix.trade" target="_blank" rel="noreferrer">deposit USDC on Phoenix</a> first.</>}</p>
          <div className="paper-go">
            <button className="btn gold" disabled={!open || !!busy || !mark || a.crossCollateral < margin} onClick={() => run('buy', () => post<Built>('/api/arena/real/order', { room: room.pda, wallet: wallet.pubkey, symbol, side: 'buy', usd, leverage: lev }))}>{busy === 'buy' ? 'Confirm in your wallet…' : `Long ${symbol}`}</button>
            <button className="btn" disabled={!open || !!busy || !mark || a.crossCollateral < margin} onClick={() => run('sell', () => post<Built>('/api/arena/real/order', { room: room.pda, wallet: wallet.pubkey, symbol, side: 'sell', usd, leverage: lev }))}>{busy === 'sell' ? 'Confirm in your wallet…' : `Short ${symbol}`}</button>
          </div>
          {!open && <p className="pnote">Trading opens when the room starts.</p>}
          {msg && <p className={`pnote${msg.bad ? ' bad' : ''}`}>{msg.t} {msg.sig && <a href={solscan(msg.sig)} target="_blank" rel="noreferrer">View transaction</a>}</p>}
        </div>
      )}
      {isolated.length > 0 && (
        <div className="paper-pos"><table className="pay big">
          <thead><tr><th>Position</th><th className="r">Size</th><th className="r hide-n">Entry</th><th className="r hide-n">Mark</th><th className="r">PnL</th><th /></tr></thead>
          <tbody>{isolated.map((p) => {
            const pnl = p.mark ? p.size * (p.mark - p.entry) : 0;
            return (
              <tr key={p.subaccount}>
                <td><span className={p.size > 0 ? 'up' : 'down'}>{p.size > 0 ? 'Long' : 'Short'}</span> {p.symbol}</td>
                <td className="r num">{money(Math.abs(p.size) * (p.mark || p.entry))}</td><td className="r num hide-n">{price(p.entry)}</td><td className="r num hide-n">{p.mark ? price(p.mark) : '—'}</td>
                <td className={`r num ${pnl >= 0 ? 'up' : 'down'}`}>{pnl >= 0 ? '+' : ''}{money(pnl)}</td>
                <td className="r"><button className="btn sm" disabled={!open || !!busy} onClick={() => run('close' + p.subaccount, () => post<Built>('/api/arena/real/close', { room: room.pda, wallet: wallet.pubkey, symbol: p.symbol, subaccount: p.subaccount }))}>{busy === 'close' + p.subaccount ? '…' : 'Close'}</button></td>
              </tr>
            );
          })}</tbody>
        </table></div>
      )}
    </div>
  );
}

import { useEffect, useState } from 'react';
import { useWallet, WALLETS, type WalletState } from './wallet';
import { money, post, short, usePoll } from './lib';
import { Lobby } from './Lobby';
import { RoomPage } from './Room';

function useHash() {
  const [h, setH] = useState(location.hash.slice(1) || '/');
  useEffect(() => {
    const f = () => { setH(location.hash.slice(1) || '/'); window.scrollTo(0, 0); };
    addEventListener('hashchange', f);
    return () => removeEventListener('hashchange', f);
  }, []);
  return h;
}

export default function App() {
  const route = useHash();
  const wallet = useWallet();
  const room = /^\/room\/([1-9A-HJ-NP-Za-km-z]{32,44})/.exec(route)?.[1];
  return (
    <div className="app">
      <header className="bar">
        <a href="#/" className="logo">Arena<span className="logo-net">devnet</span></a>
        <nav className="bar-nav">
          <a href="#/" className={!room ? 'on' : ''}>Lobby</a>
        </nav>
        <span className="grow" />
        <Cashier wallet={wallet} />
        <WalletButton wallet={wallet} />
      </header>
      {room ? <RoomPage wallet={wallet} pda={room} /> : <Lobby wallet={wallet} />}
    </div>
  );
}

/** test dollars: balance and the faucet */
function Cashier({ wallet }: { wallet: WalletState }) {
  const [bal, reload] = usePoll<{ usd: number }>(wallet.pubkey ? `/api/arena/balance/${wallet.pubkey}` : null, 15_000);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => { if (!msg) return; const t = setTimeout(() => setMsg(null), 5000); return () => clearTimeout(t); }, [msg]);
  if (!wallet.pubkey) return null;
  return (
    <div className="cashier">
      <span className="cashier-k">Balance</span>
      <b className="num">{bal ? money(bal.usd) : '…'}</b>
      <button className="btn ghost sm" disabled={busy} title="Test dollars on Solana devnet, for playing before real money" onClick={async () => {
        setBusy(true);
        try { await post('/api/arena/faucet', { wallet: wallet.pubkey }); setMsg('Added $100 of test dollars'); reload(); } catch (e) { setMsg((e as Error).message); }
        setBusy(false);
      }}>{busy ? 'Adding…' : 'Add $100'}</button>
      {msg && <span className="cashier-msg">{msg}</span>}
    </div>
  );
}

function WalletButton({ wallet }: { wallet: WalletState }) {
  const [open, setOpen] = useState(false);
  if (wallet.pubkey) {
    return (
      <div className="wsel">
        <button className="btn ghost" onClick={() => setOpen((x) => !x)}><span className="num">{short(wallet.pubkey)}</span></button>
        {open && <div className="wsel-menu"><button onClick={() => { navigator.clipboard?.writeText(wallet.pubkey!); setOpen(false); }}>Copy address</button><button onClick={() => { wallet.disconnect(); setOpen(false); }}>Disconnect</button></div>}
      </div>
    );
  }
  return (
    <div className="wsel">
      <button className="btn gold" onClick={() => setOpen((x) => !x)}>Connect wallet</button>
      {open && (
        <div className="wsel-menu">
          {WALLETS.map((w) => (
            <button key={w.id} onClick={() => { wallet.connect(w.id); setOpen(false); }}>
              <img src={w.icon} alt="" width={18} height={18} />{w.name}{!w.get() && <span className="faint"> · install</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

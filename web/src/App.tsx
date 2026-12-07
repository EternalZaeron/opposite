import { useEffect, useState } from 'react';
import { DEMO_WALLET, useWallet, WALLETS, type WalletState } from './wallet';
import { FREE_PHOENIX, freePhoenix, money, post, readToken, short, signIn, usePoll } from './lib';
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
        <a href="#/" className="logo" aria-label="Opposite lobby"><img src="/logo.svg" alt="Opposite" /><span className="logo-net">devnet</span></a>
        <span className="grow" />
        <Cashier wallet={wallet} />
        <WalletButton wallet={wallet} />
      </header>
      {room ? <RoomPage wallet={wallet} pda={room} /> : <Lobby wallet={wallet} />}
      <Welcome wallet={wallet} />
    </div>
  );
}

/** first visit with a wallet: sign in once (a message, not a transaction) and get a Phoenix account paid for by Opposite */
function Welcome({ wallet }: { wallet: WalletState }) {
  const w = wallet.pubkey;
  const seen = (x: string) => { try { return !!localStorage.getItem('arena.welcome.' + x); } catch { return false; } };
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<'ask' | 'sign' | 'phoenix' | 'done'>('ask');
  const [note, setNote] = useState<string | null>(null);
  useEffect(() => { setOpen(!!w && !readToken(w) && !seen(w)); setStep('ask'); setNote(null); }, [w]);
  if (!FREE_PHOENIX || !open || !w) return null;
  const close = () => { try { localStorage.setItem('arena.welcome.' + w, '1'); } catch { /* private mode */ } setOpen(false); };
  const go = async () => {
    setNote(null);
    try { setStep('sign'); await signIn(wallet); }
    catch (e) { setStep('ask'); setNote(/reject|cancel|denied/i.test((e as Error).message) ? 'You cancelled it in your wallet.' : (e as Error).message); return; }
    setStep('phoenix');
    try { const r = await freePhoenix(wallet); setNote(r.already ? 'This wallet already has a Phoenix account. You’re all set.' : 'Your Phoenix account is open. Deposit USDC on Phoenix when you want to play real-money perps rooms.'); }
    catch (e) { setNote(`You’re signed in. The Phoenix account wasn’t opened: ${(e as Error).message}`); }
    setStep('done');
  };
  return (
    <div className="modal-back" onClick={(e) => e.target === e.currentTarget && step !== 'sign' && step !== 'phoenix' && close()}>
      <div className="modal welcome">
        <div className="modal-h"><h2>Welcome to Opposite</h2></div>
        <div className="welcome-b">
          <p>Sign in with this wallet: one message to sign, not a transaction. Nothing is spent.</p>
          <p>We also open your Phoenix trading account, which real-money perps rooms use. Opposite pays its Solana rent, so it costs you nothing, and you don’t sign anything for it.</p>
          {note && <p className={step === 'done' ? 'welcome-ok' : 'ferr'}>{note}</p>}
        </div>
        <div className="modal-f">
          {step === 'done' ? <button className="btn gold" onClick={close}>Start playing</button> : <>
            <button className="btn ghost" disabled={step !== 'ask'} onClick={close}>Not now</button>
            <button className="btn gold" disabled={step !== 'ask'} onClick={go}>{step === 'sign' ? 'Sign the message in your wallet…' : step === 'phoenix' ? 'Opening your Phoenix account…' : 'Sign in'}</button>
          </>}
        </div>
      </div>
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
      <button className="btn ghost sm" disabled={busy} title="Test dollars on Solana devnet, for buy-ins in demo rooms" onClick={async () => {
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
        <button className="btn ghost" onClick={() => setOpen((x) => !x)} title={wallet.walletId === 'demo' ? 'A devnet wallet kept in this browser' : undefined}>{wallet.walletId === 'demo' && <span className="faint">Demo · </span>}<span className="num">{short(wallet.pubkey)}</span></button>
        {open && <div className="wsel-menu"><button onClick={() => { navigator.clipboard?.writeText(wallet.pubkey!); setOpen(false); }}>Copy address</button><button onClick={() => { wallet.disconnect(); setOpen(false); }}>Disconnect</button></div>}
      </div>
    );
  }
  return (
    <div className="wsel">
      <button className="btn gold" onClick={() => setOpen((x) => !x)}>Connect wallet</button>
      {open && (
        <div className="wsel-menu">
          <button onClick={() => { wallet.connect(DEMO_WALLET.id); setOpen(false); }} title="A devnet wallet made in this browser, with $100 of test dollars. Nothing to install.">
            <span className="wsel-demo" aria-hidden>◎</span>{DEMO_WALLET.name}
          </button>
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

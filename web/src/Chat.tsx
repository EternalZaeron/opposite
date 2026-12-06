import { useEffect, useRef, useState } from 'react';
import type { WalletState } from './wallet';
import { api, post, readToken, saveToken, short, signIn as walletSignIn, type Room } from './lib';

interface Msg { id: number; wallet: string; body: string; at_ms: number }

/** the room's table talk: anyone can read; to write, sign one plain message with the wallet (not a transaction) */
export function Chat({ room, wallet }: { room: Room; wallet: WalletState }) {
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const lastId = useRef(0);
  const pull = useRef<() => Promise<void>>(async () => {});

  useEffect(() => {
    const f = () => setToken(wallet.pubkey ? readToken(wallet.pubkey) : null);
    f(); addEventListener('arena-token', f);
    return () => removeEventListener('arena-token', f);
  }, [wallet.pubkey]);
  useEffect(() => {
    let live = true;
    lastId.current = 0;
    setMsgs([]);
    const go = async () => {
      try {
        const d = await api<{ messages: Msg[] }>(`/api/arena/chat/${room.pda}${lastId.current ? `?after=${lastId.current}` : ''}`);
        if (!live || !d.messages.length) return;
        lastId.current = d.messages[d.messages.length - 1].id;
        // two pulls can overlap (send + the interval): keep each message once
        setMsgs((m) => { const seen = new Set(m.map((x) => x.id)); return [...m, ...d.messages.filter((x) => !seen.has(x.id))].slice(-300); });
      } catch { /* next tick */ }
    };
    pull.current = go;
    go();
    const t = setInterval(go, 1500);
    return () => { live = false; clearInterval(t); };
  }, [room.pda]);
  useEffect(() => { const el = list.current; if (el && msgs[msgs.length - 1]?.wallet === wallet.pubkey) { el.scrollTop = el.scrollHeight; return; } if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 120) el.scrollTop = el.scrollHeight; }, [msgs]);

  const signIn = async () => {
    if (!wallet.pubkey) { wallet.connect(); return; }
    setBusy(true); setErr(null);
    try {
      setToken(await walletSignIn(wallet));
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  };
  const send = async () => {
    const body = text.trim();
    if (!body || !token || !wallet.pubkey) return;
    setErr(null);
    setText('');
    try { await post(`/api/arena/chat/${room.pda}`, { body }, { 'x-arena-token': token }); await pull.current(); }
    catch (e) { setText(body); const m = (e as Error).message; if (/Sign in/.test(m)) { saveToken(wallet.pubkey, null); setToken(null); } setErr(m); }
  };
  const players = new Set(room.players.map((p) => p.wallet));
  const alive = new Set(room.players.filter((p) => p.alive).map((p) => p.wallet));

  return (
    <div className="chat">
      <div className="chat-h"><b>Table chat</b><span className="faint num">{msgs.length || ''}</span></div>
      <div className="chat-list" ref={list}>
        {msgs.length === 0 && <div className="chat-empty">No messages yet.</div>}
        {msgs.map((m) => (
          <div key={m.id} className={`msg${m.wallet === wallet.pubkey ? ' mine' : ''}`}>
            <span className={`msg-who num${players.has(m.wallet) ? (alive.has(m.wallet) ? ' in' : ' out') : ''}`} title={players.has(m.wallet) ? (alive.has(m.wallet) ? 'Still in' : 'Out') : 'Watching'}>{short(m.wallet)}</span>
            <span className="msg-t">{new Date(m.at_ms).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false })}</span>
            <p>{m.body}</p>
          </div>
        ))}
      </div>
      {err && <div className="chat-err">{err}</div>}
      {token && wallet.pubkey ? (
        <form className="chat-in" onSubmit={(e) => { e.preventDefault(); send(); }}>
          <input value={text} maxLength={280} placeholder="Say something to the table" onChange={(e) => setText(e.target.value)} />
          <button className="btn gold sm" disabled={!text.trim()}>Send</button>
        </form>
      ) : (
        <div className="chat-in">
          <button className="btn ghost wide" disabled={busy} onClick={signIn}>{!wallet.pubkey ? 'Connect a wallet to chat' : busy ? 'Sign the message in your wallet…' : 'Sign in to chat'}</button>
        </div>
      )}
    </div>
  );
}

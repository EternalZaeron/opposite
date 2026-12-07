import { useCallback, useEffect, useRef, useState } from 'react';
import { VersionedTransaction } from '@solana/web3.js';
import type { WalletState } from './wallet';

export interface Score { points?: number; wallet: string; out: boolean; why?: string; pnl?: number; base?: number; pct?: number; trades?: number; pick?: { market: string; title: string | null; isYes: boolean; result?: 'won' | 'lost' | 'void' | 'pending'; usd?: number | null; price?: number | null; sig?: string | null; payout?: number | null } }
export type Status = 'open' | 'live' | 'ending' | 'settled' | 'cancelled' | 'void' | 'pending';
export interface Room {
  pda: string; title: string; /** the demo game: test players only, for watching */ demo?: boolean; mode: 'trading' | 'picks'; entry: number; maxPlayers: number; private: boolean;
  startTs: number; hostStart: boolean; paper: boolean; bankroll: number; format: 'knockout' | 'points'; realBets: boolean; markets: string[] | null; category: 'crypto' | 'sports' | 'live' | null; roundSecs: number; rounds: number; endTs: number; creator: string; status: Status;
  players: { wallet: string; claimed: boolean; alive: boolean; bot?: boolean }[]; pot: number; round: number; roundStart: number; roundEnd: number;
  results: { round: number; scores: Score[] }[]; live: Score[] | null; winners: string[]; amounts: number[]; payout: number[];
  settleDeadline: number | null; settleSig: string | null; resultsHash: string | null; myPick: { market: string; isYes: boolean; title: string; usd: number | null; price: number | null; sig: string | null } | null;
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(path, { ...init, headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) } });
  const text = await r.text();
  let j: any = {};
  try { j = text ? JSON.parse(text) : {}; } catch { throw new Error(`The server is not reachable (HTTP ${r.status}). Try again in a moment.`); }
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j as T;
}
export const post = <T,>(path: string, body: unknown, headers?: Record<string, string>) => api<T>(path, { method: 'POST', body: JSON.stringify(body), headers });

export function usePoll<T>(path: string | null, ms: number): [T | null, () => void, string | null] {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [n, setN] = useState(0);
  const reload = useCallback(() => setN((x) => x + 1), []);
  const shown = useRef<string | null>(path);
  useEffect(() => {
    if (!path) { setData(null); return; }
    let live = true;
    if (shown.current !== path) { shown.current = path; setData(null); setErr(null); } // a new path never shows the previous one's data (a reload keeps it)
    const go = () => api<T>(path).then((d) => { if (live) { setData(d); setErr(null); } }).catch((e) => live && setErr((e as Error).message));
    go();
    const t = setInterval(go, ms);
    return () => { live = false; clearInterval(t); };
  }, [path, ms, n]);
  return [data, reload, err];
}

export function useNow(ms = 1000) {
  const [n, setN] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setN(Date.now()), ms); return () => clearInterval(t); }, [ms]);
  return n / 1000;
}

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
export const toB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));

/** the server builds the transaction and pays its fee; the wallet signs it; the server broadcasts it to devnet */
export async function signAndSend(wallet: WalletState, path: string, body: Record<string, unknown>) {
  const prov = wallet.provider() as any;
  if (!prov || !wallet.pubkey) throw new Error('Connect a wallet first.');
  if (!prov.signTransaction) throw new Error('This wallet cannot sign transactions. Use Phantom, Solflare or Backpack.');
  const { tx, room } = await post<{ tx: string; room?: string }>(path, { ...body, wallet: wallet.pubkey });
  let signed: VersionedTransaction;
  try { signed = (await prov.signTransaction(VersionedTransaction.deserialize(b64(tx)))) as VersionedTransaction; } catch { throw new Error('Cancelled in the wallet.'); }
  const r = await post<{ signature: string }>('/api/arena/send', { tx: toB64(signed.serialize()), room: room ?? body.room });
  return { signature: r.signature, room };
}

export async function signText(wallet: WalletState, text: string) {
  const prov = wallet.provider() as any;
  if (!prov?.signMessage) throw new Error('This wallet cannot sign messages. Use Phantom, Solflare or Backpack.');
  const r = await prov.signMessage(new TextEncoder().encode(text), 'utf8');
  return toB64(r instanceof Uint8Array ? r : r.signature);
}

export const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
/** dollars: whole amounts without cents ($3,000), others with two ($12.50); decided after rounding, so 3999.999 is $4,000 */
export const money = (x: number): string => { const c = Math.round(x * 100) / 100; return c < 0 ? `-${money(-c)}` : `$${c.toLocaleString('en-US', { minimumFractionDigits: c % 1 ? 2 : 0, maximumFractionDigits: 2 })}`; };
export const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
export const clock = (secs: number) => {
  const s = Math.max(0, Math.floor(secs));
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), x = s % 60;
  if (d) return `${d}d ${h}h`;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
};
export const len = (secs: number) => (secs % 86400 === 0 ? `${secs / 86400} d` : secs % 3600 === 0 ? `${secs / 3600} h` : `${secs / 60} min`);
export const startLabel = (ts: number) => {
  const d = new Date(ts * 1000), today = new Date();
  const time = d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (d.toDateString() === today.toDateString()) return time;
  // within the week a short weekday keeps the label narrow enough for the lobby's start column
  return d.getTime() - today.getTime() < 6 * 86400_000 ? `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${time}` : `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
};
export const place = (i: number) => `${i + 1}${['st', 'nd', 'rd'][i] ?? 'th'}`;

/** the payout table as fractions of the pot, scaled down to the number of players when there are fewer of them */
export function payoutShares(r: Pick<Room, 'payout' | 'players'>, alive: number): number[] {
  if (!r.payout.length) return Array(Math.max(1, alive)).fill(1 / Math.max(1, alive));
  const n = Math.min(r.payout.length, Math.max(1, r.players.length));
  const sum = r.payout.slice(0, n).reduce((a, b) => a + b, 0);
  return r.payout.slice(0, n).map((b) => b / sum);
}
export const PAYOUTS = [
  { id: 'top3', name: 'Top 3', note: '50 / 30 / 20' },
  { id: 'winner', name: 'Winner takes all', note: '100' },
  { id: 'top5', name: 'Top 5', note: '40 / 25 / 15 / 12 / 8' },
  { id: 'even', name: 'Even split', note: 'among everyone left' },
] as const;

/** one signed message (not a transaction) gives a token for chat and paper orders; kept per wallet in this browser */
const TOKEN = (w: string) => `arena.chat.${w}`;
export const readToken = (w: string) => { try { return localStorage.getItem(TOKEN(w)); } catch { return null; } };
export const saveToken = (w: string, t: string | null) => { try { t ? localStorage.setItem(TOKEN(w), t) : localStorage.removeItem(TOKEN(w)); } catch { /* private mode */ } dispatchEvent(new Event('arena-token')); };
export async function signIn(wallet: WalletState): Promise<string> {
  if (!wallet.pubkey) throw new Error('Connect a wallet first.');
  const { message } = await post<{ message: string }>('/api/arena/chat-auth/message', { wallet: wallet.pubkey });
  const signature = await signText(wallet, message);
  const { token } = await post<{ token: string }>('/api/arena/chat-auth/verify', { wallet: wallet.pubkey, signature });
  saveToken(wallet.pubkey, token);
  return token;
}
/** free Phoenix accounts paid by Opposite's sponsor wallet: off for the devnet demo */
/** real-money rooms (Phoenix mainnet perps, Jupiter bets): hidden while the product is a devnet demo */
export const REAL_MODE = false;
export const FREE_PHOENIX = false;
/** open the player's Phoenix account with Opposite paying the rent; signs in first if needed */
export async function freePhoenix(wallet: WalletState): Promise<{ registered: boolean; already?: boolean }> {
  if (!wallet.pubkey) throw new Error('Connect a wallet first.');
  const token = readToken(wallet.pubkey) ?? await signIn(wallet);
  try { return await post('/api/arena/real/register-free', {}, { 'x-arena-token': token }); }
  catch (e) { if (/Sign in/.test((e as Error).message)) saveToken(wallet.pubkey, null); throw e; }
}

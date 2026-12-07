import { useCallback, useEffect, useState } from 'react';
import { Keypair, VersionedTransaction } from '@solana/web3.js';
import { ed25519 } from '@noble/curves/ed25519';

/** The subset of the injected Solana wallet API that Phantom, Solflare and Backpack all implement. */
export interface SolProvider {
  publicKey?: { toString(): string } | null;
  connect(opts?: { onlyIfTrusted?: boolean }): Promise<{ publicKey?: { toString(): string } } | void>;
  disconnect(): Promise<void>;
  signAndSendTransaction?(tx: unknown): Promise<{ signature: string | Uint8Array }>;
  signTransaction?(tx: unknown): Promise<unknown>;
  signMessage?(msg: Uint8Array, display?: string): Promise<{ signature: Uint8Array } | Uint8Array>;
  on?(ev: string, cb: (...a: unknown[]) => void): void;
}

export type WalletId = 'phantom' | 'solflare' | 'backpack' | 'demo';

export const WALLETS: { id: WalletId; name: string; icon: string; url: string; get: () => SolProvider | undefined }[] = [
  {
    id: 'phantom', name: 'Phantom', icon: '/wallets/phantom.png', url: 'https://phantom.com/download',
    get: () => { const w = window as any; const p = w.phantom?.solana ?? w.solana; return p?.isPhantom ? p : undefined; },
  },
  {
    id: 'solflare', name: 'Solflare', icon: '/wallets/solflare.png', url: 'https://solflare.com/download',
    get: () => { const w = window as any; return w.solflare?.isSolflare ? w.solflare : undefined; },
  },
  {
    id: 'backpack', name: 'Backpack', icon: '/wallets/backpack.png', url: 'https://backpack.app/download',
    get: () => { const w = window as any; return w.backpack?.isBackpack ? w.backpack : w.backpack?.solana; },
  },
];

/**
 * A demo wallet that lives in this browser: a devnet key kept in localStorage, so anyone can play without installing
 * a wallet. Only devnet test dollars ever sit on it (every transaction here is devnet, and the server pays the fees).
 */
const DEMO_KEY = 'opp.demoKey';
let demoKp: Keypair | null = null;
const demoKeypair = (): Keypair => {
  if (demoKp) return demoKp;
  try {
    const raw = localStorage.getItem(DEMO_KEY);
    if (raw) demoKp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(raw)));
  } catch { /* unreadable: make a new one */ }
  if (!demoKp) {
    demoKp = Keypair.generate();
    try { localStorage.setItem(DEMO_KEY, JSON.stringify(Array.from(demoKp.secretKey))); } catch { /* private mode: this tab only */ }
  }
  return demoKp;
};
const demoProvider: SolProvider = {
  get publicKey() { return demoKeypair().publicKey; },
  connect: async () => ({ publicKey: demoKeypair().publicKey }),
  disconnect: async () => {},
  signTransaction: async (tx: unknown) => { (tx as VersionedTransaction).sign([demoKeypair()]); return tx; },
  signMessage: async (msg: Uint8Array) => ({ signature: ed25519.sign(msg, demoKeypair().secretKey.slice(0, 32)) }),
};
export const DEMO_WALLET = { id: 'demo' as const, name: 'Play without a wallet', get: () => demoProvider };
const providerOf = (id: WalletId | null) => (id === 'demo' ? demoProvider : WALLETS.find((x) => x.id === id)?.get());

const KEY = 'opp.wallet';
const remembered = (): WalletId | null => { try { return localStorage.getItem(KEY) as WalletId | null; } catch { return null; } };
const remember = (id: WalletId | null) => { try { id ? localStorage.setItem(KEY, id) : localStorage.removeItem(KEY); } catch { /* private mode */ } };

export interface WalletState {
  pubkey: string | null;
  walletId: WalletId | null;
  /** true when at least one supported wallet is installed */
  available: boolean;
  connect: (id?: WalletId) => void;
  disconnect: () => void;
  provider: () => SolProvider | undefined;
}

const pk = (p: SolProvider, r?: { publicKey?: { toString(): string } } | void) =>
  (r && r.publicKey ? r.publicKey.toString() : p.publicKey?.toString()) ?? null;

export function useWallet(): WalletState {
  const [pubkey, setPubkey] = useState<string | null>(null);
  const [walletId, setWalletId] = useState<WalletId | null>(null);
  const available = WALLETS.some((w) => !!w.get());

  useEffect(() => {
    // silently reconnect the wallet used last time (no popup)
    const id = remembered() ?? 'phantom';
    const p = providerOf(id);
    if (!p) return;
    p.connect({ onlyIfTrusted: true }).then((r) => { const k = pk(p, r); if (k) { setPubkey(k); setWalletId(id); } }).catch(() => {});
  }, []);
  // follow account switches in whichever wallet is connected (not only the one remembered at page load):
  // otherwise orders are built for the old address while the wallet signs with the new one
  useEffect(() => {
    const p = providerOf(walletId) as (SolProvider & { off?: (e: string, f: (k: unknown) => void) => void; removeListener?: (e: string, f: (k: unknown) => void) => void }) | undefined;
    if (!p?.on) return;
    const onChange = (k: unknown) => setPubkey(k ? String(k) : null);
    p.on('accountChanged', onChange);
    return () => { (p.off ?? p.removeListener)?.call(p, 'accountChanged', onChange); };
  }, [walletId]);

  const connect = useCallback((id: WalletId = 'phantom') => {
    if (id === 'demo') {
      const k = demoKeypair().publicKey.toString();
      setPubkey(k); setWalletId('demo'); remember('demo');
      // first visit: start with test dollars so the lobby can be played straight away
      fetch(`/api/arena/balance/${k}`).then((r) => r.json()).then((b) => {
        if (!(b?.usd > 0)) return fetch('/api/arena/faucet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wallet: k }) });
      }).catch(() => {});
      return;
    }
    const w = WALLETS.find((x) => x.id === id)!;
    const p = w.get();
    if (!p) { window.open(w.url, '_blank', 'noopener'); return; }
    p.connect().then((r) => {
      const k = pk(p, r);
      if (k) { setPubkey(k); setWalletId(id); remember(id); }
    }).catch(() => {});
  }, []);

  const provider = useCallback(() => providerOf(walletId), [walletId]);
  const disconnect = useCallback(() => {
    provider()?.disconnect().catch(() => {}).finally(() => { setPubkey(null); setWalletId(null); remember(null); });
  }, [provider]);

  return { pubkey, walletId, available, connect, disconnect, provider };
}

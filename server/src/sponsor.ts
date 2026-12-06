/**
 * Free Phoenix accounts: Opposite's own mainnet wallet pays the Solana fee and rent (~0.0084 SOL) of a player's
 * Phoenix trading account. Phoenix's no-referral onboarding needs no signature from the player, only from the payer.
 * The key lives in .cache/sponsor.json (created on first use) and never leaves the server.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { generateKeyPairSync } from 'node:crypto';
import {
  createKeyPairSignerFromBytes, address, pipe, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash,
  appendTransactionMessageInstructions, compileTransaction, partiallySignTransaction, getBase64EncodedWireTransaction, AccountRole, type KeyPairSigner,
} from '@solana/kit';
import { rpc } from './mainnet.ts';
import { phoenixRegisterIxs, phoenixRegisterSend } from './phoenix.ts';

const FILE = new URL('../.cache/sponsor.json', import.meta.url);
/** the most one free account may cost the sponsor: rent plus fees, with room for a priority fee */
const MAX_SPEND = 10_000_000; // 0.01 SOL
let key: KeyPairSigner | null = null;

export async function sponsorKey() {
  if (key) return key;
  if (!existsSync(FILE)) {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const sk = privateKey.export({ format: 'der', type: 'pkcs8' }).subarray(-32);
    const pk = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    mkdirSync(new URL('../.cache/', import.meta.url), { recursive: true });
    writeFileSync(FILE, JSON.stringify([...sk, ...pk]), { mode: 0o600 });
  }
  key = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(FILE, 'utf8'))));
  return key;
}
export async function sponsorBalance() { return (await rpc<{ value: number }>('getBalance', [(await sponsorKey()).address, { commitment: 'confirmed' }])).value; }

const role = (k: { isSigner: boolean; isWritable: boolean }) =>
  k.isSigner ? (k.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : k.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY;

/** create `wallet`'s Phoenix account with the sponsor paying; simulated first so it can never cost more than MAX_SPEND */
export async function sponsorPhoenixAccount(wallet: string): Promise<string> {
  const s = await sponsorKey();
  const b = await phoenixRegisterIxs(wallet, s.address);
  const ixs = (b.instructions as { programId: string; keys: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: number[] }[]).map((i) => {
    for (const k of i.keys) if (k.isSigner && k.pubkey === wallet) throw new Error('Phoenix asked for the player to sign: not a free onboarding.');
    return { programAddress: address(i.programId), accounts: i.keys.map((k) => ({ address: address(k.pubkey), role: role(k) })), data: new Uint8Array(i.data) };
  });
  const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(s.address, m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: b.blockhash as any, lastValidBlockHeight: BigInt(b.lastValidBlockHeight) }, m),
    (m) => appendTransactionMessageInstructions(ixs as any, m));
  const tx = getBase64EncodedWireTransaction(await partiallySignTransaction([s.keyPair], compileTransaction(msg)));
  const before = await sponsorBalance();
  const sim: any = await rpc('simulateTransaction', [tx, { encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: 'base64', addresses: [s.address] } }]);
  const v = sim?.value;
  if (v?.err) throw new Error('Phoenix account creation would fail right now. Try again in a minute.');
  const spend = before - Number(v?.accounts?.[0]?.lamports ?? 0);
  if (!(spend > 0 && spend <= MAX_SPEND)) throw new Error('Free account creation is paused. You can create the account yourself for about 0.0084 SOL.');
  const r: any = await phoenixRegisterSend(wallet, tx, s.address);
  return String(r?.signature ?? r?.txSignature ?? '');
}

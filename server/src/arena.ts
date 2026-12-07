/**
 * Opposite Arena: survivor rooms. Players pay an entry into a room's on-chain vault (the arena program, devnet for
 * now); every round the weakest half is knocked out, and the last ones standing split the pot.
 *
 *  - Trading rooms score each round by the return of the player's own Phoenix perps, read from Phoenix's public
 *    per-wallet PnL (realized + unrealized, less fees and funding) over exactly the round's minutes. Anyone can
 *    recompute it. A player who made no trade in a round is out: sitting at zero is not a strategy.
 *  - Picks rooms: before each round every player picks one side of a Polymarket market that ends inside the round.
 *    A wrong pick (or none) is out; if the whole field would go out, everyone stays.
 *
 * The server holds the resolver key: it sponsors fees and rent (players need no SOL), co-signs entries into private
 * rooms after checking the password, and posts the winners once the room ends. It cannot send the pot anywhere but
 * to the room's own players, and past the deadline every player can take their entry back.
 */
import { phoenixFills as phoenixFillsFull, phoenixAccount, phoenixMarket, phoenixHedgeIxs, phoenixCloseIxs, phoenixRegisterIxs, phoenixRegisterSend } from './phoenix.ts';
import { rpc as mainnetRpc } from './mainnet.ts';
import { jupBuildOrder } from './jupiter.ts';
import { jupMarket, jupMarkets } from './jupcat.ts';
import { geoBlocked } from './geo.ts';
import { sponsorPhoenixAccount, sponsorBalance } from './sponsor.ts';
import { DatabaseSync } from 'node:sqlite';
import { createHash, createPublicKey, verify, scrypt, scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage } from 'node:http';
import {
  address, getAddressEncoder, getAddressDecoder, getProgramDerivedAddress, createKeyPairSignerFromBytes, createKeyPairSignerFromPrivateKeyBytes, generateKeyPairSigner, createSolanaRpc,
  pipe, createTransactionMessage, setTransactionMessageFeePayer, setTransactionMessageLifetimeUsingBlockhash, appendTransactionMessageInstructions,
  compileTransaction, partiallySignTransaction, getBase64EncodedWireTransaction, AccountRole, type Address, type KeyPairSigner,
} from '@solana/kit';
import { phoenixFills, pmLivePrice, pmMarket, pmMarkets, pmQuotes, pmHistory, pmPriceToBeat, type PmMarket } from './sources.ts';
/** a picks room's markets: any, or only one kind (live = sports games already being played) */
const catOk = (row: { pick_cat: string | null }, m: PmMarket) => !row.pick_cat || m.kinds.includes(row.pick_cat as PmMarket['kinds'][number]);
const CAT_NAME: Record<string, string> = { crypto: 'crypto', sports: 'sports', live: 'live sports' };

const DIR = fileURLToPath(new URL('../.cache/', import.meta.url));
mkdirSync(DIR, { recursive: true });
const RPC_URL = process.env.ARENA_RPC || 'https://api.devnet.solana.com';
const rpc = createSolanaRpc(RPC_URL);
export const ARENA_PROGRAM = address('3uLnc4HfwJyFuFw5cWSfGUVedHieFv3gfb55kxCRwKNG');
const TOKEN = address('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA = address('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const SYSTEM = address('11111111111111111111111111111111');
const DECIMALS = 6;
const addrEnc = getAddressEncoder(), dec = getAddressDecoder();
const enc = { encode: (a: Address) => new Uint8Array(addrEnc.encode(a)) };
const PHX = 'https://perp-api.phoenix.trade';

// ---------------- keys and the test dollar ----------------
let resolver: KeyPairSigner | null = null;
async function resolverKey() {
  if (!resolver) resolver = await createKeyPairSignerFromBytes(new Uint8Array(JSON.parse(readFileSync(DIR + 'resolver.json', 'utf8'))));
  return resolver;
}
interface Conf { mint?: string }
const CONF = DIR + 'arena.json';
const conf = (): Conf => (existsSync(CONF) ? JSON.parse(readFileSync(CONF, 'utf8')) : {});

/** the arena's test dollar (6 decimals, minted by the resolver for the faucet), created on first use */
let mintP: Promise<Address> | null = null;
export function arenaMint(): Promise<Address> {
  return (mintP ??= (async () => {
    const c = conf();
    if (c.mint) return address(c.mint);
    const r = await resolverKey();
    const m = await generateKeyPairSigner();
    const rent = BigInt(await rpc.getMinimumBalanceForRentExemption(82n).send());
    const create = u8s([0, 0, 0, 0], u64(rent), u64(82n), enc.encode(TOKEN)); // system: create account
    const init = u8s([20, DECIMALS], enc.encode(r.address), [0]); // token: initialize mint 2, no freeze authority
    await sendServer([
      ix(SYSTEM, [[r.address, AccountRole.WRITABLE_SIGNER], [m.address, AccountRole.WRITABLE_SIGNER]], create),
      ix(TOKEN, [[m.address, AccountRole.WRITABLE]], init),
    ], [m]);
    writeFileSync(CONF, JSON.stringify({ ...c, mint: m.address }));
    return m.address;
  })().catch((e) => { mintP = null; throw e; }));
}

// ---------------- encoding ----------------
const u8s = (...parts: ArrayLike<number>[]) => { const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0)); let o = 0; for (const p of parts) { out.set(p, o); o += p.length; } return out; };
const u64 = (n: bigint | number) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const i64 = (n: bigint | number) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const disc = (name: string) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
type Meta = [Address, AccountRole];
const ix = (programAddress: Address, accounts: Meta[], data: Uint8Array) => ({ programAddress, accounts: accounts.map(([a, role]) => ({ address: a, role })), data });

const pda = async (seeds: (string | Uint8Array)[], program: Address = ARENA_PROGRAM) => (await getProgramDerivedAddress({ programAddress: program, seeds })) [0];
export const roomPda = (creator: string, id: bigint) => pda(['room', enc.encode(address(creator)), u64(id)]);
const vaultPda = (room: Address) => pda(['vault', enc.encode(room)]);
const entryPda = (room: Address, player: string) => pda(['entry', enc.encode(room), enc.encode(address(player))]);
export const ataOf = async (owner: string) => pda([enc.encode(address(owner)), enc.encode(TOKEN), enc.encode(await arenaMint())], ATA);

// ---------------- transactions ----------------
async function blockhash() { return (await rpc.getLatestBlockhash({ commitment: 'confirmed' }).send()).value; }

/** a test player takes a seat: a fresh server key, given the entry in test dollars. In paper rooms it trades at random (botsTrade). */
async function addBot(row: RoomRow, fixed?: KeyPairSigner) {
  const bot = fixed ?? await generateKeyPairSigner();
  db.prepare('INSERT INTO bots (room, wallet) VALUES (?, ?)').run(row.pda, bot.address);
  try {
    const r = await resolverKey(), mint = await arenaMint(), ata = await ataOf(bot.address);
    await sendServer([
      ix(ATA, [[r.address, AccountRole.WRITABLE_SIGNER], [ata, AccountRole.WRITABLE], [bot.address, AccountRole.READONLY], [mint, AccountRole.READONLY], [SYSTEM, AccountRole.READONLY], [TOKEN, AccountRole.READONLY]], new Uint8Array([1])),
      ix(TOKEN, [[mint, AccountRole.WRITABLE], [ata, AccountRole.WRITABLE], [r.address, AccountRole.READONLY_SIGNER]], u8s([7], u64(BigInt(Math.round(row.entry * 10 ** DECIMALS))))),
    ]);
    const roomA = address(row.pda), vault = await vaultPda(roomA), entry = await entryPda(roomA, bot.address);
    const sig = await sendServer([ix(ARENA_PROGRAM, [
      [r.address, AccountRole.WRITABLE_SIGNER], [bot.address, AccountRole.READONLY_SIGNER], [roomA, AccountRole.WRITABLE], [vault, AccountRole.WRITABLE], [ata, AccountRole.WRITABLE],
      [entry, AccountRole.WRITABLE], [row.private ? r.address : ARENA_PROGRAM, row.private ? AccountRole.READONLY_SIGNER : AccountRole.READONLY], [TOKEN, AccountRole.READONLY], [SYSTEM, AccountRole.READONLY],
    ], disc('join'))], [bot]);
    liveCache.clear();
    return { signature: sig, wallet: bot.address };
  } catch (e) { db.prepare('DELETE FROM bots WHERE room = ? AND wallet = ?').run(row.pda, bot.address); throw e; }
}

/**
 * House rooms, so there is always a game about to start: when someone opens the lobby and no house room of a kind is
 * waiting, one is created on its round grid, `lead` seconds or more away. A house room whose only player is one person
 * gets a test player just before the start, so one visitor can play a whole game (the test player trades at random and ranks where it finishes).
 */
interface HouseRoom { format?: 'points'; key: string; title: string; mode: 0 | 1; category: string | null; roundSecs: number; rounds: number; entry: number; seats: number; payout: number[]; bankroll: number; markets?: string[]; lead: number }
const HOUSE: HouseRoom[] = [
  // the quick games: a whole game in about 20 minutes, winner takes all
  { key: 'perps', title: 'Quick perps · 3 × 5 min', mode: 0, category: null, roundSecs: 300, rounds: 3, entry: 10, seats: 12, payout: [10000], bankroll: 10_000, lead: 240 },
  { key: 'picks', title: 'Crypto up or down · 3 × 5 min', mode: 1, category: 'crypto', roundSecs: 300, rounds: 3, entry: 10, seats: 12, payout: [10000], bankroll: 10_000, lead: 240 },
  // longer rooms, so the lobby shows what else a room can be
  { key: 'scalp15', format: 'points', title: 'Crypto 15-minute scalps · points · 4 × 15 min', mode: 1, category: 'crypto', roundSecs: 900, rounds: 4, entry: 25, seats: 16, payout: [5000, 3000, 2000], bankroll: 1_000, lead: 10800 },
  { key: 'live', title: 'Live sports · 2 × 1 hour', mode: 1, category: 'live', roundSecs: 3600, rounds: 2, entry: 10, seats: 20, payout: [5000, 3000, 2000], bankroll: 10_000, lead: 10800 },
  { key: 'sports', title: 'Sports league · 3 × 1 day', mode: 1, category: 'sports', roundSecs: 86400, rounds: 3, entry: 50, seats: 32, payout: [4000, 2500, 1500, 1200, 800], bankroll: 100_000, lead: 86400 },
  { key: 'btcsol', format: 'points', title: 'BTC & SOL perps · points · 3 × 1 hour', mode: 0, category: null, roundSecs: 3600, rounds: 3, entry: 20, seats: 12, payout: [5000, 3000, 2000], bankroll: 10_000, markets: ['BTC', 'SOL'], lead: 21600 },
  { key: 'whale', title: 'High roller perps · 5 × 4 hours', mode: 0, category: null, roundSecs: 14400, rounds: 5, entry: 100, seats: 9, payout: [5000, 3000, 2000], bankroll: 1_000_000, lead: 43200 },
  { key: 'micro', title: 'Micro perps · $25 bankroll · 3 × 30 min', mode: 0, category: null, roundSecs: 1800, rounds: 3, entry: 5, seats: 10, payout: [], bankroll: 25, lead: 21600 },
];
let houseBusy = false, houseAt = 0;
async function ensureHouse() {
  if (houseBusy || Date.now() - houseAt < 60_000) return;
  houseBusy = true; houseAt = Date.now();
  let failed = false;
  try {
    const r = await resolverKey();
    for (const h of HOUSE) {
      const waiting = db.prepare('SELECT COUNT(*) n FROM rooms WHERE creator = ? AND title = ? AND start_ts > ? AND settle_sig IS NULL').get(r.address, h.title, now() + 60) as { n: number };
      if (waiting.n > 0) continue;
      const { roundSecs, rounds, entry, seats: maxPlayers, payout } = h;
      // start on the round grid (the 15-minute and hourly windows line up with the rounds), at least `lead` away
      const grid = Math.min(roundSecs, 3600);
      const startTs = Math.ceil((now() + h.lead) / grid) * grid, endTs = startTs + rounds * roundSecs;
      const id = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
      const roomA = await roomPda(r.address, id), mint = await arenaMint();
      const args = u8s(u64(id), u64(BigInt(Math.round(entry * 10 ** DECIMALS))), u16(maxPlayers), [h.mode, 0], i64(startTs), i64(endTs), i64(h.mode === 1 ? 86400 : 3600), u32(payout.length), ...payout.map(u16));
      db.prepare(`INSERT OR REPLACE INTO rooms (pda, id, creator, title, mode, entry, max_players, private, pass, start_ts, round_secs, rounds, end_ts, created_ms, host_start, paper, real_bets, markets, unlisted, pick_cat)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, 0, ?, 0, ?, 0, ?)`).run(roomA, id.toString(), r.address, h.title, h.mode, entry, maxPlayers, startTs, roundSecs, rounds, endTs, Date.now(), 1, h.markets ? JSON.stringify(h.markets) : null, h.category);
      db.prepare('UPDATE rooms SET bankroll = ?, format = ? WHERE pda = ?').run(h.bankroll, h.format ?? null, roomA);
      try {
        await sendServer([ix(ARENA_PROGRAM, [
          [r.address, AccountRole.WRITABLE_SIGNER], [r.address, AccountRole.READONLY_SIGNER], [mint, AccountRole.READONLY], [roomA, AccountRole.WRITABLE],
          [await vaultPda(roomA), AccountRole.WRITABLE], [TOKEN, AccountRole.READONLY], [SYSTEM, AccountRole.READONLY],
        ], u8s(disc('create_room'), args))]);
      } catch (e) { db.prepare('DELETE FROM rooms WHERE pda = ?').run(roomA); console.warn('house room', h.key, (e as Error).message); failed = true; }
    }
  } finally { houseBusy = false; if (failed) houseAt = Date.now() - 50_000; } // a failed room is tried again in about 10 s
}

/** a transaction paid by the resolver and signed by it (and `extra`); the players named as signers sign it in their wallet */
async function build(ixs: ReturnType<typeof ix>[], extra: KeyPairSigner[] = []) {
  const r = await resolverKey();
  const bh = await blockhash();
  const msg = pipe(createTransactionMessage({ version: 0 }), (m) => setTransactionMessageFeePayer(r.address, m), (m) => setTransactionMessageLifetimeUsingBlockhash(bh, m), (m) => appendTransactionMessageInstructions(ixs as any, m));
  const tx = await partiallySignTransaction([r.keyPair, ...extra.map((s) => s.keyPair)], compileTransaction(msg));
  return getBase64EncodedWireTransaction(tx);
}
async function sendServer(ixs: ReturnType<typeof ix>[], extra: KeyPairSigner[] = []) {
  // devnet sometimes hands out a blockhash its other nodes don't know yet: build once more with a fresh one
  try { return await sendRaw(await build(ixs, extra)); } catch (e) {
    if (!/blockhash not found/i.test((e as Error).message)) throw e;
    await new Promise((f) => setTimeout(f, 1500));
    return sendRaw(await build(ixs, extra));
  }
}

/** broadcast a fully signed transaction and wait until it is confirmed */
export async function sendRaw(b64: string): Promise<string> {
  const sig = await rawRpc<string>('sendTransaction', [b64, { encoding: 'base64', preflightCommitment: 'confirmed' }]);
  for (let i = 0; i < 40; i++) {
    await new Promise((s) => setTimeout(s, 1500));
    const st = (await rawRpc<any>('getSignatureStatuses', [[sig]])).value?.[0];
    if (st?.err) throw new Error(`Transaction failed: ${JSON.stringify(st.err)}`);
    if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') return sig;
  }
  throw new Error(`Not confirmed in time: ${sig}`);
}
async function rawRpc<T>(method: string, params: unknown[]): Promise<T> {
  for (let a = 0; a < 5; a++) {
    const r = await fetch(RPC_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(30_000) });
    if (r.status === 429) { await new Promise((s) => setTimeout(s, 1500 * (a + 1))); continue; }
    const j: any = await r.json();
    if (j.error) {
      const logs: string[] = j.error.data?.logs ?? [];
      const m = logs.map((l) => /Error Message: (.*)$/.exec(l)?.[1]).find(Boolean);
      throw new Error(m ? m.replace(/\.$/, '') + '.' : j.error.message);
    }
    return j.result as T;
  }
  throw new Error('The Solana devnet node is busy: try again in a few seconds.');
}

// ---------------- the room and its players on-chain ----------------
export interface ChainRoom {
  creator: string; mint: string; id: bigint; entryFee: number; maxPlayers: number; players: number; mode: number; private: boolean;
  startTs: number; endTs: number; settleDeadline: number; settled: boolean; cancelled: boolean; payout: number[]; winners: string[]; amounts: number[];
}
function parseRoom(d: Buffer): ChainRoom {
  let o = 8;
  const key = () => { const k = dec.decode(d.subarray(o, o + 32)); o += 32; return k as string; };
  const creator = key(), mint = key();
  const id = d.readBigUInt64LE(o); o += 8;
  const entryFee = Number(d.readBigUInt64LE(o)) / 10 ** DECIMALS; o += 8;
  const maxPlayers = d.readUInt16LE(o); o += 2;
  const players = d.readUInt16LE(o); o += 2;
  const mode = d[o++], priv = d[o++] === 1;
  const startTs = Number(d.readBigInt64LE(o)); o += 8;
  const endTs = Number(d.readBigInt64LE(o)); o += 8;
  const settleDeadline = Number(d.readBigInt64LE(o)); o += 8;
  const settled = d[o++] === 1, cancelled = d[o++] === 1;
  const np = d.readUInt32LE(o); o += 4;
  const payout: number[] = [];
  for (let i = 0; i < np; i++) { payout.push(d.readUInt16LE(o)); o += 2; }
  const n = d.readUInt32LE(o); o += 4;
  const winners: string[] = [];
  for (let i = 0; i < n; i++) winners.push(key());
  const na = d.readUInt32LE(o); o += 4;
  const amounts: number[] = [];
  for (let i = 0; i < na; i++) { amounts.push(Number(d.readBigUInt64LE(o)) / 10 ** DECIMALS); o += 8; }
  return { creator, mint, id, entryFee, maxPlayers, players, mode, private: priv, startTs, endTs, settleDeadline, settled, cancelled, payout, winners, amounts };
}
const chainCache = new Map<string, { at: number; v: { room: ChainRoom | null; entries: { player: string; claimed: boolean }[] } }>();
export async function chainState(room: string, maxAgeMs = 10_000) {
  const hit = chainCache.get(room);
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.v;
  const acc: any = await rawRpc('getAccountInfo', [room, { encoding: 'base64', commitment: 'confirmed' }]);
  const data = acc.value ? Buffer.from(acc.value.data[0], 'base64') : null;
  let entries: { player: string; claimed: boolean }[] = [];
  if (data) {
    const list: any[] = await rawRpc('getProgramAccounts', [ARENA_PROGRAM, { encoding: 'base64', commitment: 'confirmed', filters: [{ dataSize: 8 + 32 + 32 + 1 + 32 + 1 }, { memcmp: { offset: 8, bytes: room } }] }]);
    entries = list.map((x) => { const d = Buffer.from(x.account.data[0], 'base64'); return { player: dec.decode(d.subarray(40, 72)) as string, claimed: d[72] === 1 }; });
  }
  const v = { room: data ? parseRoom(data) : null, entries };
  chainCache.set(room, { at: Date.now(), v });
  return v;
}

// ---------------- what the server keeps ----------------
const db = new DatabaseSync(DIR + 'arena.db');
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS rooms (
  pda TEXT PRIMARY KEY, id TEXT NOT NULL, creator TEXT NOT NULL, title TEXT NOT NULL, mode INTEGER NOT NULL, entry REAL NOT NULL,
  max_players INTEGER NOT NULL, private INTEGER NOT NULL, pass TEXT, start_ts INTEGER NOT NULL, round_secs INTEGER NOT NULL,
  rounds INTEGER NOT NULL, end_ts INTEGER NOT NULL, created_ms INTEGER NOT NULL, settle_sig TEXT, results_hash TEXT
);
CREATE TABLE IF NOT EXISTS rounds (room TEXT NOT NULL, round INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (room, round));
CREATE TABLE IF NOT EXISTS equity (room TEXT NOT NULL, round INTEGER NOT NULL, wallet TEXT NOT NULL, start REAL, peak REAL NOT NULL, PRIMARY KEY (room, round, wallet));
CREATE TABLE IF NOT EXISTS picks (room TEXT NOT NULL, round INTEGER NOT NULL, wallet TEXT NOT NULL, market TEXT NOT NULL, is_yes INTEGER NOT NULL, title TEXT, at_ms INTEGER NOT NULL, PRIMARY KEY (room, round, wallet));
CREATE TABLE IF NOT EXISTS faucet (wallet TEXT PRIMARY KEY, at_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS chat (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, wallet TEXT NOT NULL, body TEXT NOT NULL, at_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS chat_by_room ON chat (room, id);
CREATE TABLE IF NOT EXISTS chat_nonces (wallet TEXT PRIMARY KEY, message TEXT NOT NULL, expires_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS chat_sessions (token TEXT PRIMARY KEY, wallet TEXT NOT NULL, expires_ms INTEGER NOT NULL);
`);
try { db.exec('ALTER TABLE rooms ADD COLUMN host_start INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
try { db.exec('ALTER TABLE rooms ADD COLUMN paper INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
try { db.exec('ALTER TABLE equity ADD COLUMN end_eq REAL'); } catch { /* already there */ }
try { db.exec('ALTER TABLE rooms ADD COLUMN real_bets INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
try { db.exec('ALTER TABLE rooms ADD COLUMN markets TEXT'); } catch { /* already there */ }
db.exec(`CREATE TABLE IF NOT EXISTS paper_orders (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, wallet TEXT NOT NULL, symbol TEXT NOT NULL, side TEXT NOT NULL, usd REAL NOT NULL, lev REAL NOT NULL, price REAL NOT NULL, tp REAL, sl REAL, sig TEXT, created_ms INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS paper_tpsl (room TEXT NOT NULL, wallet TEXT NOT NULL, symbol TEXT NOT NULL, tp REAL, sl REAL, PRIMARY KEY (room, wallet, symbol));
CREATE TABLE IF NOT EXISTS paper_pending (nonce TEXT PRIMARY KEY, room TEXT NOT NULL, wallet TEXT NOT NULL, json TEXT NOT NULL, expires_ms INTEGER NOT NULL);`);
try { db.exec('ALTER TABLE picks ADD COLUMN bet_sig TEXT'); } catch { /* already there */ }
try { db.exec('ALTER TABLE picks ADD COLUMN usd REAL'); } catch { /* already there */ }
try { db.exec('ALTER TABLE picks ADD COLUMN price REAL'); } catch { /* already there */ }
db.exec('CREATE TABLE IF NOT EXISTS real_builds (id TEXT PRIMARY KEY, room TEXT NOT NULL, wallet TEXT NOT NULL, datas TEXT NOT NULL, expires_ms INTEGER NOT NULL)');
db.exec('CREATE TABLE IF NOT EXISTS bots (room TEXT NOT NULL, wallet TEXT NOT NULL, PRIMARY KEY (room, wallet))');
try { db.exec('ALTER TABLE rooms ADD COLUMN bankroll REAL'); } catch { /* already there */ }
db.exec('CREATE TABLE IF NOT EXISTS pred_meta (symbol TEXT PRIMARY KEY, market TEXT NOT NULL, outcome INTEGER NOT NULL, token TEXT NOT NULL, event TEXT, title TEXT, label TEXT, close_ms INTEGER NOT NULL, last REAL)');
db.exec('CREATE TABLE IF NOT EXISTS sponsored (wallet TEXT PRIMARY KEY, ip TEXT NOT NULL, at_ms INTEGER NOT NULL, sig TEXT)');
db.exec('CREATE TABLE IF NOT EXISTS bet_builds (sig TEXT, order_key TEXT PRIMARY KEY, room TEXT NOT NULL, wallet TEXT NOT NULL, round INTEGER NOT NULL, market TEXT NOT NULL, is_yes INTEGER NOT NULL, usd REAL NOT NULL, title TEXT, at_ms INTEGER NOT NULL)');
db.exec(`
CREATE TABLE IF NOT EXISTS paper_cash (room TEXT NOT NULL, wallet TEXT NOT NULL, cash REAL NOT NULL, PRIMARY KEY (room, wallet));
CREATE TABLE IF NOT EXISTS paper_pos (room TEXT NOT NULL, wallet TEXT NOT NULL, symbol TEXT NOT NULL, size REAL NOT NULL, entry REAL NOT NULL, PRIMARY KEY (room, wallet, symbol));
CREATE TABLE IF NOT EXISTS paper_fills (id INTEGER PRIMARY KEY AUTOINCREMENT, room TEXT NOT NULL, wallet TEXT NOT NULL, round INTEGER NOT NULL, symbol TEXT NOT NULL, size REAL NOT NULL, price REAL NOT NULL, fee REAL NOT NULL, at_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS paper_fills_by ON paper_fills (room, wallet, round);
CREATE TABLE IF NOT EXISTS real_orders (signature TEXT PRIMARY KEY, room TEXT NOT NULL, wallet TEXT NOT NULL, round INTEGER NOT NULL, at_ms INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS real_orders_by ON real_orders (room, wallet);
CREATE TABLE IF NOT EXISTS round_marks (room TEXT NOT NULL, k INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (room, k));
`);
// added columns go after the tables exist, so a fresh database gets them too
try { db.exec('ALTER TABLE paper_pos ADD COLUMN lev REAL NOT NULL DEFAULT 10'); } catch { /* already there */ }
try { db.exec("ALTER TABLE paper_fills ADD COLUMN kind TEXT NOT NULL DEFAULT 'order'"); } catch { /* already there */ }
try { db.exec('ALTER TABLE paper_fills ADD COLUMN sig TEXT'); } catch { /* already there */ }
try { db.exec('ALTER TABLE picks ADD COLUMN salt TEXT'); } catch { /* already there */ }
try { db.exec('ALTER TABLE rooms ADD COLUMN unlisted INTEGER NOT NULL DEFAULT 0'); } catch { /* already there */ }
try { db.exec('ALTER TABLE rooms ADD COLUMN pick_cat TEXT'); } catch { /* already there */ }
// 'points': nobody is knocked out, every round gives points by place (null: the knockout format)
try { db.exec('ALTER TABLE rooms ADD COLUMN format TEXT'); } catch { /* already there */ }
db.exec('CREATE TABLE IF NOT EXISTS pick_keys (room TEXT NOT NULL, wallet TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (room, wallet))');
interface RoomRow { format: string | null; bankroll: number | null; pick_cat: string | null; markets: string | null; real_bets: number; paper: number; host_start: number; pda: string; id: string; creator: string; title: string; mode: number; entry: number; max_players: number; private: number; pass: string | null; start_ts: number; round_secs: number; rounds: number; end_ts: number; created_ms: number; settle_sig: string | null; results_hash: string | null }
/** real-money rooms (Phoenix perps on mainnet, Jupiter bets): off unless REAL_MODE=1 */
const REAL_MODE = process.env.REAL_MODE === '1';
const roomRow = (pda: string) => db.prepare('SELECT * FROM rooms WHERE pda = ?').get(pda) as RoomRow | undefined;

const hashPass = (p: string) => { const salt = randomBytes(12).toString('hex'); return `${salt}:${scryptSync(p, salt, 32).toString('hex')}`; };
/** checked off the main thread, so password guesses can't stall the server */
const passOk = (p: string, stored: string) => new Promise<boolean>((res) => { const [salt, h] = stored.split(':'); scrypt(p, salt, 32, (e, x) => res(!e && timingSafeEqual(x, Buffer.from(h, 'hex')))); });

// ---------------- rate limits (per IP or wallet, in memory) ----------------
const hits = new Map<string, number[]>();
/** true when `key` has been seen `n` times within `ms`; counts this call */
function limited(key: string, n: number, ms: number) {
  const t = Date.now(), a = (hits.get(key) ?? []).filter((x) => t - x < ms);
  a.push(t); hits.set(key, a);
  if (hits.size > 50_000) for (const [k, v] of hits) if (!v.length || t - v[v.length - 1] > 3_600_000) hits.delete(k);
  return a.length > n;
}
/** the visitor's address: Cloudflare's header first (the site is behind Cloudflare), then the proxy's */
const ipOf = (req: { headers: Record<string, string | string[] | undefined>; socket: { remoteAddress?: string } }) =>
  String(req.headers['cf-connecting-ip'] ?? String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1) ?? req.socket.remoteAddress ?? '').trim() || String(req.socket.remoteAddress ?? '');

// ---------------- scoring ----------------
export interface Score { points?: number; failed?: boolean; wallet: string; out: boolean; why?: string; pnl?: number; base?: number; pct?: number; trades?: number; pick?: { market: string; title: string | null; isYes: boolean; result?: 'won' | 'lost' | 'void' | 'pending'; usd?: number | null; price?: number | null; sig?: string | null; payout?: number | null; salt?: string | null } }

/** Phoenix times can come as seconds, milliseconds or ISO strings */
const secs = (v: unknown) => { const n = typeof v === 'string' && !/^\d+$/.test(v) ? Date.parse(v) / 1000 : Number(v); return n > 1e11 ? n / 1000 : n; };
/** a wallet's Phoenix net PnL (realized + unrealized − fees − funding) at the end of the last minute before `t` */
async function netAt(wallet: string, t0: number, t1: number) {
  const r = await fetch(`${PHX}/v1/users/${wallet}/pnl?resolution=1m&startTime=${(t0 - 180) * 1000}&endTime=${t1 * 1000}`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`Phoenix PnL ${r.status}`);
  const rows: any[] = ((await r.json()) as any[]).map((x) => ({ ...x, endTime: secs(x.endTime) }));
  const net = (x: any) => Number(x.cumulativePnl) + Number(x.unrealizedPnl) - Number(x.cumulativeFundingPayment) - Number(x.cumulativeTakerFee) - Number(x.cumulativeMakerFee);
  const before = rows.filter((x) => x.endTime < t0).at(-1), last = rows.filter((x) => x.endTime <= t1).at(-1);
  // no row before the round: the wallet had no history yet, so it started from zero
  const a = before ? net(before) : 0;
  return { start: a, end: last ? net(last) : a };
}
/** what the wallet has on Phoenix right now: collateral plus open positions' result, across its subaccounts */
async function equityNow(wallet: string): Promise<number> {
  const r = await fetch(`${PHX}/v1/trader/state/${wallet}`, { signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`Phoenix trader state ${r.status}`); // not a zero: a failed read must not become the round's start
  const s: any = await r.json();
  return (s.snapshot?.subaccounts ?? []).reduce((t: number, sa: any) => t + (Number(sa.margin?.effectiveCollateral?.ui) || 0), 0);
}

/** Phoenix prices at a round boundary k (the start of round k), kept so a round is valued at exactly its own start and end */
function boundaryMarks(room: string, k: number): Map<string, number> | null {
  const r = db.prepare('SELECT json FROM round_marks WHERE room = ? AND k = ?').get(room, k) as { json: string } | undefined;
  return r ? new Map(Object.entries(JSON.parse(r.json) as Record<string, number>)) : null;
}
/** what a wallet's Opposite trades in this room are worth at time T: realised result less fees, plus open positions at `marks` */
function valueAt(fills: RealFill[], T: number, marks: Map<string, number>) {
  const pos = new Map<string, { size: number; entry: number }>();
  let v = 0;
  for (const f of fills) {
    if (f.t > T * 1000) break;
    const d = f.side === 'buy' ? f.size : -f.size;
    const p = pos.get(f.symbol) ?? { size: 0, entry: f.price };
    v -= f.fee;
    if (p.size !== 0 && Math.sign(d) !== Math.sign(p.size)) {
      const closed = Math.min(Math.abs(d), Math.abs(p.size)) * Math.sign(p.size);
      v += closed * (f.price - p.entry);
      const size = p.size + d;
      pos.set(f.symbol, { size, entry: Math.sign(size) !== Math.sign(p.size) ? f.price : p.entry });
    } else {
      const size = p.size + d;
      pos.set(f.symbol, { size, entry: p.size === 0 ? f.price : (p.size * p.entry + d * f.price) / size });
    }
  }
  for (const [sym, p] of pos) if (Math.abs(p.size) > 1e-12) v += p.size * ((marks.get(sym) ?? p.entry) - p.entry);
  return v;
}
type RealFill = Awaited<ReturnType<typeof phoenixFillsFull>>[number];
/** only trades sent through Opposite for this room count: Phoenix's fills are matched to the transactions we broadcast */
async function scoreTrading(room: RoomRow, round: number, alive: string[], t1: number): Promise<Score[]> {
  const t0 = room.start_ts + round * room.round_secs;
  const m0 = boundaryMarks(room.pda, round) ?? await paperMarks();
  const m1 = (t1 >= t0 + room.round_secs ? boundaryMarks(room.pda, round + 1) : null) ?? await paperMarks();
  return Promise.all(alive.map(async (w) => {
    try {
      const ours = new Set((db.prepare('SELECT signature FROM real_orders WHERE room = ? AND wallet = ?').all(room.pda, w) as { signature: string }[]).map((x) => x.signature));
      const fills = ours.size ? (await phoenixFillsFull(w)).filter((f) => ours.has(f.signature)).sort((a, b) => a.t - b.t) : [];
      const trades = fills.filter((f) => f.t > t0 * 1000 && f.t <= t1 * 1000).length;
      const e = db.prepare('SELECT start, peak FROM equity WHERE room = ? AND round = ? AND wallet = ?').get(room.pda, round, w) as { start: number | null; peak: number } | undefined;
      // the base is the most the Phoenix account held during the round, so money added after the start can't inflate the return
      const base = Math.max(e?.peak ?? 0, e?.start ?? 0);
      const pnl = valueAt(fills, t1, m1) - valueAt(fills, t0, m0);
      return { wallet: w, out: false, pnl, base, pct: (pnl / Math.max(base, 1)) * 100, trades };
    } catch { return { wallet: w, out: false, pnl: 0, base: 0, pct: 0, trades: 0, why: 'Phoenix did not answer', failed: true }; }
  }));
}

/** the bottom half is out; no trade in the round is out first. Keeps at least one. */
function cutTrading(s: Score[]): Score[] {
  if (s.length <= 1) return s;
  if (s.every((x) => !x.trades)) return s.map((x) => ({ ...x, why: 'Nobody traded: everyone stays' }));
  const ranked = [...s].sort((a, b) => (b.trades ? 1 : 0) - (a.trades ? 1 : 0) || (b.pct ?? 0) - (a.pct ?? 0) || (b.pnl ?? 0) - (a.pnl ?? 0) || (a.wallet < b.wallet ? -1 : 1));
  const cut = Math.max(Math.floor(s.length / 2), ranked.filter((x) => !x.trades).length);
  const outSet = new Set(ranked.slice(Math.max(1, s.length - cut)).map((x) => x.wallet));
  return s.map((x) => (outSet.has(x.wallet) ? { ...x, out: true, why: x.trades ? 'Bottom half this round' : 'No trade this round' } : x));
}

/** the points format: nobody is out; a trader gets a point for every player they beat this round, no trade gets none */
function pointsRound(s: Score[]): Score[] {
  const ranked = [...s].sort((a, b) => (b.trades ? 1 : 0) - (a.trades ? 1 : 0) || (b.pct ?? 0) - (a.pct ?? 0) || (b.pnl ?? 0) - (a.pnl ?? 0) || (a.wallet < b.wallet ? -1 : 1));
  return s.map((x) => {
    const points = x.trades ? s.length - 1 - ranked.findIndex((y) => y.wallet === x.wallet) : 0;
    return { ...x, out: false, points, why: x.trades ? undefined : 'No trade: no points' };
  });
}
const cutFor = (room: RoomRow, s: Score[]) => (room.format === 'points' ? pointsRound(s) : cutTrading(s));

const resCache = new Map<string, { at: number; v: { resolved: boolean; yesPays?: number } }>();
async function resolution(marketId: string) {
  const hit = resCache.get(marketId);
  if (hit && (hit.v.resolved || Date.now() - hit.at < 60_000)) return hit.v;
  let v: { resolved: boolean; yesPays?: number } = { resolved: false };
  const m = /^POLY-(\d+)(?:-([01]))?$/.exec(marketId);
  if (m) {
    try {
      const r = await fetch(`https://gamma-api.polymarket.com/markets?id=${m[1]}&closed=true`, { signal: AbortSignal.timeout(8000) });
      const g: any = r.ok ? (await r.json())?.[0] : null;
      const prices: number[] = g?.outcomePrices ? JSON.parse(g.outcomePrices).map(Number) : [];
      const yi = Number(m[2] ?? 0), yp = prices[yi], np = prices[1 - yi];
      if (g?.closed && prices.length === 2 && [0, 0.5, 1].includes(yp) && yp + np === 1) v = { resolved: true, yesPays: yp };
    } catch { /* asked again later */ }
  }
  resCache.set(marketId, { at: Date.now(), v });
  return v;
}

async function scorePicks(room: RoomRow, round: number, alive: string[]): Promise<{ s: Score[]; done: boolean }> {
  const picks = new Map((db.prepare('SELECT * FROM picks WHERE room = ? AND round = ?').all(room.pda, round) as any[]).map((p) => [p.wallet, p]));
  let done = true;
  const s: Score[] = await Promise.all(alive.map(async (w) => {
    const p = picks.get(w);
    if (!p) return { wallet: w, out: true, why: 'No pick' };
    const r = await resolution(p.market);
    const pick = { market: p.market, title: p.title, isYes: !!p.is_yes, usd: p.usd ?? null, price: p.price ?? null, sig: p.bet_sig ?? null, salt: p.salt ?? null };
    // what the stake would pay: shares = stake / price, each worth $1 (or $0.50 on a 50-50 resolution)
    const pays = (each: number) => (p.usd && p.price ? Math.round((p.usd / p.price) * each * 100) / 100 : null);
    if (!r.resolved) { done = false; return { wallet: w, out: false, pick: { ...pick, result: 'pending' as const } }; }
    if (r.yesPays === 0.5) return { wallet: w, out: false, pick: { ...pick, result: 'void' as const, payout: pays(0.5) } };
    const won = (r.yesPays === 1) === !!p.is_yes;
    return { wallet: w, out: !won, why: won ? undefined : 'Wrong pick', pick: { ...pick, result: won ? 'won' as const : 'lost' as const, payout: won ? pays(1) : p.usd ? 0 : null } };
  }));
  // the whole field went out: everyone stays
  if (done && s.length && s.every((x) => x.out)) return { s: s.map((x) => ({ ...x, out: false, why: 'Everyone missed: everyone stays' })), done };
  return { s, done };
}

// ---------------- paper trading: virtual dollars at Phoenix's live prices; only the room's pot is real ----------------
export const PAPER_START = 10_000, PAPER_FEE = 0.0005, PAPER_LEVERAGE = 10;
/** what every player starts a room with (the host picks it; $10,000 by default) */
/** the room's virtual starting balance: the creator picks any amount in this range */
export const MIN_BANKROLL = 5, MAX_BANKROLL = 1_000_000;
const startOf = (room: string) => (db.prepare('SELECT bankroll FROM rooms WHERE pda = ?').get(room) as { bankroll: number | null } | undefined)?.bankroll ?? PAPER_START;
let marks: { at: number; m: Map<string, number> } = { at: 0, m: new Map() };
export async function paperMarks() {
  if (Date.now() - marks.at < 3000) return marks.m;
  // one retry: right after a restart or on a Phoenix hiccup the first call can fail
  const get = () => fetch(`${PHX}/v1/markets/stats/latest`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
  const r = (await get()) ?? (await new Promise((f) => setTimeout(f, 600)), await get());
  if (!r?.ok) { if (marks.m.size) return marks.m; throw new Error('Phoenix prices are unavailable right now.'); }
  const j: any = await r.json();
  const m = new Map<string, number>();
  for (const x of j.markets ?? []) if (Number(x.mark_price) > 0 && Number(x.day_volume_usd) > 0) m.set(String(x.symbol), Number(x.mark_price));
  marks = { at: Date.now(), m };
  return m;
}
/** every Phoenix market a room can trade: name, kind, logo, top leverage, price and day change */
export interface DeskMarket { symbol: string; name: string; kind: string; logo: string | null; maxLev: number; mark: number; prev: number; vol: number; funding: number }
let deskCache = { at: 0, list: [] as DeskMarket[] };
let deskMeta = { at: 0, m: new Map<string, { name: string; kind: string; logo: string | null; maxLev: number }>() };
export async function deskMarkets(): Promise<DeskMarket[]> {
  if (Date.now() - deskCache.at < 5000) return deskCache.list;
  if (Date.now() - deskMeta.at > 10 * 60_000) {
    const r = await fetch(`${PHX}/exchange/markets`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
    if (r?.ok) {
      const m = new Map<string, { name: string; kind: string; logo: string | null; maxLev: number }>();
      for (const x of (await r.json()) as any[]) if (x.marketStatus === 'active') m.set(String(x.symbol), { name: x.metadata?.name ?? x.symbol, kind: x.metadata?.assetClass ?? 'crypto', logo: x.metadata?.logoUri ?? null, maxLev: Number(x.leverageTiers?.[0]?.maxLeverage ?? 10) });
      deskMeta = { at: Date.now(), m };
    }
  }
  const get = () => fetch(`${PHX}/v1/markets/stats/latest`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
  const r = (await get()) ?? (await new Promise((f) => setTimeout(f, 600)), await get());
  if (!r?.ok) { if (deskCache.list.length) return deskCache.list; throw new Error('Phoenix prices are unavailable right now.'); }
  const list: DeskMarket[] = [];
  for (const x of ((await r.json()) as any).markets ?? []) {
    const meta = deskMeta.m.get(String(x.symbol));
    if (!meta || !(Number(x.mark_price) > 0) || !(Number(x.day_volume_usd) > 0)) continue;
    list.push({ symbol: String(x.symbol), ...meta, mark: Number(x.mark_price), prev: Number(x.prev_day_mark_price) || Number(x.mark_price), vol: Number(x.day_volume_usd), funding: Number(x.current_funding_rate) || 0 });
  }
  list.sort((a, b) => b.vol - a.vol);
  deskCache = { at: Date.now(), list };
  return list;
}
const candleCache = new Map<string, { at: number; d: unknown }>();
async function candles(symbol: string, tf: string) {
  const key = symbol + tf, hit = candleCache.get(key);
  if (hit && Date.now() - hit.at < 4000) return hit.d;
  const r = await fetch(`${PHX}/candles?symbol=${encodeURIComponent(symbol)}&timeframe=${tf}&limit=300`, { signal: AbortSignal.timeout(8000) }).catch(() => null);
  if (!r?.ok) { if (hit) return hit.d; throw new Error('Phoenix chart is unavailable right now.'); }
  const d = ((await r.json()) as any[]).map((c) => ({ t: Math.floor(Number(c.time) / 1000), o: Number(c.markOpen), h: Number(c.markHigh), l: Number(c.markLow), c: Number(c.markClose), v: Number(c.volumeQuote) || 0 }));
  if (candleCache.size > 400) candleCache.clear();
  candleCache.set(key, { at: Date.now(), d });
  return d;
}
/** the room's markets: null = any Phoenix market */
const roomMarkets = (row: RoomRow): string[] | null => (row.markets ? JSON.parse(row.markets) : null);
const allowed = (row: RoomRow, symbol: string) => { const l = roomMarkets(row); return !l || l.includes(symbol); };

function paperBook(room: string, wallet: string, m: Map<string, number>) {
  const cash = (db.prepare('SELECT cash FROM paper_cash WHERE room = ? AND wallet = ?').get(room, wallet) as { cash: number } | undefined)?.cash ?? startOf(room);
  const pos = (db.prepare('SELECT symbol, size, entry, lev FROM paper_pos WHERE room = ? AND wallet = ?').all(room, wallet) as { symbol: string; size: number; entry: number; lev: number }[])
    .map((p) => { const mark = m.get(p.symbol) ?? p.entry; return { ...p, mark, pnl: p.size * (mark - p.entry), notional: Math.abs(p.size) * mark, margin: (Math.abs(p.size) * mark) / p.lev }; });
  const equity = cash + pos.reduce((t, p) => t + p.pnl, 0);
  // resting limit orders hold their margin until they fill or are cancelled
  const reserved = (db.prepare('SELECT COALESCE(SUM(usd / lev), 0) r FROM paper_orders WHERE room = ? AND wallet = ?').get(room, wallet) as { r: number }).r;
  const used = pos.reduce((t, p) => t + p.margin, 0) + reserved;
  return { cash, pos, equity, exposure: pos.reduce((t, p) => t + p.notional, 0), used, reserved, free: equity - used };
}
/** fill a market order at the mark; `usd` is the notional, signed by side. Closing part or all of a position realises its PnL */
function paperFill(room: string, wallet: string, round: number, symbol: string, delta: number, price: number, lev = 10, kind = 'order', sig: string | null = null, feeRate = PAPER_FEE) {
  const book = db.prepare('SELECT size, entry, lev FROM paper_pos WHERE room = ? AND wallet = ? AND symbol = ?').get(room, wallet, symbol) as { size: number; entry: number; lev: number } | undefined;
  let cash = (db.prepare('SELECT cash FROM paper_cash WHERE room = ? AND wallet = ?').get(room, wallet) as { cash: number } | undefined)?.cash ?? startOf(room);
  const fee = Math.abs(delta) * price * feeRate;
  cash -= fee;
  const size0 = book?.size ?? 0, entry0 = book?.entry ?? price;
  let size = size0 + delta, entry = entry0;
  if (size0 !== 0 && Math.sign(delta) !== Math.sign(size0)) {
    const closed = Math.min(Math.abs(delta), Math.abs(size0)) * Math.sign(size0);
    cash += closed * (price - entry0);
    if (Math.sign(size) !== Math.sign(size0) && Math.abs(size) > 1e-12) entry = price; // flipped through zero: the new side takes this order's leverage
    else lev = book!.lev; // a reduce keeps the position's leverage
  } else if (size0 !== 0) {
    // adding: margins add up (old margin at entry + this order's), and the leverage is what that margin carries
    entry = (size0 * entry0 + delta * price) / size;
    const margin = (Math.abs(size0) * entry0) / book!.lev + (Math.abs(delta) * price) / lev;
    lev = Math.round(((Math.abs(size) * entry) / margin) * 100) / 100;
  } else entry = price;
  // a remainder too small to keep is closed at this price: its profit or loss is booked, not dropped
  if (Math.abs(size * price) < 0.01 && Math.abs(size) > 1e-12) cash += size * (price - entry);
  db.prepare('INSERT INTO paper_cash (room, wallet, cash) VALUES (?, ?, ?) ON CONFLICT (room, wallet) DO UPDATE SET cash = excluded.cash').run(room, wallet, cash);
  if (Math.abs(size * price) < 0.01) db.prepare('DELETE FROM paper_pos WHERE room = ? AND wallet = ? AND symbol = ?').run(room, wallet, symbol);
  else db.prepare('INSERT INTO paper_pos (room, wallet, symbol, size, entry, lev) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (room, wallet, symbol) DO UPDATE SET size = excluded.size, entry = excluded.entry, lev = excluded.lev').run(room, wallet, symbol, size, entry, lev);
  db.prepare('INSERT INTO paper_fills (room, wallet, round, symbol, size, price, fee, at_ms, kind, sig) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(room, wallet, round, symbol, delta, price, fee, Date.now(), kind, sig);
  // a closed or flipped position takes its take-profit / stop with it
  if (Math.abs(size * price) < 0.01 || (size0 !== 0 && Math.sign(size) !== Math.sign(size0))) db.prepare('DELETE FROM paper_tpsl WHERE room = ? AND wallet = ? AND symbol = ?').run(room, wallet, symbol);
}
/** a paper position is liquidated when its loss reaches 90% of its margin */
export const paperLiq = (entry: number, size: number, lev: number) => (size > 0 ? entry * (1 - 0.9 / lev) : entry * (1 + 0.9 / lev));
interface PaperReq { act: 'market' | 'limit' | 'close' | 'cancel' | 'tpsl'; symbol: string; side?: 'buy' | 'sell'; usd?: number; lev?: number; price?: number; tp?: number | null; sl?: number | null; id?: number }
function paperReqOf(b: any): PaperReq | string {
  const act = String(b.act ?? 'market');
  if (!['market', 'limit', 'close', 'cancel', 'tpsl'].includes(act)) return 'Unknown order.';
  const num = (x: unknown) => (x == null || x === '' ? null : Number(x));
  const q: PaperReq = { act: act as PaperReq['act'], symbol: String(b.symbol ?? ''), side: b.side === 'sell' ? 'sell' : 'buy', usd: Number(b.usd), lev: Math.round(Number(b.leverage ?? b.lev ?? 10)), price: Number(b.price), tp: num(b.tp), sl: num(b.sl), id: Number(b.id) };
  for (const k of ['tp', 'sl'] as const) if (q[k] != null && !(q[k]! > 0)) return 'Take-profit and stop must be prices above 0.';
  return q;
}
/** margin for a market or limit order against the book right now (synchronous, so nothing can slip in between) */
function marginWhy(book: ReturnType<typeof paperBook>, q: PaperReq, mark: number): string | null {
  const held = book.pos.find((x) => x.symbol === q.symbol);
  const lack = () => `Not enough margin: this needs $${(q.usd! / q.lev!).toFixed(0)} and $${Math.max(0, book.free).toFixed(0)} is free. Lower the size or raise the leverage.`;
  // a limit holds its full margin while it rests
  if (q.act === 'limit') return book.used + q.usd! / q.lev! > Math.max(0, book.equity) ? lack() : null;
  const delta = (q.side === 'sell' ? -q.usd! : q.usd!) / mark;
  const usedAfter = book.used - (held?.margin ?? 0) + Math.abs(((held?.size ?? 0) + delta) * mark) / q.lev!;
  return usedAfter > Math.max(0, book.equity) && usedAfter > book.used ? lack() : null;
}
/** an order's take-profit / stop belongs to the position it opens, adds to or flips into; a reducing order has none */
function tpslWhy(held: { size: number } | undefined, q: PaperReq, px: number): string | null {
  if (q.tp == null && q.sl == null) return null;
  const after = (held?.size ?? 0) + (q.side === 'sell' ? -q.usd! : q.usd!) / px;
  if (Math.abs(after * px) < 0.01 || Math.sign(after) !== (q.side === 'buy' ? 1 : -1)) return 'This order only reduces your position, so it can’t carry a take-profit or stop. Use TP/SL on the position.';
  return null;
}
/** everything that must hold for a request, checked when it is built and again when its signed transaction lands */
async function paperCheck(row: RoomRow, wallet: string, q: PaperReq): Promise<string | null> {
  const { room: chain, entries } = await chainState(row.pda);
  const r = syncStart(row, chain);
  if (!chain || chain.settled || chain.cancelled) return 'The room is over.';
  const t = now(), k = Math.floor((t - r.start_ts) / r.round_secs);
  if (t < r.start_ts) return 'Trading opens when the room starts.';
  if (k >= r.rounds) return 'The room is over.';
  if (!aliveAfter(entries.map((e) => e.player), roundsOf(r.pda)).includes(wallet)) return 'You are not playing in this room.';
  const m = await paperMarks();
  const mark = m.get(q.symbol);
  if (!mark) return 'Unknown market.';
  const book = paperBook(r.pda, wallet, m);
  const held = book.pos.find((x) => x.symbol === q.symbol);
  if (q.act === 'cancel') return db.prepare('SELECT 1 FROM paper_orders WHERE id = ? AND room = ? AND wallet = ?').get(q.id ?? 0, r.pda, wallet) ? null : 'That order is gone.';
  if (q.act === 'close') return held ? null : `No position in ${q.symbol}.`;
  const long = q.act === 'tpsl' ? (held?.size ?? 0) > 0 : q.side === 'buy';
  const ref = q.act === 'limit' ? q.price! : q.act === 'tpsl' ? mark : mark;
  if (q.tp != null && !(long ? q.tp > ref : q.tp < ref)) return `Take-profit must be ${long ? 'above' : 'below'} ${q.act === 'limit' ? 'the limit price' : 'the current price'} for a ${long ? 'long' : 'short'}.`;
  if (q.sl != null && !(long ? q.sl < ref : q.sl > ref)) return `Stop must be ${long ? 'below' : 'above'} ${q.act === 'limit' ? 'the limit price' : 'the current price'} for a ${long ? 'long' : 'short'}.`;
  if (q.act === 'tpsl') return held ? null : `No position in ${q.symbol}.`;
  const tw = tpslWhy(held, q, q.act === 'limit' ? q.price! : mark);
  if (tw) return tw;
  if (!allowed(r, q.symbol)) return `${q.symbol} is not traded in this room.`;
  const maxLev = (await deskMarkets()).find((x) => x.symbol === q.symbol)?.maxLev ?? 10;
  if (!(q.lev! >= 1 && q.lev! <= maxLev)) return `Leverage on ${q.symbol} is 1× to ${maxLev}×.`;
  if (!(q.usd! >= 10 && q.usd! <= 1_000_000)) return 'Order size is $10 or more.';
  if (q.act === 'limit') {
    if (!(q.price! > 0)) return 'Set a limit price.';
    if (q.side === 'buy' ? q.price! >= mark : q.price! <= mark) return `A limit ${q.side === 'buy' ? 'buy goes below' : 'sell goes above'} the current price (${mark}). For an instant fill use Market.`;
    const resting = (db.prepare('SELECT COUNT(*) n FROM paper_orders WHERE room = ? AND wallet = ?').get(r.pda, wallet) as { n: number }).n;
    if (resting >= 20) return 'Twenty open orders at most.';
  }
  return marginWhy(book, q, mark);
}
/** the TP/SL button sets both legs (empty = none) */
const setTpSl = (room: string, wallet: string, symbol: string, tp: number | null | undefined, sl: number | null | undefined) =>
  db.prepare('INSERT INTO paper_tpsl (room, wallet, symbol, tp, sl) VALUES (?, ?, ?, ?, ?) ON CONFLICT (room, wallet, symbol) DO UPDATE SET tp = excluded.tp, sl = excluded.sl').run(room, wallet, symbol, tp ?? null, sl ?? null);
/** an order's TP or stop replaces only the leg it carries; the other one stays */
const mergeTpSl = (room: string, wallet: string, symbol: string, tp: number | null | undefined, sl: number | null | undefined) =>
  db.prepare('INSERT INTO paper_tpsl (room, wallet, symbol, tp, sl) VALUES (?, ?, ?, ?, ?) ON CONFLICT (room, wallet, symbol) DO UPDATE SET tp = COALESCE(excluded.tp, tp), sl = COALESCE(excluded.sl, sl)').run(room, wallet, symbol, tp ?? null, sl ?? null);
/** carry out a checked request; `sig` is the devnet transaction the player signed for it */
async function paperDo(row: RoomRow, wallet: string, q: PaperReq, sig: string): Promise<string> {
  const k = Math.floor((now() - row.start_ts) / row.round_secs);
  const m = await paperMarks();
  const mark = m.get(q.symbol)!;
  const book = paperBook(row.pda, wallet, m);
  const held = book.pos.find((x) => x.symbol === q.symbol);
  db.prepare('INSERT INTO equity (room, round, wallet, start, peak) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING').run(row.pda, k, wallet, book.equity, startOf(row.pda));
  liveCache.clear();
  if (q.act === 'cancel') { db.prepare('DELETE FROM paper_orders WHERE id = ? AND wallet = ?').run(q.id ?? 0, wallet); return 'Order cancelled.'; }
  if (q.act === 'tpsl') { setTpSl(row.pda, wallet, q.symbol, q.tp, q.sl); return q.tp == null && q.sl == null ? 'Take-profit and stop removed.' : 'Take-profit and stop saved.'; }
  if (q.act === 'close') {
    if (!held) return `No ${q.symbol} position left to close (it was closed automatically).`;
    paperFill(row.pda, wallet, k, q.symbol, -held.size, mark, held.lev, 'order', sig);
    return `Closed ${q.symbol} at ${mark}.`;
  }
  // checked again here, with no await before the fill, so two orders sent together can't both spend the same margin
  const why = marginWhy(book, q, mark) ?? (q.act === 'market' ? tpslWhy(held, q, mark) : null);
  // (a limit's TP/SL is checked again against the position when it fills)
  if (why) throw new Error(`Recorded on devnet but not filled: ${why}`);
  if (q.act === 'limit') {
    db.prepare('INSERT INTO paper_orders (room, wallet, symbol, side, usd, lev, price, tp, sl, sig, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(row.pda, wallet, q.symbol, q.side!, q.usd!, q.lev!, q.price!, q.tp ?? null, q.sl ?? null, sig, Date.now());
    return `Limit ${q.side === 'buy' ? 'buy' : 'sell'} placed at ${q.price}.`;
  }
  paperFill(row.pda, wallet, k, q.symbol, (q.side === 'sell' ? -q.usd! : q.usd!) / mark, mark, q.lev!, 'order', sig);
  if (q.tp != null || q.sl != null) mergeTpSl(row.pda, wallet, q.symbol, q.tp, q.sl);
  return `Filled at ${mark}.`;
}
/** resting limits, take-profits, stops and liquidations, checked against Phoenix prices every few seconds */
function paperTriggers(room: RoomRow, w: string, k: number, m: Map<string, number>) {
  for (const o of db.prepare('SELECT * FROM paper_orders WHERE room = ? AND wallet = ?').all(room.pda, w) as any[]) {
    const mark = m.get(o.symbol);
    if (!mark || !(o.side === 'buy' ? mark <= o.price : mark >= o.price)) continue;
    db.prepare('DELETE FROM paper_orders WHERE id = ?').run(o.id);
    // its margin was held while it rested, so it fills; the account check below catches an account that is underwater
    const held = paperBook(room.pda, w, m).pos.find((x) => x.symbol === o.symbol);
    const q: PaperReq = { act: 'market', symbol: o.symbol, side: o.side, usd: o.usd, lev: o.lev, tp: o.tp, sl: o.sl };
    const attach = (o.tp != null || o.sl != null) && !tpslWhy(held, q, o.price);
    paperFill(room.pda, w, k, o.symbol, (o.side === 'sell' ? -o.usd : o.usd) / o.price, o.price, o.lev, 'limit', o.sig);
    if (attach) mergeTpSl(room.pda, w, o.symbol, o.tp, o.sl);
  }
  const book = paperBook(room.pda, w, m);
  for (const p of book.pos) {
    const mark = m.get(p.symbol);
    if (!mark) continue;
    const long = p.size > 0;
    const ts = db.prepare('SELECT tp, sl FROM paper_tpsl WHERE room = ? AND wallet = ? AND symbol = ?').get(room.pda, w, p.symbol) as { tp: number | null; sl: number | null } | undefined;
    const liq = paperLiq(p.entry, p.size, p.lev);
    const kind = (long ? mark <= liq : mark >= liq) ? 'liq'
      : ts?.sl != null && (long ? mark <= ts.sl : mark >= ts.sl) ? 'sl'
      : ts?.tp != null && (long ? mark >= ts.tp : mark <= ts.tp) ? 'tp' : null;
    if (kind) paperFill(room.pda, w, k, p.symbol, -p.size, mark, p.lev, kind);
  }
  // the account as a whole: when equity falls to 10% of the margin in use, everything is liquidated and orders cancelled
  const after = paperBook(room.pda, w, m);
  if (after.pos.length && after.equity <= 0.1 * (after.used - after.reserved)) {
    for (const p of after.pos) paperFill(room.pda, w, k, p.symbol, -p.size, m.get(p.symbol) ?? p.entry, p.lev, 'liq');
    db.prepare('DELETE FROM paper_orders WHERE room = ? AND wallet = ?').run(room.pda, w);
  }
}

/** equity at each round's start and end, taken by the clock (every few seconds) so a round is judged on exactly its own time */
async function paperSnapshots() {
  const t = now();
  const all = db.prepare('SELECT * FROM rooms WHERE settle_sig IS NULL AND start_ts <= ? AND end_ts + 3600 > ? AND (mode = 0 OR paper = 1)').all(t, t) as unknown as RoomRow[];
  if (!all.length) return;
  const m = all.some((r) => r.mode === 0) ? await paperMarks() : new Map<string, number>();
  // real rooms: the prices at each round boundary as it passes
  for (const room of all.filter((r) => !r.paper && r.mode === 0)) {
    for (let k = 0; k <= room.rounds && room.start_ts + k * room.round_secs <= t; k++) {
      db.prepare('INSERT INTO round_marks (room, k, json) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(room.pda, k, JSON.stringify(Object.fromEntries(m)));
    }
  }
  const rooms = all.filter((r) => r.paper);
  for (const room of rooms) {
    const { entries } = await chainState(room.pda, 30_000).catch(() => ({ entries: [] as { player: string }[] }));
    const players = entries.map((e) => e.player);
    const alive = aliveAfter(players, roundsOf(room.pda));
    const cur = Math.floor((t - room.start_ts) / room.round_secs);
    // prediction rooms: resolved markets pay out first, then everything is valued at the order book's mid
    const rm = room.mode === 1 ? await predMarks(room, alive, Math.min(cur, room.rounds - 1)) : m;
    for (const w of alive) {
      // the previous round ends and this one starts on the same book, before any trigger fires, so nothing counts twice
      const eq = paperBook(room.pda, w, rm).equity;
      for (let k = 0; k < Math.min(cur, room.rounds); k++) {
        const e = db.prepare('SELECT end_eq FROM equity WHERE room = ? AND round = ? AND wallet = ?').get(room.pda, k, w) as { end_eq: number | null } | undefined;
        if (e && e.end_eq == null) db.prepare('UPDATE equity SET end_eq = ? WHERE room = ? AND round = ? AND wallet = ?').run(eq, room.pda, k, w);
      }
      if (cur < room.rounds) db.prepare('INSERT INTO equity (room, round, wallet, start, peak) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING').run(room.pda, cur, w, eq, startOf(room.pda));
      if (cur < room.rounds && room.mode === 0) paperTriggers(room, w, cur, m);
    }
  }
}
async function scorePaper(room: RoomRow, round: number, alive: string[], final: boolean): Promise<Score[]> {
  const m = final ? new Map<string, number>() : room.mode === 1 ? await predMarks(room, alive, round, false) : await paperMarks();
  return alive.map((w) => {
    const e = db.prepare('SELECT start, end_eq FROM equity WHERE room = ? AND round = ? AND wallet = ?').get(room.pda, round, w) as { start: number | null; end_eq: number | null } | undefined;
    const start = e?.start ?? startOf(room.pda);
    const end = final ? (e?.end_eq ?? start) : paperBook(room.pda, w, m).equity;
    // a trade is an order the player made: market orders, closes and their limit fills (not take-profit, stop or liquidation)
    const trades = (db.prepare("SELECT COUNT(*) n FROM paper_fills WHERE room = ? AND wallet = ? AND round = ? AND kind IN ('order', 'limit')").get(room.pda, w, round) as { n: number }).n;
    return { wallet: w, out: false, pnl: end - start, base: start, pct: ((end - start) / Math.max(start, 1)) * 100, trades };
  });
}


// ---------------- prediction trading: virtual dollars at Polymarket's live order book ----------------
// A position is shares of one outcome of one market, kept in the paper tables as symbol `POLY-<id>-<0|1>` at 1x.
// A buy fills at the ask, a sell at the bid; a resolved market pays $1 (or $0, or $0.50) a share.
const predSym = (marketId: string, o: 0 | 1) => `${marketId}-${o}`;
/** one quote fetch per room at a time, shared by everyone watching it */
const predQ = new Map<string, { at: number; p: Promise<Map<string, import('./sources.ts').Quote>> }>();
function predQuotesShared(room: string, tokens: string[]) {
  const hit = predQ.get(room);
  if (hit && Date.now() - hit.at < 1500) return hit.p;
  const p = pmQuotes(tokens).catch(() => new Map());
  predQ.set(room, { at: Date.now(), p });
  if (predQ.size > 500) predQ.clear();
  return p;
}
const predMeta = (sym: string) => db.prepare('SELECT * FROM pred_meta WHERE symbol = ?').get(sym) as { symbol: string; market: string; outcome: number; token: string; event: string; title: string; label: string; close_ms: number; last: number | null } | undefined;
/** the markets a prediction room trades now: open, in the room's category, with an order book */
function predUniverse(row: RoomRow) {
  const t = now();
  return pmMarkets().filter((m) => m.tokens && m.closeTime / 1000 > t + 15 && m.yesPrice != null && m.yesPrice >= 0.02 && m.yesPrice <= 0.98 && catOk(row, m)
    // up/down windows: the one running now and the next ones about to open
    && !(m.startTime && m.startTime > t + 20 * 60)).slice(0, 60);
}
function rememberPred(m: PmMarket, o: 0 | 1) {
  db.prepare('INSERT INTO pred_meta (symbol, market, outcome, token, event, title, label, close_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (symbol) DO UPDATE SET close_ms = excluded.close_ms')
    .run(predSym(m.marketId, o), m.marketId, o, m.tokens![o], m.eventTitle, m.title, o === 0 ? m.yesLabel ?? 'Yes' : m.noLabel ?? 'No', m.closeTime);
}
/** marks (mid prices) for every position held in a room; markets that resolved are paid out first */
async function predMarks(room: RoomRow, wallets: string[], k: number, settleResolved = true): Promise<Map<string, number>> {
  const held = db.prepare(`SELECT DISTINCT symbol FROM paper_pos WHERE room = ? AND wallet IN (${wallets.map(() => '?').join(',') || "''"})`).all(room.pda, ...wallets) as { symbol: string }[];
  const metas = held.map((h) => predMeta(h.symbol)).filter((x): x is NonNullable<ReturnType<typeof predMeta>> => !!x);
  const q = await pmQuotes(metas.map((x) => x.token)).catch(() => new Map());
  const m = new Map<string, number>();
  for (const x of metas) {
    const qt = q.get(x.token);
    if (qt) { const mid = (qt.bid + qt.ask) / 2; m.set(x.symbol, mid); db.prepare('UPDATE pred_meta SET last = ? WHERE symbol = ?').run(mid, x.symbol); }
    else if (x.last != null) m.set(x.symbol, x.last);
    // a market can resolve before its end date (a game ends, a 'by date' market hits): when its book is gone, ask
    if (settleResolved && (x.close_ms <= Date.now() || !qt)) {
      const r = await resolution(x.symbol);
      if (r.resolved && r.yesPays != null) {
        m.set(x.symbol, r.yesPays);
        for (const p of db.prepare('SELECT wallet, size FROM paper_pos WHERE room = ? AND symbol = ?').all(room.pda, x.symbol) as { wallet: string; size: number }[])
          paperFill(room.pda, p.wallet, k, x.symbol, -p.size, r.yesPays, 1, 'resolve', null, 0);
      }
    }
  }
  return m;
}
interface PredReq { act: 'buy' | 'sell'; market: string; outcome: 0 | 1; usd?: number; frac?: number; /** the price when the order was built */ px?: number }
function predReqOf(b: any): PredReq | string {
  const act = b.act === 'sell' ? 'sell' : b.act === 'buy' ? 'buy' : null;
  if (!act) return 'Unknown order.';
  const outcome = Number(b.outcome) === 1 ? 1 : 0;
  const q: PredReq = { act, market: String(b.market ?? ''), outcome, usd: Math.round(Number(b.usd) * 100) / 100, frac: Number(b.frac ?? 1) };
  if (act === 'buy' && !(q.usd! >= 1)) return 'Order size is $1 or more.';
  if (act === 'sell' && !(q.frac! >= 0.01 && q.frac! <= 1)) return 'Sell 1% to 100% of a position.';
  return q;
}
/** checked when the order is built and again when its signed transaction lands */
async function predCheck(row: RoomRow, wallet: string, q: PredReq): Promise<string | null> {
  const { room: chain, entries } = await chainState(row.pda);
  const r = syncStart(row, chain);
  if (!chain || chain.settled || chain.cancelled) return 'The room is over.';
  const t = now(), k = Math.floor((t - r.start_ts) / r.round_secs);
  if (t < r.start_ts) return 'Trading opens when the room starts.';
  if (k >= r.rounds) return 'The room is over.';
  if (!aliveAfter(entries.map((e) => e.player), roundsOf(r.pda)).includes(wallet)) return 'You are not playing in this room.';
  const sym = predSym(q.market, q.outcome);
  if (q.act === 'sell') {
    const held = db.prepare('SELECT size FROM paper_pos WHERE room = ? AND wallet = ? AND symbol = ?').get(r.pda, wallet, sym) as { size: number } | undefined;
    if (!(held && held.size > 0)) return 'No shares to sell.';
    const meta = predMeta(sym);
    if (!meta || meta.close_ms <= Date.now()) return 'This market has closed: it pays out when it resolves.';
    const qt = (await pmQuotes([meta.token], 1500)).get(meta.token);
    if (!qt) return 'No live price for this market right now.';
    return null;
  }
  const m = pmMarket(q.market);
  if (!m?.tokens || !predUniverse(r).some((x) => x.marketId === q.market)) return 'That market is not traded in this room now.';
  const qt = (await pmQuotes([m.tokens[q.outcome]], 1500)).get(m.tokens[q.outcome]);
  if (!qt) return 'No live price for this market right now.';
  if (!(qt.ask >= 0.01 && qt.ask <= 0.99)) return 'This side is all but decided, so it can’t be bought.';
  const book = paperBook(r.pda, wallet, await predMarks(r, [wallet], k, false));
  if (q.usd! > book.free + 1e-6) return `Not enough cash: $${Math.max(0, book.free).toFixed(2)} is free.`;
  return null;
}
async function predDo(row: RoomRow, wallet: string, q: PredReq, sig: string): Promise<string> {
  const k = Math.floor((now() - row.start_ts) / row.round_secs);
  const sym = predSym(q.market, q.outcome);
  const marks = await predMarks(row, [wallet], k, false);
  const book = paperBook(row.pda, wallet, marks);
  db.prepare('INSERT INTO equity (room, round, wallet, start, peak) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING').run(row.pda, k, wallet, book.equity, startOf(row.pda));
  liveCache.clear();
  if (q.act === 'sell') {
    const meta = predMeta(sym)!;
    const qt = (await pmQuotes([meta.token], 1500)).get(meta.token);
    if (!qt) throw new Error('Recorded on devnet but not filled: no live price.');
    const held = db.prepare('SELECT size FROM paper_pos WHERE room = ? AND wallet = ? AND symbol = ?').get(row.pda, wallet, sym) as { size: number } | undefined;
    if (!held) throw new Error('Recorded on devnet but not filled: the position is gone.');
    if (q.px != null && qt.bid < q.px - 0.05) throw new Error(`Recorded on devnet but not filled: the price moved from ${(q.px * 100).toFixed(1)}¢ to ${(qt.bid * 100).toFixed(1)}¢. Place it again.`);
    const shares = q.frac! >= 0.999 ? held.size : held.size * q.frac!;
    paperFill(row.pda, wallet, k, sym, -shares, qt.bid, 1, 'order', sig, 0);
    return `Sold ${shares.toFixed(2)} ${meta.label} at ${(qt.bid * 100).toFixed(1)}¢ for $${(shares * qt.bid).toFixed(2)}.`;
  }
  const m = pmMarket(q.market)!;
  const qt = (await pmQuotes([m.tokens![q.outcome]], 1500)).get(m.tokens![q.outcome]);
  if (!qt) throw new Error('Recorded on devnet but not filled: no live price for this market right now.');
  if (q.px != null && qt.ask > q.px + 0.05) throw new Error(`Recorded on devnet but not filled: the price moved from ${(q.px * 100).toFixed(1)}¢ to ${(qt.ask * 100).toFixed(1)}¢. Place it again.`);
  // checked again with no await before the fill, so two orders sent together can't both spend the same cash
  const fresh = paperBook(row.pda, wallet, marks);
  if (q.usd! > fresh.free + 1e-6) throw new Error(`Recorded on devnet but not filled: $${Math.max(0, fresh.free).toFixed(2)} is free.`);
  rememberPred(m, q.outcome);
  const shares = q.usd! / qt.ask;
  paperFill(row.pda, wallet, k, sym, shares, qt.ask, 1, 'order', sig, 0);
  return `Bought ${shares.toFixed(2)} ${q.outcome === 0 ? m.yesLabel ?? 'Yes' : m.noLabel ?? 'No'} at ${(qt.ask * 100).toFixed(1)}¢.`;
}

/** picks go to the next round to start: before the room, round 1; during round n, round n+1 */
const pickRound = (row: RoomRow) => (now() < row.start_ts ? 0 : Math.floor((now() - row.start_ts) / row.round_secs) + 1);

// ---------------- the game loop ----------------
const now = () => Math.floor(Date.now() / 1000);
const roundsOf = (room: string) => (db.prepare('SELECT round, json FROM rounds WHERE room = ? ORDER BY round').all(room) as { round: number; json: string }[]).map((r) => ({ round: r.round, scores: JSON.parse(r.json) as Score[] }));
function aliveAfter(players: string[], rounds: { scores: Score[] }[]) {
  const out = new Set(rounds.flatMap((r) => r.scores.filter((x) => x.out).map((x) => x.wallet)));
  return players.filter((p) => !out.has(p));
}

/** bets that were sent but hadn't confirmed while the player waited: record them once Solana has them (only if they landed before their round) */
async function settleBets() {
  const rows = db.prepare(`SELECT b.* FROM bet_builds b LEFT JOIN picks p ON p.room = b.room AND p.round = b.round AND p.wallet = b.wallet AND p.bet_sig = b.sig
    WHERE b.sig IS NOT NULL AND p.room IS NULL AND b.at_ms > ?`).all(Date.now() - 6 * 3600_000) as any[];
  for (const b of rows) {
    const st: any = await mainnetRpc('getSignatureStatuses', [[b.sig], { searchTransactionHistory: true }]).catch(() => null);
    const v = st?.value?.[0];
    if (!v || v.err || v.confirmationStatus === 'processed') continue;
    const row = roomRow(b.room);
    const tx: any = await mainnetRpc('getTransaction', [b.sig, { maxSupportedTransactionVersion: 0, commitment: 'confirmed' }]).catch(() => null);
    if (!row || !tx?.blockTime || tx.blockTime >= row.start_ts + b.round * row.round_secs) continue;
    db.prepare('INSERT OR REPLACE INTO picks (room, round, wallet, market, is_yes, title, at_ms, bet_sig, usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(b.room, b.round, b.wallet, b.market, b.is_yes, b.title, tx.blockTime * 1000, b.sig, b.usd);
  }
}

// ---------------- house test players: they trade at random, so a room against them is a real game ----------------
const botNext = new Map<string, number>();
async function botsTrade(room: RoomRow, k: number, alive: string[], r0: number, r1: number) {
  const t = now();
  if (t < r0 || t > r1 - 20) return;
  const bots = (db.prepare('SELECT wallet FROM bots WHERE room = ?').all(room.pda) as { wallet: string }[]).map((b) => b.wallet).filter((w) => alive.includes(w));
  for (const w of bots) {
    const key = `${room.pda}|${w}`;
    // the first move comes 5-35 seconds into the round, each player at its own moment; then one every 40-100 seconds
    if (!botNext.has(key)) { botNext.set(key, Date.now() + 5_000 + Math.random() * 30_000); continue; }
    if (botNext.get(key)! > Date.now()) continue;
    botNext.set(key, Date.now() + 40_000 + Math.random() * 60_000);
    if (botNext.size > 2000) botNext.clear();
    try {
      if (room.mode === 1) {
        const marks = await predMarks(room, [w], k, false);
        const book = paperBook(room.pda, w, marks);
        db.prepare('INSERT INTO equity (room, round, wallet, start, peak) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING').run(room.pda, k, w, book.equity, startOf(room.pda));
        const held = book.pos[0];
        if (held && Math.random() < 0.5) {
          const meta = predMeta(held.symbol);
          const qt = meta && (await pmQuotes([meta.token], 1500)).get(meta.token);
          if (qt) paperFill(room.pda, w, k, held.symbol, -held.size, qt.bid, 1, 'order', null, 0);
        } else if (!held) {
          const list = predUniverse(room);
          const m = list[Math.floor(Math.random() * Math.min(list.length, 12))];
          if (!m) continue;
          const o: 0 | 1 = Math.random() < 0.5 ? 0 : 1;
          const qt = (await pmQuotes([m.tokens![o]], 1500)).get(m.tokens![o]);
          if (!qt || !(qt.ask > 0.03 && qt.ask < 0.97)) continue;
          const usd = Math.max(0, book.free) * (0.2 + Math.random() * 0.4);
          if (usd < 1) continue;
          rememberPred(m, o);
          paperFill(room.pda, w, k, predSym(m.marketId, o), usd / qt.ask, qt.ask, 1, 'order', null, 0);
        }
      } else {
        const m = await paperMarks();
        const book = paperBook(room.pda, w, m);
        db.prepare('INSERT INTO equity (room, round, wallet, start, peak) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING').run(room.pda, k, w, book.equity, startOf(room.pda));
        const held = book.pos[0];
        if (held && Math.random() < 0.45) paperFill(room.pda, w, k, held.symbol, -held.size, held.mark, held.lev, 'order', null);
        else if (!held) {
          const l = (roomMarkets(room) ?? ['BTC', 'ETH', 'SOL']).filter((x) => m.has(x));
          const sym = l[Math.floor(Math.random() * l.length)];
          if (!sym) continue;
          const lev = 2 + Math.floor(Math.random() * 4);
          const usd = Math.max(0, book.free) * (0.2 + Math.random() * 0.4) * lev;
          if (usd < 1) continue;
          paperFill(room.pda, w, k, sym, ((Math.random() < 0.5 ? -1 : 1) * usd) / m.get(sym)!, m.get(sym)!, lev, 'order', null);
        }
      }
      liveCache.clear();
    } catch (e) { console.warn('bot trade', room.pda, (e as Error).message); }
  }
}

// ---------------- the demo game: test players only, to watch a whole room play out without joining ----------------
// Four test players with fixed keys (their token accounts are made once) play a perps room back to back while someone
// has looked at it in the last half hour. Nobody else can join; its prizes are devnet test dollars nobody collects.
export const DEMO_TITLE = 'Demo · test players only · 3 × 5 min';
let demoKeys: Promise<KeyPairSigner[]> | null = null;
function demoBots(): Promise<KeyPairSigner[]> {
  return (demoKeys ??= (async () => {
    const f = DIR + 'demo-bots.json';
    if (!existsSync(f)) writeFileSync(f, JSON.stringify(Array.from({ length: 4 }, () => Array.from(randomBytes(32)))), { mode: 0o600 });
    return Promise.all((JSON.parse(readFileSync(f, 'utf8')) as number[][]).map((s) => createKeyPairSignerFromPrivateKeyBytes(new Uint8Array(s))));
  })());
}
const isDemo = (row: { title: string; creator: string }) => row.title === DEMO_TITLE;
let demoInterest = 0, demoBusy = false;
/** the demo room on now, or the next one */
function demoRoom() {
  return db.prepare('SELECT * FROM rooms WHERE title = ? AND settle_sig IS NULL AND end_ts > ? ORDER BY start_ts LIMIT 1').get(DEMO_TITLE, now()) as RoomRow | undefined;
}
async function ensureDemo() {
  if (demoBusy || Date.now() - demoInterest > 30 * 60_000 || demoRoom()) return;
  demoBusy = true;
  try {
    const r = await resolverKey(), mint = await arenaMint();
    const roundSecs = 300, rounds = 3, entry = 10, startTs = now() + 75, endTs = startTs + rounds * roundSecs;
    const id = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
    const roomA = await roomPda(r.address, id);
    const args = u8s(u64(id), u64(BigInt(Math.round(entry * 10 ** DECIMALS))), u16(4), [0, 0], i64(startTs), i64(endTs), i64(3600), u32(1), u16(10000));
    db.prepare(`INSERT OR REPLACE INTO rooms (pda, id, creator, title, mode, entry, max_players, private, pass, start_ts, round_secs, rounds, end_ts, created_ms, host_start, paper, real_bets, markets, unlisted, pick_cat)
      VALUES (?, ?, ?, ?, 0, ?, 4, 0, NULL, ?, ?, ?, ?, ?, 0, 1, 0, NULL, 1, NULL)`).run(roomA, id.toString(), r.address, DEMO_TITLE, entry, startTs, roundSecs, rounds, endTs, Date.now());
    db.prepare('UPDATE rooms SET bankroll = ? WHERE pda = ?').run(10_000, roomA);
    try {
      await sendServer([ix(ARENA_PROGRAM, [
        [r.address, AccountRole.WRITABLE_SIGNER], [r.address, AccountRole.READONLY_SIGNER], [mint, AccountRole.READONLY], [roomA, AccountRole.WRITABLE],
        [await vaultPda(roomA), AccountRole.WRITABLE], [TOKEN, AccountRole.READONLY], [SYSTEM, AccountRole.READONLY],
      ], u8s(disc('create_room'), args))]);
    } catch (e) { db.prepare('DELETE FROM rooms WHERE pda = ?').run(roomA); throw e; }
    // the room opens for watching right away; the test players take their seats in the 75 s before the start
    const row = roomRow(roomA)!;
    void (async () => {
      for (const bot of await demoBots()) await addBot(row, bot).catch((e) => console.warn('demo seat', (e as Error).message));
    })();
  } finally { demoBusy = false; }
}

let lastSweep = 0;
async function tick() {
  await settleBets().catch((e) => console.warn('bets', (e as Error).message));
  ensureDemo().catch((e) => console.warn('demo', (e as Error).message));
  const t = now();
  if (Date.now() - lastSweep > 10 * 60_000) {
    lastSweep = Date.now();
    db.prepare('DELETE FROM chat_nonces WHERE expires_ms < ?').run(Date.now());
    db.prepare('DELETE FROM chat_sessions WHERE expires_ms < ?').run(Date.now());
    db.prepare('DELETE FROM paper_pending WHERE expires_ms < ?').run(Date.now());
    if (resCache.size > 5000) resCache.clear();
    // the resolver pays every fee; the devnet RPC faucet is closed, so a low balance is only logged (top up at faucet.solana.com)
    try { const r = await resolverKey(); const { value } = await rpc.getBalance(r.address).send(); if (value < 1_000_000_000n) console.warn(`resolver ${r.address} is low: ${Number(value) / 1e9} SOL. Top it up at https://faucet.solana.com`); } catch { /* next sweep */ }
    if (chainCache.size > 5000) chainCache.clear();
    // rooms whose create transaction never landed: built, never signed
    for (const w of db.prepare('SELECT pda FROM rooms WHERE settle_sig IS NULL AND created_ms < ? AND created_ms > ?').all(Date.now() - 15 * 60_000, Date.now() - 3 * 86400_000) as { pda: string }[]) {
      try { const c = await chainState(w.pda, 60_000); if (!c.room && !c.entries.length) db.prepare('DELETE FROM rooms WHERE pda = ? AND settle_sig IS NULL').run(w.pda); } catch { /* next sweep */ }
    }
  }
  for (const w of db.prepare('SELECT * FROM rooms WHERE creator = ? AND settle_sig IS NULL AND start_ts > ? AND start_ts <= ?').all((await resolverKey()).address, t, t + 75) as unknown as RoomRow[]) {
    try {
      const { entries } = await chainState(w.pda, 0);
      const bots = (db.prepare('SELECT COUNT(*) n FROM bots WHERE room = ?').get(w.pda) as { n: number }).n;
      if (entries.length === 1 && bots === 0) await addBot(w);
    } catch (e) { console.warn('house bot', w.pda, (e as Error).message); }
  }
  for (const w of db.prepare('SELECT * FROM rooms WHERE host_start = 1 AND settle_sig IS NULL AND start_ts > ?').all(t) as unknown as RoomRow[]) {
    try { syncStart(w, (await chainState(w.pda, 5000)).room); } catch { /* next tick */ }
  }
  const live = db.prepare('SELECT * FROM rooms WHERE settle_sig IS NULL AND start_ts <= ? AND end_ts + 86400 > ?').all(t + 60, t) as unknown as RoomRow[];
  for (const room of live) {
    try {
      const { room: chain, entries } = await chainState(room.pda, 5000);
      if (chain?.settled && !room.settle_sig) { await recordSettled(room, chain); continue; }
      if (!chain || chain.cancelled || chain.settled) continue;
      const players = entries.map((e) => e.player);
      if (players.length < 2) continue;
      const done = roundsOf(room.pda);
      let alive = aliveAfter(players, done);
      const k = done.length;
      if (k < room.rounds && alive.length > 1) {
        const r0 = room.start_ts + k * room.round_secs, r1 = r0 + room.round_secs;
        // the round that is on by the clock (the previous one may still be waiting for its result)
        const cur = Math.max(k, Math.floor((t + 30 - room.start_ts) / room.round_secs));
        if (room.paper && cur === k) await botsTrade(room, k, alive, r0, r1);
        if (room.mode === 0 && !room.paper && cur < room.rounds && t >= room.start_ts - 30) {
          // the round's equity: at its start, and the most it reached
          for (const w of alive) {
            const eq = await equityNow(w).catch(() => null);
            if (eq == null) continue;
            db.prepare(`INSERT INTO equity (room, round, wallet, start, peak) VALUES (?, ?, ?, ?, ?)
              ON CONFLICT (room, round, wallet) DO UPDATE SET peak = MAX(peak, excluded.peak)`).run(room.pda, cur, w, eq, eq);
          }
        }
        if (room.paper && t >= r1 + 10) {
          const e = db.prepare('SELECT COUNT(*) n FROM equity WHERE room = ? AND round = ? AND end_eq IS NOT NULL').get(room.pda, k) as { n: number };
          if (e.n > 0 || t > r1 + 600) {
            const s = cutFor(room, await scorePaper(room, k, alive, true));
            db.prepare('INSERT OR REPLACE INTO rounds (room, round, json) VALUES (?, ?, ?)').run(room.pda, k, JSON.stringify(s));
          }
        } else if (!room.paper && t >= r1 + 90) { // a minute and a half for Phoenix's minute buckets to close
          if (room.mode === 0) {
            const raw = await scoreTrading(room, k, alive, r1);
            // Phoenix didn't answer for someone: try again next tick rather than knock them out (after an hour, they stay)
            if (raw.some((x) => x.failed) && t < r1 + 3600) continue;
            const s = cutFor(room, raw.filter((x) => !x.failed)).concat(raw.filter((x) => x.failed));
            db.prepare('INSERT OR REPLACE INTO rounds (room, round, json) VALUES (?, ?, ?)').run(room.pda, k, JSON.stringify(s));
          } else {
            const { s, done: finished } = await scorePicks(room, k, alive);
            // markets resolve on Polymarket's clock; after 12 hours an unresolved pick counts as void
            if (finished || t > r1 + 12 * 3600) db.prepare('INSERT OR REPLACE INTO rounds (room, round, json) VALUES (?, ?, ?)').run(room.pda, k, JSON.stringify(s.map((x) => (x.pick?.result === 'pending' ? { ...x, out: false, pick: { ...x.pick, result: 'void' as const } } : x))));
          }
        }
      }
      // the end: the room's on-chain end has passed and no round is left to play
      const after = roundsOf(room.pda);
      alive = aliveAfter(players, after);
      const over = after.length >= room.rounds || alive.length <= 1;
      if (over && t >= chain.endTs && t < chain.settleDeadline) await settle(room, winnersOf(players, after, chain.payout, room.pda), after);
    } catch (e) { console.warn('arena tick', room.pda, (e as Error).message); }
  }
}

/**
 * Everyone ranked: still standing first, then by the round they went out in (later is better), and inside a round by
 * that round's score. With a payout table the paid places are the top of this list; without one, everyone standing.
 */
export function standings(players: string[], rounds: { scores: Score[] }[]): string[] {
  const outAt = (w: string) => { const i = rounds.findIndex((r) => r.scores.some((x) => x.wallet === w && x.out)); return i < 0 ? Infinity : i; };
  const scoreIn = (w: string, i: number) => { const x = rounds[Math.min(i, rounds.length - 1)]?.scores.find((y) => y.wallet === w); return (x?.trades ? 1e9 : 0) + (x?.pct ?? 0) + (x?.pick?.result === 'won' ? 1 : 0); };
  // a tie inside a round goes to the better result over the whole room: summed returns, or what the bets would have paid
  const total = (w: string) => rounds.reduce((t, r) => { const x = r.scores.find((y) => y.wallet === w); return t + (x?.pct ?? 0) + (x?.pick?.payout != null && x.pick.usd ? x.pick.payout - x.pick.usd : 0); }, 0);
  // the points format: most points over all rounds, then the better result over the whole room
  if (rounds.some((r) => r.scores.some((x) => x.points != null))) {
    const pts = (w: string) => rounds.reduce((t, r) => t + (r.scores.find((y) => y.wallet === w)?.points ?? 0), 0);
    return [...players].sort((a, b) => pts(b) - pts(a) || total(b) - total(a) || (a < b ? -1 : 1));
  }
  return [...players].sort((a, b) => {
    const oa = outAt(a), ob = outAt(b);
    if (oa !== ob) return ob - oa;
    const i = oa === Infinity ? rounds.length - 1 : oa;
    return scoreIn(b, i) - scoreIn(a, i) || total(b) - total(a) || (a < b ? -1 : 1);
  });
}
function winnersOf(players: string[], rounds: { scores: Score[] }[], payout: number[], room?: string) {
  // test players trade, so they rank where they finished: one that beats you takes the place (its share is devnet test
  // dollars it never collects). The program needs exactly min(places, players) winners.
  void room;
  const ranked = standings(players, rounds);
  if (payout.length) return ranked.slice(0, Math.min(payout.length, players.length));
  // even split: everyone still standing
  return aliveAfter(players, rounds);
}

/** the settle landed but its confirmation timed out: rebuild the same results (same winners, same rounds, same hash) */
async function recordSettled(room: RoomRow, chain: ChainRoom) {
  const results = JSON.stringify({ room: room.pda, winners: chain.winners, rounds: roundsOf(room.pda) });
  // the settle itself, not a later claim: the newest transaction on the room whose logs say Settle
  const sigs = (await rawRpc('getSignaturesForAddress', [room.pda, { limit: 40, commitment: 'confirmed' }]).catch(() => [])) as any[];
  let settleSig = 'unknown';
  for (const x of sigs) {
    if (x.err) continue;
    const tx: any = await rawRpc('getTransaction', [x.signature, { commitment: 'confirmed', maxSupportedTransactionVersion: 0 }]).catch(() => null);
    if ((tx?.meta?.logMessages ?? []).some((l: string) => /Instruction: Settle$/.test(l))) { settleSig = x.signature; break; }
  }
  db.prepare('UPDATE rooms SET settle_sig = ?, results_hash = ? WHERE pda = ?').run(settleSig, createHash('sha256').update(results).digest('hex'), room.pda);
  writeFileSync(`${DIR}arena-results-${room.pda}.json`, results);
}

async function settle(room: RoomRow, winners: string[], rounds: unknown) {
  const results = JSON.stringify({ room: room.pda, winners, rounds });
  const hash = createHash('sha256').update(results).digest();
  const r = await resolverKey();
  const roomA = address(room.pda);
  const metas: Meta[] = [[r.address, AccountRole.READONLY_SIGNER], [roomA, AccountRole.WRITABLE], [await vaultPda(roomA), AccountRole.READONLY]];
  for (const w of winners) metas.push([await entryPda(roomA, w), AccountRole.READONLY]);
  const data = u8s(disc('settle'), u32(winners.length), ...winners.map((w) => enc.encode(address(w))), hash);
  const sig = await sendServer([ix(ARENA_PROGRAM, metas, data)]);
  db.prepare('UPDATE rooms SET settle_sig = ?, results_hash = ? WHERE pda = ?').run(sig, hash.toString('hex'), room.pda);
  writeFileSync(`${DIR}arena-results-${room.pda}.json`, results);
  chainCache.delete(room.pda);
}
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };

let started = false;
export function startArena() {
  deskMarkets().catch(() => {}); // warm: the first desk shouldn't wait on Phoenix's market list
  if (started || !existsSync(DIR + 'resolver.json')) return;
  started = true;
  arenaMint().catch((e) => console.warn('arena mint', (e as Error).message));
  const loop = () => tick().catch((e) => console.warn('arena', e)).finally(() => setTimeout(loop, 15_000));
  const snap = () => paperSnapshots().catch((e) => console.warn('paper', (e as Error).message)).finally(() => setTimeout(snap, 3000));
  setTimeout(snap, 3000);
  setTimeout(loop, 5000);
}

/** a host who starts early moves the room's times on chain: follow them */
function syncStart(row: RoomRow, chain: ChainRoom | null): RoomRow {
  if (!chain || chain.startTs === row.start_ts) return row;
  db.prepare('UPDATE rooms SET start_ts = ?, end_ts = ? WHERE pda = ?').run(chain.startTs, chain.endTs, row.pda);
  return { ...row, start_ts: chain.startTs, end_ts: chain.endTs };
}

// ---------------- what the page reads ----------------
async function roomView(row0: RoomRow, viewer?: string, pickKey?: string) {
  const { room: chain, entries } = await chainState(row0.pda).catch(() => ({ room: null, entries: [] as { player: string; claimed: boolean }[] }));
  const row = syncStart(row0, chain);
  const players = entries.map((e) => e.player);
  const rounds = roundsOf(row.pda);
  const alive = aliveAfter(players, rounds);
  const t = now();
  const k = rounds.length;
  const r0 = row.start_ts + k * row.round_secs, r1 = r0 + row.round_secs;
  let live: Score[] | null = null;
  if (chain && !chain.settled && k < row.rounds && alive.length > 1 && t >= r0 && (row.mode === 1 || t < r1 + 600)) {
    live = row.paper || row.mode === 0 ? (row.paper ? cutFor(row, await scorePaper(row, k, alive, t >= r1)).map((x) => ({ ...x, why: x.out ? (x.trades ? 'Would be out now' : 'No trade yet') : x.trades ? x.why : 'No trade yet' })) : await liveTrading(row, k, alive, Math.min(t, r1))) : (await scorePicks(row, k, alive)).s;
  }
  // picks stay hidden until the round they are for has started
  const myPick = viewer && pickKey && (db.prepare('SELECT key FROM pick_keys WHERE room = ? AND wallet = ?').get(row.pda, viewer) as { key: string } | undefined)?.key === pickKey ? (db.prepare('SELECT market, is_yes, title, usd, price, bet_sig FROM picks WHERE room = ? AND round = ? AND wallet = ?').get(row.pda, pickRound(row), viewer) as any) : null;
  const status = !chain ? 'pending' : chain.cancelled ? 'cancelled' : chain.settled ? 'settled' : t < row.start_ts ? 'open' : (t >= chain.startTs && players.length < 2) ? 'void' : (k >= row.rounds || alive.length <= 1 || t >= row.end_ts) ? 'ending' : 'live';
  // the round on the clock: a picks round can still be waiting for Polymarket while the next one runs
  const kc = Math.min(row.rounds - 1, Math.max(0, Math.floor((t - row.start_ts) / row.round_secs)));
  const c0 = row.start_ts + kc * row.round_secs;
  return {
    pda: row.pda, title: row.title, mode: row.mode === 0 ? 'trading' : 'picks', entry: row.entry, maxPlayers: row.max_players, private: !!row.private,
    demo: isDemo(row), startTs: row.start_ts, hostStart: !!row.host_start, paper: !!row.paper, bankroll: row.bankroll ?? PAPER_START, format: row.format === 'points' ? 'points' : 'knockout', realBets: !!row.real_bets, markets: roomMarkets(row), category: row.pick_cat, roundSecs: row.round_secs, rounds: row.rounds, endTs: row.end_ts, creator: row.creator, status,
    players: entries.map((e) => ({ wallet: e.player, claimed: e.claimed, alive: alive.includes(e.player), ...(db.prepare('SELECT 1 FROM bots WHERE room = ? AND wallet = ?').get(row.pda, e.player) ? { bot: true } : {}) })),
    pot: chain ? chain.entryFee * chain.players : 0, round: t >= row.end_ts ? Math.min(k, row.rounds) : kc, roundStart: c0, roundEnd: c0 + row.round_secs,
    results: rounds, live, winners: chain?.winners ?? [], amounts: chain?.amounts ?? [], payout: chain?.payout ?? [], settleDeadline: chain?.settleDeadline ?? null,
    settleSig: row.settle_sig, resultsHash: row.results_hash, myPick: myPick ? { market: myPick.market, isYes: !!myPick.is_yes, title: myPick.title, usd: myPick.usd ?? null, price: myPick.price ?? null, sig: myPick.bet_sig ?? null } : null,
  };
}
const liveCache = new Map<string, { at: number; v: Score[] }>();
async function liveTrading(row: RoomRow, k: number, alive: string[], t1: number) {
  const key = `${row.pda}:${k}`, hit = liveCache.get(key);
  // demo rooms score from the database and cached quotes, so the standings can follow the desk closely
  if (hit && Date.now() - hit.at < (row.paper ? 5_000 : 30_000)) return hit.v;
  const v = cutFor(row, await scoreTrading(row, k, alive, t1)).map((x) => ({ ...x, why: x.out ? (x.trades ? 'Would be out now' : 'No trade yet') : x.trades ? x.why : 'No trade yet' }));
  liveCache.set(key, { at: Date.now(), v });
  return v;
}

// ---------------- HTTP ----------------
/** the first account of a signed transaction's message is the fee payer (legacy or v0) */
function feePayerOf(raw: Buffer): string | null {
  let o = 0;
  const cu16 = () => { let v = 0, sh = 0; for (;;) { const x = raw[o++]; v |= (x & 0x7f) << sh; if (!(x & 0x80)) return v; sh += 7; } };
  const nsig = cu16(); o += 64 * nsig;
  if (raw[o] & 0x80) o += 1; // version prefix
  o += 3; // header
  if (cu16() < 1) return null;
  return dec.decode(raw.subarray(o, o + 32)) as string;
}
const MEMO = address('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
const isKey = (s: unknown): s is string => typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
function verifySig(pubkey: string, message: string, sigB64: string) {
  const key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(enc.encode(address(pubkey)))]), format: 'der', type: 'spki' });
  return verify(null, Buffer.from(message, 'utf8'), key, Buffer.from(sigB64, 'base64'));
}

type Out = { code: number; body: unknown };
const ok = (body: unknown): Out => ({ code: 200, body });
const bad = (error: string, code = 400): Out => ({ code, body: { error } });
const faucetIp = new Map<string, number>();

export async function arenaRoute(req: IncomingMessage, url: URL, readBody: (r: IncomingMessage) => Promise<any>): Promise<Out | null> {
  const p = url.pathname;
  if (!p.startsWith('/api/arena')) return null;
  const method = req.method ?? 'GET';
  // Phoenix and Jupiter are closed to some countries: real-money orders are never relayed for visitors from them
  if (method === 'POST' && /^\/api\/arena\/(real\/(order|close|register|register-free)|bet\/order)$/.test(p) && geoBlocked(req)) return bad('Real-money trading is not available in your region. Paper rooms are.', 403);
  try {
    if (p === '/api/arena/config') return ok({ program: ARENA_PROGRAM, mint: await arenaMint(), cluster: 'devnet', resolver: (await resolverKey()).address });
    // the demo game to watch: the one on now or the next; asking for it keeps them coming for half an hour
    if (p === '/api/arena/demo' && method === 'GET') {
      demoInterest = Date.now();
      await ensureDemo().catch((e) => console.warn('demo', (e as Error).message));
      const d = demoRoom();
      return d ? ok({ room: d.pda, startTs: d.start_ts }) : bad('The demo game is being set up. Try again in a minute.', 503);
    }
    if (p === '/api/arena/rooms' && method === 'GET') {
      // the public list: no unlisted test rooms, and no real-money rooms while real money is off (they still open by link)
      const house = (await resolverKey()).address;
      // after a quiet spell the quick house rooms are made on this request: wait for them (a few seconds) so the first
      // visitor sees them instead of an empty top of the lobby
      const quickWaiting = (db.prepare('SELECT COUNT(*) n FROM rooms WHERE creator = ? AND title IN (?, ?) AND start_ts > ? AND settle_sig IS NULL').get(house, HOUSE[0].title, HOUSE[1].title, now() + 60) as { n: number }).n;
      if (quickWaiting < 2) await Promise.race([ensureHouse().catch(() => {}), new Promise((f) => setTimeout(f, 12_000))]);
      // house rooms that started with nobody but the house in them are left out before the limit, not after
      const rows = db.prepare(`SELECT * FROM rooms WHERE created_ms > ? AND unlisted = 0 ${REAL_MODE ? '' : 'AND (paper = 1 OR (mode = 1 AND real_bets = 0))'}
        AND NOT (creator = ? AND paper = 1 AND start_ts <= ? - 120 AND NOT EXISTS (SELECT 1 FROM equity q WHERE q.room = rooms.pda AND q.wallet NOT IN (SELECT wallet FROM bots WHERE bots.room = rooms.pda)))
        ORDER BY start_ts DESC LIMIT 60`).all(Date.now() - 14 * 86400_000, house, now()) as unknown as RoomRow[];
      ensureHouse().catch((e) => console.warn('house', (e as Error).message));
      const views = await Promise.all(rows.map((r) => roomView(r).then((v) => (r.creator === house && r.start_ts <= now() && (v as any).players.filter((x: any) => !x.bot).length === 0 ? null : v)).catch(() => null)));
      return ok({ rooms: views.filter((v) => v && v.status !== 'pending') });
    }
    const one = /^\/api\/arena\/rooms\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(p);
    if (one && method === 'GET') {
      const row = roomRow(one[1]);
      if (!row) return bad('No such room.', 404);
      const viewer = url.searchParams.get('wallet') ?? undefined;
      return ok(await roomView(row, isKey(viewer) ? viewer : undefined, url.searchParams.get('key') ?? undefined));
    }
    // ---- real perps: orders are built here, signed in the player's wallet, and sent by us, so we know which trades are Opposite's ----
    if (p === '/api/arena/desk/markets') return ok({ markets: await deskMarkets() });
    if (p === '/api/arena/candles') {
      const symbol = String(url.searchParams.get('symbol') ?? ''), tf = String(url.searchParams.get('tf') ?? '15m');
      if (!/^[A-Za-z0-9]{1,16}$/.test(symbol) || !['1m', '5m', '15m', '1h', '4h', '1d'].includes(tf)) return bad('Bad chart request.');
      return ok({ symbol, tf, candles: await candles(symbol, tf) });
    }
    if (p === '/api/arena/sponsor') {
      if (process.env.SPONSOR !== '1') return ok({ enabled: false });
      const { sponsorKey } = await import('./sponsor.ts');
      const bal = await sponsorBalance().catch(() => 0);
      return ok({ address: (await sponsorKey()).address, sol: bal / 1e9, accountsLeft: Math.floor(bal / 8_400_000) });
    }
    const rv = /^\/api\/arena\/real\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(p);
    if (rv) {
      const w = url.searchParams.get('wallet');
      const m = await paperMarks();
      if (!isKey(w)) return ok({ markets: [...m.keys()] });
      const acct = await phoenixAccount(w).catch((e) => ({ error: (e as Error).message }));
      if ("error" in acct) return bad(acct.error, 400);
      const ours = new Set((db.prepare('SELECT signature FROM real_orders WHERE room = ? AND wallet = ?').all(rv[1], w) as { signature: string }[]).map((x) => x.signature));
      return ok({ ...acct, markets: [...m.entries()].map(([symbol, mark]) => ({ symbol, mark })), positions: acct.positions.map((x) => ({ ...x, mark: m.get(x.symbol) ?? 0 })), orders: ours.size });
    }

    const pv = /^\/api\/arena\/paper\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(p);
    if (pv) {
      const row = roomRow(pv[1]);
      if (!row?.paper || row.mode !== 0) return bad('No such paper room.', 404);
      const m = await paperMarks();
      const markets = [...m.entries()].map(([symbol, mark]) => ({ symbol, mark }));
      const w = url.searchParams.get('wallet');
      if (!isKey(w)) return ok({ markets });
      const book = paperBook(row.pda, w, m);
      const fills = db.prepare('SELECT symbol, size, price, fee, round, at_ms, kind, sig FROM paper_fills WHERE room = ? AND wallet = ? ORDER BY id DESC LIMIT 50').all(row.pda, w);
      const orders = db.prepare('SELECT id, symbol, side, usd, lev, price, tp, sl, sig, created_ms FROM paper_orders WHERE room = ? AND wallet = ? ORDER BY id DESC').all(row.pda, w);
      const tpsl = Object.fromEntries((db.prepare('SELECT symbol, tp, sl FROM paper_tpsl WHERE room = ? AND wallet = ?').all(row.pda, w) as { symbol: string; tp: number | null; sl: number | null }[]).map((x) => [x.symbol, { tp: x.tp, sl: x.sl }]));
      const pos = book.pos.map((x) => ({ ...x, liq: paperLiq(x.entry, x.size, x.lev), tp: tpsl[x.symbol]?.tp ?? null, sl: tpsl[x.symbol]?.sl ?? null }));
      return ok({ markets, ...book, pos, start: startOf(row.pda), fills, orders });
    }

    const prv = /^\/api\/arena\/pred\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(p);
    if (prv) {
      const row = roomRow(prv[1]);
      if (!row?.paper || row.mode !== 1) return bad('No such prediction room.', 404);
      if (limited(`pred:${ipOf(req)}`, 120, 60_000)) return bad('Too many requests. Slow down a little.', 429);
      const uni = predUniverse(row);
      const q = await predQuotesShared(row.pda, uni.flatMap((m) => m.tokens!));
      const side = (tok: string) => { const x = q.get(tok); return x ? { bid: x.bid, ask: x.ask } : null; };
      // the price to beat only ever comes from Polymarket (its Chainlink opening price), never from another feed
      // asked in the background: a slow answer shows up on the next poll instead of holding this one
      for (const m of uni) if (m.coin && m.priceToBeat == null && (m.startTime ?? Infinity) <= now()) pmPriceToBeat(m).catch(() => undefined);
      const markets = uni.map((m) => ({ marketId: m.marketId, event: m.eventTitle, title: m.title, icon: m.icon ?? null, closeTime: m.closeTime, startTime: m.startTime ?? null, volume: m.volume,
        coin: m.coin ?? null, span: m.span ?? null, priceToBeat: m.priceToBeat ?? null, live: m.kinds.includes('live'),
        outcomes: [{ label: m.yesLabel ?? 'Yes', token: m.tokens![0], ...side(m.tokens![0]) }, { label: m.noLabel ?? 'No', token: m.tokens![1], ...side(m.tokens![1]) }] }));
      const w = url.searchParams.get('wallet');
      const start = startOf(row.pda);
      if (!isKey(w)) return ok({ markets, start });
      const k = Math.max(0, Math.min(row.rounds - 1, Math.floor((now() - row.start_ts) / row.round_secs)));
      const marks = await predMarks(row, [w], k, false);
      const book = paperBook(row.pda, w, marks);
      const pos = book.pos.map((x) => { const meta = predMeta(x.symbol); return { symbol: x.symbol, market: meta?.market, outcome: meta?.outcome, event: meta?.event, title: meta?.title, label: meta?.label, closeTime: meta?.close_ms, shares: x.size, avg: x.entry, mark: x.mark, value: x.size * x.mark, pnl: x.pnl, bid: meta ? q.get(meta.token)?.bid ?? null : null }; });
      const eq = db.prepare('SELECT start FROM equity WHERE room = ? AND round = ? AND wallet = ?').get(row.pda, k, w) as { start: number | null } | undefined;
      const fills = (db.prepare('SELECT symbol, size, price, round, at_ms, kind, sig FROM paper_fills WHERE room = ? AND wallet = ? ORDER BY id DESC LIMIT 50').all(row.pda, w) as any[]).map((f) => ({ ...f, label: predMeta(f.symbol)?.label, title: predMeta(f.symbol)?.title, event: predMeta(f.symbol)?.event }));
      return ok({ markets, start, cash: book.equity - book.used, equity: book.equity, roundStart: eq?.start ?? null, pos, fills });
    }
    if (p === '/api/arena/pred/history') {
      if (limited(`hist:${ipOf(req)}`, 60, 60_000)) return bad('Too many requests. Slow down a little.', 429);
      const tok = url.searchParams.get('token') ?? '';
      if (!/^\d{10,90}$/.test(tok)) return bad('Bad token.');
      return ok({ history: await pmHistory(tok, url.searchParams.get('interval') === '1d' ? '1d' : '6h') });
    }
    const mk = /^\/api\/arena\/markets\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(p);
    if (mk) {
      const row = roomRow(mk[1]);
      if (!row || row.mode !== 1) return bad('No such picks room.', 404);
      const k = pickRound(row);
      const r0 = row.start_ts + k * row.round_secs, r1 = r0 + row.round_secs;
      if (k >= row.rounds) return ok({ round: k, roundStart: r0, roundEnd: r1, markets: [] });
      if (row.real_bets) {
        const list = [...jupMarkets()].filter((m) => m.closeTime / 1000 > Math.max(r0, now()) && m.closeTime / 1000 <= r1).slice(0, 150)
          .map((m) => ({ marketId: m.marketId, event: m.eventTitle, title: m.title, yes: m.yesLabel ?? 'Yes', no: m.noLabel ?? 'No', closeTime: m.closeTime, icon: m.icon, category: m.category }));
        return ok({ round: k, roundStart: r0, roundEnd: r1, markets: list, real: true });
      }
      const list = pmMarkets().filter((m) => m.closeTime / 1000 > Math.max(r0, now()) && m.closeTime / 1000 <= r1 && m.yesPrice != null && m.yesPrice >= 0.05 && m.yesPrice <= 0.95 && catOk(row, m) && !(m.startTime && (m.startTime < r0 || Math.abs(m.closeTime / 1000 - m.startTime - row.round_secs) > 5)))
        .slice(0, 150)
        .map((m) => ({ marketId: m.marketId, event: m.eventTitle, title: m.title, yes: m.yesLabel ?? 'Yes', no: m.noLabel ?? 'No', closeTime: m.closeTime, icon: m.icon, category: m.category, yesPrice: m.yesPrice }));
      return ok({ round: k, roundStart: r0, roundEnd: r1, markets: list });
    }
    const res = /^\/api\/arena\/results\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(p);
    if (res) { const f = `${DIR}arena-results-${res[1]}.json`; return existsSync(f) ? ok(JSON.parse(readFileSync(f, 'utf8'))) : bad('Not settled yet.', 404); }
    const bal = /^\/api\/arena\/balance\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(p);
    if (bal) {
      const a: any = await rawRpc('getTokenAccountBalance', [await ataOf(bal[1]), { commitment: 'confirmed' }]).catch(() => null);
      return ok({ usd: a?.value?.uiAmount ?? 0 });
    }
    const chatGet = /^\/api\/arena\/chat\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(p);
    if (chatGet && method === 'GET') {
      const after = Number(url.searchParams.get('after') ?? 0) || 0;
      const rows = after
        ? db.prepare('SELECT id, wallet, body, at_ms FROM chat WHERE room = ? AND id > ? ORDER BY id LIMIT 200').all(chatGet[1], after)
        : (db.prepare('SELECT id, wallet, body, at_ms FROM chat WHERE room = ? ORDER BY id DESC LIMIT 100').all(chatGet[1]) as any[]).reverse();
      return ok({ messages: rows });
    }
    if (method !== 'POST') return bad('Not found.', 404);
    const b = await readBody(req);

    // ---- paper trading ----
    if (p === '/api/arena/real/register') {
      if (!isKey(b.wallet)) return bad('Connect a wallet first.');
      return ok(b.transaction ? await phoenixRegisterSend(b.wallet, String(b.transaction)) : await phoenixRegisterIxs(b.wallet));
    }
    if (!REAL_MODE && /^\/api\/arena\/(real|bet)\//.test(p)) return bad('Real money is off in this demo.', 403);
    if (p === '/api/arena/real/order' || p === '/api/arena/real/close' || p === '/api/arena/real/send') {
      const remember = <T extends { instructions: { data: number[] }[] }>(x: T) => {
        const id = randomBytes(8).toString('hex');
        db.prepare('DELETE FROM real_builds WHERE expires_ms < ?').run(Date.now());
        db.prepare('INSERT INTO real_builds (id, room, wallet, datas, expires_ms) VALUES (?, ?, ?, ?, ?)').run(id, String(b.room), String(b.wallet), JSON.stringify(x.instructions.filter((i) => i.data.length >= 8).map((i) => Buffer.from(i.data).toString('base64'))), Date.now() + 120_000);
        return { ...x, build: id };
      };
      if (!isKey(b.wallet)) return bad('Connect a wallet first.');
      const row0 = isKey(b.room) ? roomRow(b.room) : undefined;
      if (!row0 || row0.mode !== 0 || row0.paper) return bad('No such real-money room.', 404);
      const { room: chain, entries } = await chainState(row0.pda);
      const row = syncStart(row0, chain);
      if (!chain || chain.settled || chain.cancelled) return bad('The room is over.');
      const t = now(), k = Math.floor((t - row.start_ts) / row.round_secs);
      if (t < row.start_ts) return bad('Trading opens when the room starts.');
      if (k >= row.rounds) return bad('The room is over.');
      if (!aliveAfter(entries.map((e) => e.player), roundsOf(row.pda)).includes(b.wallet)) return bad('You are not playing in this room.', 403);
      if (p === '/api/arena/real/order') {
        const symbol = String(b.symbol ?? '');
        const mark = (await paperMarks()).get(symbol);
        if (!mark) return bad('Unknown market.');
        if (!allowed(row, symbol)) return bad(`${symbol} is not traded in this room.`);
        const usd = Number(b.usd), lev = Math.round(Number(b.leverage));
        if (!(usd >= 5 && usd <= 100_000)) return bad('Order size is $5 to $100,000.');
        const acct = await phoenixAccount(b.wallet);
        if (!acct.registered) return bad('Create your Phoenix account first (one signature, Phoenix pays for it).');
        if (acct.crossCollateral < usd / lev) return bad(`This order needs $${(usd / lev).toFixed(2)} of margin and $${acct.crossCollateral.toFixed(2)} is free on Phoenix. Deposit USDC on Phoenix first.`);
        return ok(remember(await phoenixHedgeIxs({ authority: b.wallet, symbol, side: b.side === 'sell' ? 'sell' : 'buy', quantity: usd / mark, collateral: usd / lev, leverage: lev, takeProfit: Number(b.tp) > 0 ? Number(b.tp) : undefined, stopLoss: Number(b.sl) > 0 ? Number(b.sl) : undefined })));
      }
      if (p === '/api/arena/real/close') return ok(remember(await phoenixCloseIxs(b.wallet, String(b.symbol ?? ''), Number.isInteger(b.subaccount) ? b.subaccount : undefined)));
      // send: the player's own signed transaction, paid by the player; we only broadcast it and remember it for this room
      const raw = Buffer.from(String(b.tx ?? ''), 'base64');
      if (raw.length < 100 || raw.length > 1232) return bad('Bad transaction.');
      if (feePayerOf(raw) !== b.wallet) return bad('This transaction is not from your wallet.');
      // only what Opposite built for this room counts: every instruction of that build must be in the transaction, once
      const built = db.prepare('DELETE FROM real_builds WHERE id = ? AND room = ? AND wallet = ? RETURNING datas, expires_ms').get(String(b.build ?? ''), row.pda, b.wallet) as { datas: string; expires_ms: number } | undefined;
      if (!built || built.expires_ms < Date.now()) return bad('That order expired. Place it again.');
      if (!(JSON.parse(built.datas) as string[]).every((d) => raw.includes(Buffer.from(d, 'base64')))) return bad('This is not the order Opposite built for this room.');
      const sig = await mainnetRpc<string>('sendTransaction', [raw.toString('base64'), { encoding: 'base64', skipPreflight: false, maxRetries: 3 }]);
      db.prepare('INSERT OR IGNORE INTO real_orders (signature, room, wallet, round, at_ms) VALUES (?, ?, ?, ?, ?)').run(sig, row.pda, b.wallet, k, Date.now());
      liveCache.clear();
      return ok({ signature: sig });
    }

    if (p === '/api/arena/bet/order' || p === '/api/arena/bet/send') {
      if (!isKey(b.wallet)) return bad('Connect a wallet first.');
      const row = isKey(b.room) ? roomRow(b.room) : undefined;
      if (!row?.real_bets) return bad('No such real-bet room.', 404);
      const { entries } = await chainState(row.pda);
      if (!entries.some((e) => e.player === b.wallet)) return bad('Join the room first.');
      if (!aliveAfter(entries.map((e) => e.player), roundsOf(row.pda)).includes(b.wallet)) return bad('You are out of this room.');
      const k = pickRound(row);
      const r0 = row.start_ts + k * row.round_secs, r1 = r0 + row.round_secs;
      if (k >= row.rounds) return bad('No round is left to pick for.');
      if (p === '/api/arena/bet/order') {
        const m = jupMarket(String(b.market ?? ''));
        if (!m) return bad('That market is not open on Jupiter.');
        if (!(m.closeTime / 1000 > Math.max(r0, now()) && m.closeTime / 1000 <= r1)) return bad('Pick a market that ends during this round.');
        const usd = Math.round(Number(b.usd) * 100) / 100;
        const isYes = !!b.isYes;
        const o = await jupBuildOrder({ owner: b.wallet, marketId: m.marketId, isYes, usd }).catch((e) => {
          throw new Error(/insufficient/i.test((e as Error).message) ? `This wallet needs $${usd} of USDC on Solana mainnet (plus a little SOL for fees) for this bet.` : (e as Error).message);
        });
        if (!o.orderPubkey) return bad('Jupiter did not return an order. Try again.');
        const title = `${m.eventTitle}${m.title && m.title !== m.eventTitle ? ` · ${m.title}` : ''} · ${isYes ? m.yesLabel ?? 'Yes' : m.noLabel ?? 'No'}`;
        db.prepare('INSERT OR REPLACE INTO bet_builds (order_key, room, wallet, round, market, is_yes, usd, title, at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(o.orderPubkey, row.pda, b.wallet, k, m.marketId, isYes ? 1 : 0, usd, title, Date.now());
        return ok({ transaction: o.transaction, order: o.orderPubkey, price: o.quote.buyPrice, title });
      }
      // send: the wallet-signed order; it counts as the pick only once it has landed
      const build = db.prepare('SELECT * FROM bet_builds WHERE order_key = ? AND wallet = ? AND room = ?').get(String(b.order ?? ''), b.wallet, row.pda) as any;
      if (!build || build.round !== k) return bad('That order is stale: place the bet again.');
      const raw = Buffer.from(String(b.tx ?? ''), 'base64');
      if (raw.length < 100 || raw.length > 1232) return bad('Bad transaction.');
      if (feePayerOf(raw) !== b.wallet) return bad('This transaction is not from your wallet.');
      if (!raw.includes(Buffer.from(enc.encode(address(build.order_key))))) return bad('This is not the order built for this pick.');
      const sig = await mainnetRpc<string>('sendTransaction', [raw.toString('base64'), { encoding: 'base64', skipPreflight: false, maxRetries: 3 }]);
      db.prepare('UPDATE bet_builds SET sig = ? WHERE order_key = ?').run(sig, build.order_key);
      for (let i = 0; i < 30; i++) {
        await new Promise((r) => setTimeout(r, 1500));
        const st: any = await mainnetRpc('getSignatureStatuses', [[sig]]).catch(() => null);
        const v = st?.value?.[0];
        if (v?.err) return bad('The bet failed on Solana, so no pick was recorded.');
        if (v && v.confirmationStatus !== 'processed') {
          db.prepare('INSERT OR REPLACE INTO picks (room, round, wallet, market, is_yes, title, at_ms, bet_sig, usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(row.pda, k, b.wallet, build.market, build.is_yes, build.title, Date.now(), sig, build.usd);
          return ok({ signature: sig, title: build.title });
        }
      }
      return bad(`The bet was sent (${sig.slice(0, 8)}…) but hasn't confirmed yet. Reload in a minute: it is recorded once Solana confirms it.`);
    }

    // a free Phoenix account at sign-up: Opposite pays the rent, the player signs nothing
    if (p === '/api/arena/real/register-free') {
      if (process.env.SPONSOR !== '1') return bad('Free Phoenix accounts are off.', 404);
      const sess = db.prepare('SELECT wallet, expires_ms FROM chat_sessions WHERE token = ?').get(String(req.headers['x-arena-token'] ?? '')) as { wallet: string; expires_ms: number } | undefined;
      if (!sess || sess.expires_ms < Date.now()) return bad('Sign in first.', 401);
      const w = sess.wallet;
      if ((await phoenixAccount(w)).registered) return ok({ registered: true, already: true });
      if (db.prepare('SELECT 1 FROM sponsored WHERE wallet = ?').get(w)) return bad('Your free Phoenix account is on its way. Reload in a minute.');
      const ip = ipOf(req);
      const day = Date.now() - 86_400_000;
      const PER_IP = 3, PER_DAY = Number(process.env.SPONSOR_DAILY ?? 100);
      if ((db.prepare('SELECT COUNT(*) n FROM sponsored WHERE ip = ? AND at_ms > ?').get(ip, day) as { n: number }).n >= PER_IP) return bad('Free accounts are limited per connection. You can create it yourself for about 0.0084 SOL.', 429);
      if ((db.prepare('SELECT COUNT(*) n FROM sponsored WHERE at_ms > ?').get(day) as { n: number }).n >= PER_DAY) return bad('Today’s free accounts are used up. You can create it yourself for about 0.0084 SOL.', 429);
      // a wallet that has never made a mainnet transaction is a fresh key: those don't get free accounts
      const hist = await mainnetRpc<any[]>('getSignaturesForAddress', [w, { limit: 1 }]).catch(() => []);
      if (!hist.length) return bad('This wallet has no history on Solana mainnet yet. Add some USDC to it first, then try again.');
      if ((await sponsorBalance()) < 15_000_000) return bad('Free account creation is paused. You can create it yourself for about 0.0084 SOL.', 503);
      db.prepare('INSERT INTO sponsored (wallet, ip, at_ms) VALUES (?, ?, ?)').run(w, ip, Date.now());
      try {
        const sig = await sponsorPhoenixAccount(w);
        db.prepare('UPDATE sponsored SET sig = ? WHERE wallet = ?').run(sig, w);
        return ok({ registered: true, signature: sig });
      } catch (e) {
        db.prepare('DELETE FROM sponsored WHERE wallet = ?').run(w);
        return bad((e as Error).message);
      }
    }

    // paper trading on devnet: every action is a memo transaction the player signs; Opposite pays the fee

    if (p === '/api/arena/pred/build') {
      if (!isKey(b.wallet)) return bad('Connect a wallet first.');
      if (limited(`build:${b.wallet}`, 40, 60_000) || limited(`build:${ipOf(req)}`, 120, 60_000)) return bad('Too many orders in a minute. Slow down a little.', 429);
      const row = isKey(b.room) ? roomRow(b.room) : undefined;
      if (!row?.paper || row.mode !== 1) return bad('No such prediction room.', 404);
      const q = predReqOf(b);
      if (typeof q === 'string') return bad(q);
      const why = await predCheck(row, b.wallet, q);
      if (why) return bad(why);
      const m = pmMarket(q.market), meta = predMeta(predSym(q.market, q.outcome));
      const label = meta?.label ?? (q.outcome === 0 ? m?.yesLabel : m?.noLabel) ?? (q.outcome === 0 ? 'Yes' : 'No');
      const name = (meta?.title ?? m?.title ?? q.market).slice(0, 90);
      const tok = meta?.token ?? m?.tokens?.[q.outcome];
      const qt0 = tok ? (await pmQuotes([tok], 1500)).get(tok) : undefined;
      if (qt0) q.px = q.act === 'buy' ? qt0.ask : qt0.bid;
      const nonce = randomBytes(8).toString('hex');
      const what = q.act === 'buy' ? `Buy ${label} $${q.usd} · ${name}` : `Sell ${Math.round(q.frac! * 100)}% ${label} · ${name}`;
      const memo = `Opposite prediction trade ${nonce}: ${what}. Virtual dollars on devnet.`;
      const tx = await build([ix(MEMO, [[address(b.wallet), AccountRole.READONLY_SIGNER]], new TextEncoder().encode(memo))]);
      db.prepare('DELETE FROM paper_pending WHERE expires_ms < ?').run(Date.now());
      db.prepare('INSERT INTO paper_pending (nonce, room, wallet, json, expires_ms) VALUES (?, ?, ?, ?, ?)').run(nonce, row.pda, b.wallet, JSON.stringify({ kind: 'pred', ...q }), Date.now() + 120_000);
      return ok({ tx, nonce, what });
    }
    if (p === '/api/arena/pred/order') {
      if (!isKey(b.wallet)) return bad('Connect a wallet first.');
      const row0 = isKey(b.room) ? roomRow(b.room) : undefined;
      if (!row0?.paper || row0.mode !== 1) return bad('No such prediction room.', 404);
      const raw = Buffer.from(String(b.tx ?? ''), 'base64');
      if (raw.length < 100 || raw.length > 1232 || feePayerOf(raw) !== (await resolverKey()).address || !raw.includes(Buffer.from(String(b.nonce)))) return bad('This is not the transaction built for that order.');
      const pend = db.prepare("DELETE FROM paper_pending WHERE nonce = ? AND room = ? AND wallet = ? AND json LIKE '%\"kind\":\"pred\"%' RETURNING json, expires_ms").get(String(b.nonce ?? ''), row0.pda, b.wallet) as { json: string; expires_ms: number } | undefined;
      if (!pend || pend.expires_ms < Date.now()) return bad('That order expired. Place it again.');
      const q = JSON.parse(pend.json) as PredReq;
      const sig = await sendRaw(raw.toString('base64'));
      const { room: chain } = await chainState(row0.pda);
      const row = syncStart(row0, chain);
      const why = await predCheck(row, b.wallet, q);
      if (why) return bad(`Recorded on devnet but not filled: ${why}`);
      return ok({ signature: sig, message: await predDo(row, b.wallet, q, sig) });
    }
    if (p === '/api/arena/paper/build') {
      if (!isKey(b.wallet)) return bad('Connect a wallet first.');
      if (limited(`build:${b.wallet}`, 30, 60_000) || limited(`build:${ipOf(req)}`, 90, 60_000)) return bad('Too many orders in a minute. Slow down a little.', 429);
      const row = isKey(b.room) ? roomRow(b.room) : undefined;
      if (!row?.paper || row.mode !== 0) return bad('No such paper room.', 404);
      const q = paperReqOf(b);
      if (typeof q === 'string') return bad(q);
      const why = await paperCheck(row, b.wallet, q);
      if (why) return bad(why);
      const nonce = randomBytes(8).toString('hex');
      const what = q.act === 'market' ? `${q.side === 'buy' ? 'Long' : 'Short'} ${q.symbol} $${q.usd} at ${q.lev}x` : q.act === 'limit' ? `Limit ${q.side} ${q.symbol} $${q.usd} at ${q.price}, ${q.lev}x` : q.act === 'close' ? `Close ${q.symbol}` : q.act === 'cancel' ? `Cancel order ${q.id}` : `${q.symbol} take-profit ${q.tp ?? 'none'}, stop ${q.sl ?? 'none'}`;
      const memo = `Opposite paper trade ${nonce}: ${what}${q.act !== 'close' && q.act !== 'cancel' && q.act !== 'tpsl' && (q.tp || q.sl) ? `, TP ${q.tp ?? '-'} SL ${q.sl ?? '-'}` : ''}. Virtual dollars on devnet.`;
      const tx = await build([ix(MEMO, [[address(b.wallet), AccountRole.READONLY_SIGNER]], new TextEncoder().encode(memo))]);
      db.prepare('DELETE FROM paper_pending WHERE expires_ms < ?').run(Date.now());
      db.prepare('INSERT INTO paper_pending (nonce, room, wallet, json, expires_ms) VALUES (?, ?, ?, ?, ?)').run(nonce, row.pda, b.wallet, JSON.stringify(q), Date.now() + 120_000);
      return ok({ tx, nonce, what });
    }
    if (p === '/api/arena/paper/order') {
      if (!isKey(b.wallet)) return bad('Connect a wallet first.');
      const row0 = isKey(b.room) ? roomRow(b.room) : undefined;
      if (!row0?.paper || row0.mode !== 0) return bad('No such paper room.', 404);
      const raw = Buffer.from(String(b.tx ?? ''), 'base64');
      if (raw.length < 100 || raw.length > 1232 || feePayerOf(raw) !== (await resolverKey()).address || !raw.includes(Buffer.from(String(b.nonce)))) return bad('This is not the transaction built for that order.');
      // taken in one statement: two requests with the same nonce can't both get it
      const pend = db.prepare("DELETE FROM paper_pending WHERE nonce = ? AND room = ? AND wallet = ? AND json NOT LIKE '%\"kind\":\"pick\"%' AND json NOT LIKE '%\"kind\":\"pred\"%' RETURNING json, expires_ms").get(String(b.nonce ?? ''), row0.pda, b.wallet) as { json: string; expires_ms: number } | undefined;
      if (!pend || pend.expires_ms < Date.now()) return bad('That order expired. Place it again.');
      const q = JSON.parse(pend.json) as PaperReq;
      // the chain checks the player's signature: an unsigned or forged transaction never lands
      const sig = await sendRaw(raw.toString('base64'));
      const { room: chain } = await chainState(row0.pda);
      const row = syncStart(row0, chain);
      const why = await paperCheck(row, b.wallet, q);
      if (why) return bad(`Recorded on devnet but not filled: ${why}`);
      const msg = await paperDo(row, b.wallet, q, sig);
      return ok({ signature: sig, message: msg });
    }

    // ---- chat: sign a plain message once (not a transaction), then post with the token ----
    if (p === '/api/arena/chat-auth/message') {
      if (!isKey(b.wallet)) return bad('Connect a wallet first.');
      const message = `Sign in to the arena chat.\nThis proves you own this wallet. It is not a transaction and moves no funds.\nwallet: ${b.wallet}\nnonce: ${randomBytes(12).toString('hex')}`;
      db.prepare('INSERT OR REPLACE INTO chat_nonces (wallet, message, expires_ms) VALUES (?, ?, ?)').run(b.wallet, message, Date.now() + 10 * 60_000);
      return ok({ message });
    }
    if (p === '/api/arena/chat-auth/verify') {
      if (!isKey(b.wallet)) return bad('Connect a wallet first.');
      const n = db.prepare('SELECT message, expires_ms FROM chat_nonces WHERE wallet = ?').get(b.wallet) as { message: string; expires_ms: number } | undefined;
      if (!n || n.expires_ms < Date.now()) return bad('The sign-in message expired: try again.');
      if (!verifySig(b.wallet, n.message, String(b.signature ?? ''))) return bad('The signature does not match.', 403);
      db.prepare('DELETE FROM chat_nonces WHERE wallet = ?').run(b.wallet);
      const token = randomBytes(24).toString('base64url');
      db.prepare('INSERT INTO chat_sessions (token, wallet, expires_ms) VALUES (?, ?, ?)').run(token, b.wallet, Date.now() + 14 * 86400_000);
      return ok({ token });
    }
    const chatPost = /^\/api\/arena\/chat\/([1-9A-HJ-NP-Za-km-z]{32,44})$/.exec(p);
    if (chatPost) {
      const sess = db.prepare('SELECT wallet, expires_ms FROM chat_sessions WHERE token = ?').get(String(req.headers['x-arena-token'] ?? '')) as { wallet: string; expires_ms: number } | undefined;
      if (!sess || sess.expires_ms < Date.now()) return bad('Sign in to chat.', 401);
      if (!roomRow(chatPost[1])) return bad('No such room.', 404);
      const body = String(b.body ?? '').replace(/\s+/g, ' ').trim().slice(0, 280);
      if (!body) return bad('Write something first.');
      const last = (db.prepare('SELECT MAX(at_ms) t FROM chat WHERE wallet = ?').get(sess.wallet) as { t: number | null }).t ?? 0;
      if (Date.now() - last < 1500) return bad('Slow down a little.', 429);
      const r = db.prepare('INSERT INTO chat (room, wallet, body, at_ms) VALUES (?, ?, ?, ?)').run(chatPost[1], sess.wallet, body, Date.now());
      return ok({ id: Number(r.lastInsertRowid) });
    }

    if (p === '/api/arena/faucet') {
      if (!isKey(b.wallet)) return bad('Connect a wallet first.');
      const ip = ipOf(req);
      const last = (db.prepare('SELECT at_ms FROM faucet WHERE wallet = ?').get(b.wallet) as { at_ms: number } | undefined)?.at_ms ?? 0;
      if (Date.now() - last < 10 * 60_000 || Date.now() - (faucetIp.get(ip) ?? 0) < 60_000) return bad('Test dollars are handed out once every 10 minutes.', 429);
      // taken before anything is awaited, so parallel requests can't all pass the limit; given back if the send fails
      db.prepare('INSERT OR REPLACE INTO faucet (wallet, at_ms) VALUES (?, ?)').run(b.wallet, Date.now());
      const ipBefore = faucetIp.get(ip);
      faucetIp.set(ip, Date.now());
      if (faucetIp.size > 20_000) faucetIp.clear();
      let sig: string;
      try {
        const r = await resolverKey(), mint = await arenaMint(), ata = await ataOf(b.wallet);
        sig = await sendServer([
          ix(ATA, [[r.address, AccountRole.WRITABLE_SIGNER], [ata, AccountRole.WRITABLE], [address(b.wallet), AccountRole.READONLY], [mint, AccountRole.READONLY], [SYSTEM, AccountRole.READONLY], [TOKEN, AccountRole.READONLY]], new Uint8Array([1])),
          ix(TOKEN, [[mint, AccountRole.WRITABLE], [ata, AccountRole.WRITABLE], [r.address, AccountRole.READONLY_SIGNER]], u8s([7], u64(100n * 10n ** BigInt(DECIMALS)))),
        ]);
      } catch (e) {
        db.prepare('INSERT OR REPLACE INTO faucet (wallet, at_ms) VALUES (?, ?)').run(b.wallet, last);
        if (ipBefore) faucetIp.set(ip, ipBefore); else faucetIp.delete(ip);
        throw e;
      }
      return ok({ signature: sig });
    }

    if (p === '/api/arena/create') {
      if (!isKey(b.wallet)) return bad('Connect a wallet first.');
      const title = String(b.title ?? '').trim().slice(0, 60) || 'Arena room';
      const mode = b.mode === 'picks' ? 1 : 0;
      const entry = Math.round(Number(b.entry) * 100) / 100;
      const maxPlayers = Math.round(Number(b.maxPlayers));
      const roundSecs = Math.round(Number(b.roundMins) * 60);
      const rounds = Math.round(Number(b.rounds));
      // 0 = the host starts it with a button; until then it waits (at most a day, then it starts by itself)
      const hostStart = Number(b.startInMins) === 0;
      // real-money rooms stay off while the product is a devnet demo (REAL_MODE=1 turns them on)
      if (b.paper === false && !REAL_MODE) return bad('Real-money rooms are off in this demo. Create a demo room.');
      // demo unless real money is asked for explicitly (and switched on)
      // demo rooms trade virtual dollars: perps at Phoenix prices, predictions at Polymarket's order book
      const paper = !(REAL_MODE && b.paper === false);
      const realBets = mode === 1 && REAL_MODE && b.paper === false;
      const pickCat = mode === 1 && ['crypto', 'sports', 'live'].includes(String(b.category)) ? String(b.category) : null;
      const bankroll = b.bankroll == null ? PAPER_START : Math.round(Number(b.bankroll) * 100) / 100;
      if (!(bankroll >= MIN_BANKROLL && bankroll <= MAX_BANKROLL)) return bad('Starting balance is any amount from $5 to $1,000,000.');
      if (limited(`create:${ipOf(req)}`, 15, 3_600_000) || limited(`create:${b.wallet}`, 15, 3_600_000)) return bad('Too many rooms created in the last hour. Try again later.', 429);
      if ((db.prepare('SELECT COUNT(*) n FROM rooms WHERE creator = ? AND settle_sig IS NULL AND end_ts > ?').get(b.wallet, now()) as { n: number }).n >= 10) return bad('You have 10 rooms open already. Let some finish first.');
      let marketsJson: string | null = null;
      if (mode === 0 && Array.isArray(b.markets) && b.markets.length) {
        const known = new Set((await deskMarkets()).map((x) => x.symbol));
        const list = [...new Set((b.markets as unknown[]).map(String))].filter((x) => known.has(x));
        if (!list.length || list.length > 30) return bad('Pick 1 to 30 markets, or allow any.');
        marketsJson = JSON.stringify(list);
      }
      // picks rounds start on the clock (:00, :15, …), so each lines up with Polymarket's up/down windows
      const grid = mode === 1 ? (roundSecs <= 3600 && 3600 % roundSecs === 0 ? roundSecs : roundSecs % 3600 === 0 ? 3600 : 0) : 0;
      const rawStart = now() + (hostStart ? 86400 : Math.round(Number(b.startInMins) * 60));
      const startTs = grid ? Math.ceil(rawStart / grid) * grid : rawStart;
      const format = b.format === 'points' ? 'points' : null;
      if (format && mode === 1 && !paper) return bad('Points are for perps rooms and prediction-market rooms.');
      if (format && String(b.payout) === 'even') return bad('With points everyone plays to the end, so an even split would pay everyone: pick a payout table.');
      if (String(b.payout) === 'even' && maxPlayers > 14) return bad('An even split pays at most 14 players: pick a payout table for bigger rooms.');
      if (!(entry >= 1 && entry <= 1000)) return bad('Entry must be between 1 and 1,000 test dollars.');
      if (!(maxPlayers >= 2 && maxPlayers <= 64)) return bad('A room takes 2 to 64 players.');
      const quick = b.unlisted === true; // test rooms only: short rounds to run a whole room in minutes
      const minRound = quick ? 120 : 15 * 60;
      if (!(roundSecs >= minRound && roundSecs <= 7 * 86400)) return bad('Rounds last 15 minutes to 7 days.');
      if (!(rounds >= 1 && rounds <= 10)) return bad('1 to 10 rounds.');
      if (!hostStart && !(Number(b.startInMins) >= 2 && Number(b.startInMins) <= 7 * 1440)) return bad('The room starts 2 minutes to 7 days from now.');
      // payout by place: winner takes all, top 3 (50/30/20), or split evenly among whoever is left
      const PAYOUTS: Record<string, number[]> = { winner: [10000], top3: [5000, 3000, 2000], top5: [4000, 2500, 1500, 1200, 800], even: [] };
      const payout = PAYOUTS[String(b.payout ?? 'top3')];
      if (!payout) return bad('Unknown payout.');
      const pass = String(b.password ?? '');
      if (pass && pass.length < 4) return bad('A password needs at least 4 characters.');
      const endTs = startTs + rounds * roundSecs;
      const id = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
      const roomA = await roomPda(b.wallet, id);
      const r = await resolverKey(), mint = await arenaMint();
      const args = u8s(u64(id), u64(BigInt(Math.round(entry * 10 ** DECIMALS))), u16(maxPlayers), [mode, pass ? 1 : 0], i64(startTs), i64(endTs), i64(mode === 1 ? 86400 : Math.max(3600, Math.min(86400, roundSecs))), u32(payout.length), ...payout.map(u16));
      const tx = await build([ix(ARENA_PROGRAM, [
        [r.address, AccountRole.WRITABLE_SIGNER], [address(b.wallet), AccountRole.READONLY_SIGNER], [mint, AccountRole.READONLY], [roomA, AccountRole.WRITABLE],
        [await vaultPda(roomA), AccountRole.WRITABLE], [TOKEN, AccountRole.READONLY], [SYSTEM, AccountRole.READONLY],
      ], u8s(disc('create_room'), args))]);
      db.prepare(`INSERT OR REPLACE INTO rooms (pda, id, creator, title, mode, entry, max_players, private, pass, start_ts, round_secs, rounds, end_ts, created_ms, host_start, paper, real_bets, markets, unlisted, pick_cat)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(roomA, id.toString(), b.wallet, title, mode, entry, maxPlayers, pass ? 1 : 0, pass ? hashPass(pass) : null, startTs, roundSecs, rounds, endTs, Date.now(), hostStart ? 1 : 0, paper ? 1 : 0, realBets ? 1 : 0, marketsJson, b.unlisted === true ? 1 : 0, pickCat);
      db.prepare('UPDATE rooms SET bankroll = ?, format = ? WHERE pda = ?').run(bankroll, format, roomA);
      return ok({ tx, room: roomA });
    }

    if (p === '/api/arena/join' || p === '/api/arena/leave' || p === '/api/arena/claim' || p === '/api/arena/refund') {
      if (!isKey(b.wallet)) return bad('Connect a wallet first.');
      const row = isKey(b.room) ? roomRow(b.room) : undefined;
      if (!row) return bad('No such room.', 404);
      const r = await resolverKey(), roomA = address(row.pda), player = address(b.wallet), ata = await ataOf(b.wallet);
      const vault = await vaultPda(roomA), entry = await entryPda(roomA, b.wallet);
      if (p === '/api/arena/join') {
        if (isDemo(row)) return bad('This is the demo game: only test players play it. Watch it here, or join a room from the lobby.');
        if (row.pass && limited(`pass:${ipOf(req)}`, 20, 60_000)) return bad('Too many password attempts. Wait a minute.', 429);
        if (row.pass && !(await passOk(String(b.password ?? ''), row.pass))) return bad('Wrong password.', 403);
        const bal: any = await rawRpc('getTokenAccountBalance', [ata, { commitment: 'confirmed' }]).catch(() => null);
        if ((bal?.value?.uiAmount ?? 0) < row.entry) return bad(`You need ${row.entry} test dollars: take some from the faucet first.`);
        const tx = await build([ix(ARENA_PROGRAM, [
          [r.address, AccountRole.WRITABLE_SIGNER], [player, AccountRole.READONLY_SIGNER], [roomA, AccountRole.WRITABLE], [vault, AccountRole.WRITABLE], [ata, AccountRole.WRITABLE],
          [entry, AccountRole.WRITABLE], [row.private ? r.address : ARENA_PROGRAM, row.private ? AccountRole.READONLY_SIGNER : AccountRole.READONLY], [TOKEN, AccountRole.READONLY], [SYSTEM, AccountRole.READONLY],
        ], disc('join'))]);
        return ok({ tx });
      }
      if (p === '/api/arena/leave') {
        return ok({ tx: await build([ix(ARENA_PROGRAM, [[player, AccountRole.READONLY_SIGNER], [r.address, AccountRole.WRITABLE], [roomA, AccountRole.WRITABLE], [vault, AccountRole.WRITABLE], [ata, AccountRole.WRITABLE], [entry, AccountRole.WRITABLE], [TOKEN, AccountRole.READONLY]], disc('leave'))]) });
      }
      const name = p === '/api/arena/claim' ? 'claim' : 'refund';
      return ok({ tx: await build([ix(ARENA_PROGRAM, [[player, AccountRole.READONLY_SIGNER], [roomA, AccountRole.READONLY], [vault, AccountRole.WRITABLE], [ata, AccountRole.WRITABLE], [entry, AccountRole.WRITABLE], [TOKEN, AccountRole.READONLY]], disc(name))]) });
    }

    // devnet demo: the host fills an empty seat with a test player (a fresh server key, paid in test dollars). It trades at random.
    if (p === '/api/arena/bot') {
      if (!isKey(b.wallet)) return bad('Connect a wallet first.');
      const row = isKey(b.room) ? roomRow(b.room) : undefined;
      if (!row) return bad('No such room.', 404);
      if (row.creator !== b.wallet) return bad('Only the host can add a test player.', 403);
      const { room: chain } = await chainState(row.pda, 0);
      if (!chain || chain.cancelled || chain.settled || now() >= chain.startTs) return bad('This room has already started.');
      if (chain.players >= row.max_players) return bad('The room is full.');
      if (limited(`bot:${ipOf(req)}`, 12, 3_600_000)) return bad('Too many test players added in the last hour.', 429);
      // the seat is reserved with no await in between, so parallel requests can't add a fourth
      if ((db.prepare('SELECT COUNT(*) n FROM bots WHERE room = ?').get(row.pda) as { n: number }).n >= 3) return bad('Three test players per room at most.');
      return ok(await addBot(row));
    }

    if (p === '/api/arena/start') {
      if (!isKey(b.wallet)) return bad('Connect a wallet first.');
      const row = isKey(b.room) ? roomRow(b.room) : undefined;
      if (!row) return bad('No such room.', 404);
      if (row.creator !== b.wallet) return bad('Only the host can start the room.', 403);
      const { room: chain } = await chainState(row.pda, 0);
      if (!chain || chain.cancelled || chain.settled || now() >= chain.startTs) return bad('This room has already started.');
      if (chain.players < 2) return bad('A room needs at least two players to start.');
      // the resolver pays the fee; the instruction itself only needs the host
      const tx = await build([ix(ARENA_PROGRAM, [[address(b.wallet), AccountRole.READONLY_SIGNER], [address(row.pda), AccountRole.WRITABLE]], disc('start_now'))]);
      return ok({ tx });
    }

    if (p === '/api/arena/send') {
      const tx = String(b.tx ?? '');
      if (limited(`send:${ipOf(req)}`, 60, 60_000)) return bad('Too many requests. Wait a minute.', 429);
      if (!/^[A-Za-z0-9+/=]{100,3000}$/.test(tx)) return bad('Bad transaction.');
      // only transactions for the arena (and the token programs) go out from here
      const raw = Buffer.from(tx, 'base64');
      if (!raw.includes(Buffer.from(enc.encode(ARENA_PROGRAM)))) return bad('Not an arena transaction.');
      const sig = await sendRaw(tx);
      if (isKey(b.room)) chainCache.delete(b.room);
      return ok({ signature: sig });
    }

    // ---- demo bets: a pick is a devnet transaction the player signs, with a virtual stake at Polymarket's live price ----
    if (p === '/api/arena/pick/build' || p === '/api/arena/pick/order') {
      if (!isKey(b.wallet)) return bad('Connect a wallet first.');
      const row = isKey(b.room) ? roomRow(b.room) : undefined;
      if (!row || row.mode !== 1 || row.paper) return bad('No such picks room.', 404);
      if (row.real_bets) return bad('In this room a pick is a real bet: place it from the room.');
      const check = async (market: string): Promise<string | { k: number; m: NonNullable<ReturnType<typeof pmMarket>> }> => {
        const { entries } = await chainState(row.pda);
        if (!entries.some((e) => e.player === b.wallet)) return 'Join the room first.';
        const k = pickRound(row);
        const r0 = row.start_ts + k * row.round_secs, r1 = r0 + row.round_secs;
        if (k >= row.rounds) return 'No round is left to pick for.';
        if (!aliveAfter(entries.map((e) => e.player), roundsOf(row.pda)).includes(b.wallet)) return 'You are out of this room.';
        const m = pmMarket(market);
        if (!m) return 'That market is no longer open.';
        if (!(m.closeTime && m.closeTime / 1000 > Math.max(r0, now()) && m.closeTime / 1000 <= r1)) return 'Pick a market that ends during this round.';
        if (!catOk(row, m)) return `This room plays ${CAT_NAME[row.pick_cat!]} markets only.`;
        if (m.startTime && m.startTime < r0) return 'This window opens before the round starts, so it can’t be picked for it.';
        return { k, m };
      };
      if (p === '/api/arena/pick/build') {
        if (limited(`build:${b.wallet}`, 30, 60_000) || limited(`build:${ipOf(req)}`, 90, 60_000)) return bad('Too many bets in a minute. Slow down a little.', 429);
        const usd = Math.round(Number(b.usd) * 100) / 100;
        if (!(usd >= 1 && usd <= 1000)) return bad('A demo stake is $1 to $1,000.');
        const c = await check(String(b.market ?? ''));
        if (typeof c === 'string') return bad(c);
        const isYes = !!b.isYes;
        const yes = await pmLivePrice(c.m.marketId);
        if (yes == null) return bad('This market has no live price right now.');
        const price = Math.round((isYes ? yes : 1 - yes) * 10000) / 10000;
        if (!(price >= 0.05 && price <= 0.95)) return bad('This side is almost decided (priced under 5¢ or over 95¢), so it can’t be picked.');
        const side = isYes ? c.m.yesLabel ?? 'Yes' : c.m.noLabel ?? 'No';
        const title = `${c.m.eventTitle}${c.m.title && c.m.title !== c.m.eventTitle ? ` · ${c.m.title}` : ''} · ${side}`;
        const nonce = randomBytes(8).toString('hex');
        // the pick stays secret until its round starts: the memo carries only a commitment, opened in the standings later
        const salt = randomBytes(16).toString('hex');
        const commit = createHash('sha256').update(`${salt}|${c.m.marketId}|${isYes ? 'yes' : 'no'}|${price}|${usd}`).digest('hex');
        const memo = `Opposite demo bet ${nonce}: round ${c.k + 1}, commitment ${commit}. Virtual dollars on devnet; the pick is revealed when the round starts.`;
        const tx = await build([ix(MEMO, [[address(b.wallet), AccountRole.READONLY_SIGNER]], new TextEncoder().encode(memo))]);
        db.prepare('DELETE FROM paper_pending WHERE expires_ms < ?').run(Date.now());
        db.prepare('INSERT INTO paper_pending (nonce, room, wallet, json, expires_ms) VALUES (?, ?, ?, ?, ?)').run(nonce, row.pda, b.wallet, JSON.stringify({ kind: 'pick', k: c.k, market: c.m.marketId, isYes, usd, price, title, salt }), Date.now() + 120_000);
        return ok({ tx, nonce, price, title });
      }
      const raw = Buffer.from(String(b.tx ?? ''), 'base64');
      if (raw.length < 100 || raw.length > 1232 || feePayerOf(raw) !== (await resolverKey()).address || !raw.includes(Buffer.from(String(b.nonce)))) return bad('This is not the transaction built for that bet.');
      const pend = db.prepare("DELETE FROM paper_pending WHERE nonce = ? AND room = ? AND wallet = ? AND json LIKE '%\"kind\":\"pick\"%' RETURNING json, expires_ms").get(String(b.nonce ?? ''), row.pda, b.wallet) as { json: string; expires_ms: number } | undefined;
      const q = pend ? JSON.parse(pend.json) : null;
      if (!pend || pend.expires_ms < Date.now()) return bad('That bet expired. Place it again.');
      // the chain checks the player's signature: an unsigned or forged transaction never lands
      const sig = await sendRaw(raw.toString('base64'));
      const c = await check(q.market);
      if (typeof c === 'string') return bad(`Recorded on devnet but not counted: ${c}`);
      if (c.k !== q.k) return bad('Recorded on devnet but not counted: the round started before it landed.');
      db.prepare('INSERT OR REPLACE INTO picks (room, round, wallet, market, is_yes, title, at_ms, bet_sig, usd, price, salt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(row.pda, c.k, b.wallet, q.market, q.isYes ? 1 : 0, q.title, Date.now(), sig, q.usd, q.price, q.salt ?? null);
      // only this browser can see the pick before the round starts: it gets a key for it
      let key = (db.prepare('SELECT key FROM pick_keys WHERE room = ? AND wallet = ?').get(row.pda, b.wallet) as { key: string } | undefined)?.key;
      if (!key) { key = randomBytes(16).toString('hex'); db.prepare('INSERT INTO pick_keys (room, wallet, key) VALUES (?, ?, ?)').run(row.pda, b.wallet, key); }
      return ok({ key, signature: sig, round: c.k, title: q.title, message: `Bet placed: $${q.usd} at ${(q.price * 100).toFixed(1)}¢, pays $${(q.usd / q.price).toFixed(2)} if right.` });
    }
    return bad('Not found.', 404);
  } catch (e) {
    return bad((e as Error).message, 400);
  }
}

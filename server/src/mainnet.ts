const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// mainnet: Phoenix orders are real; the arena's own program and test dollars stay on devnet (ARENA_RPC)
const RPC_URL = process.env.RPC_URL || 'https://api.mainnet-beta.solana.com';
const IS_PUBLIC = RPC_URL.includes('api.mainnet-beta.solana.com');
let lastCall = 0;

/** JSON-RPC call. Paces itself on the public endpoint (~1 req / 1.1s). */
export async function rpc<T = any>(method: string, params: unknown[]): Promise<T> {
  for (let attempt = 0; attempt < 4; attempt++) {
    if (IS_PUBLIC) {
      const wait = lastCall + 1100 - Date.now();
      if (wait > 0) await sleep(wait);
      lastCall = Date.now();
    }
    const r = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(60_000),
    });
    if (r.status === 429) {
      await sleep(2000 * (attempt + 1));
      continue;
    }
    const d: any = await r.json();
    if (d.error) {
      if (d.error.code === 429 || /rate/i.test(d.error.message)) {
        await sleep(2000 * (attempt + 1));
        continue;
      }
      throw new Error(`rpc ${method}: ${d.error.message}`);
    }
    return d.result as T;
  }
  throw new Error(`rpc ${method}: rate limited`);
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function b58encode(buf: Uint8Array): string {
  let zeros = 0;
  while (zeros < buf.length && buf[zeros] === 0) zeros++;
  const digits: number[] = [];
  for (let i = zeros; i < buf.length; i++) {
    let carry = buf[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  return '1'.repeat(zeros) + digits.reverse().map((d) => B58[d]).join('');
}

export const pubkeyAt = (buf: Buffer, off: number) => b58encode(buf.subarray(off, off + 32));

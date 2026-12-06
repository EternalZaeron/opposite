/** Arena server: the room API, the round loop, and the built site. */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { arenaRoute, startArena } from './arena.ts';
import { startSources } from './sources.ts';
import { startJupCatalog } from './jupcat.ts';

const PORT = Number(process.env.PORT ?? 8790);
const WEB = fileURLToPath(new URL('../../web/dist/', import.meta.url));
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.json': 'application/json', '.ico': 'image/x-icon', '.webp': 'image/webp' };

function send(res: ServerResponse, code: number, body: unknown) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}
async function readBody(req: IncomingMessage): Promise<any> {
  let n = 0; const parts: Buffer[] = [];
  for await (const c of req) { n += c.length; if (n > 64_000) throw new Error('Request too large.'); parts.push(c); }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8') || '{}'); } catch { return {}; }
}
async function serveStatic(res: ServerResponse, path: string) {
  let file = normalize(join(WEB, decodeURIComponent(path)));
  if (!file.startsWith(WEB)) file = join(WEB, 'index.html');
  try { if (!(await stat(file)).isFile()) file = join(WEB, 'index.html'); } catch { file = join(WEB, 'index.html'); }
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': file.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache' });
    res.end(data);
  } catch { res.writeHead(404); res.end('Build the site first: cd web && npm run build'); }
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) {
      const out = await arenaRoute(req, url, readBody);
      return out ? send(res, out.code, out.body) : send(res, 404, { error: 'Not found.' });
    }
    await serveStatic(res, url.pathname);
  } catch (e) { send(res, 500, { error: (e as Error).message }); }
}).listen(PORT, () => console.log(`arena on :${PORT}`));

startSources();
startArena();
if (process.env.JUP_API_KEY) startJupCatalog().catch((e) => console.warn('jupiter catalogue', (e as Error).message));

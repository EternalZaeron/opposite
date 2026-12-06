/**
 * Jupiter Prediction is geo-restricted. When Opposite runs behind a CDN that reports the visitor's
 * country (Cloudflare `cf-ipcountry`, Vercel `x-vercel-ip-country`), order building is refused for
 * restricted countries, so a hosted server never relays orders Jupiter would refuse the user directly.
 * Override with JUP_BLOCKED_COUNTRIES (comma-separated ISO codes).
 */
import type { IncomingMessage } from 'node:http';

const BLOCKED = new Set(
  (process.env.JUP_BLOCKED_COUNTRIES ?? 'US,KR,NL,FR,GB,CU,IR,KP,SY,RU,BY').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
);

export function geoBlocked(req: IncomingMessage): boolean {
  const c = String(req.headers['cf-ipcountry'] ?? req.headers['x-vercel-ip-country'] ?? '').toUpperCase();
  return !!c && BLOCKED.has(c);
}

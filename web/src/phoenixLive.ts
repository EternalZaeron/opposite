import { useEffect, useState } from 'react';

/** the candle being formed right now, straight from Phoenix's public socket (about once a second) */
export interface LiveBar { t: number; o: number; h: number; l: number; c: number }
const WS = 'wss://perp-api.phoenix.trade/v1/ws';

export function useLiveCandle(symbol: string, tf: string): LiveBar | null {
  const [bar, setBar] = useState<LiveBar | null>(null);
  useEffect(() => {
    setBar(null);
    let ws: WebSocket | null = null, alive = true, retry = 0, timer = 0;
    const sub = { channel: 'candles', symbol, timeframe: tf };
    const open = () => {
      if (!alive) return;
      ws = new WebSocket(WS);
      ws.onopen = () => { retry = 0; ws!.send(JSON.stringify({ type: 'subscribe', subscription: sub })); };
      ws.onmessage = (e) => {
        try {
          const m = JSON.parse(String(e.data));
          if (m.channel !== 'candle' || m.symbol !== symbol || m.timeframe !== tf) return;
          const c = m.candle;
          const t0 = Number(c.time);
          const v = { t: t0 > 1e12 ? Math.floor(t0 / 1000) : t0, o: Number(c.markOpen), h: Number(c.markHigh), l: Number(c.markLow), c: Number(c.markClose) };
          if (v.t > 0 && v.c > 0) setBar(v);
        } catch { /* not ours */ }
      };
      // dropped: back off and reconnect; the 5-second poll keeps the chart going meanwhile
      ws.onclose = () => { if (alive) timer = window.setTimeout(open, Math.min(30_000, 1000 * 2 ** retry++)); };
    };
    open();
    return () => { alive = false; clearTimeout(timer); ws?.close(); };
  }, [symbol, tf]);
  return bar;
}

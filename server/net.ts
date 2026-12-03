// P2 B3: Node fetch for local demo hosts. Chrome resolves *.localhost to 127.0.0.1 by itself, Node's resolver (and
// Windows' hosts lookup) usually does not, so `fetch('http://kortkongen.localhost:8088/__test/orders')` fails in Node.
// localFetch() rewrites *.localhost to 127.0.0.1 and keeps the original name in the Host header, which the demo
// servers use to tell shops apart. Exported for B4 (evals) and tests. Other URLs pass through unchanged.
import http from 'node:http';

/** `http://shop.localhost:8088/x` → { url: 'http://127.0.0.1:8088/x', host: 'shop.localhost:8088' }; else null. */
export function localTarget(input: string | URL): { url: string; host: string } | null {
  let u: URL;
  try { u = new URL(String(input)); } catch { return null; }
  const h = u.hostname.toLowerCase();
  if (h !== 'localhost' && !h.endsWith('.localhost')) return null;
  const host = u.host;
  u.hostname = '127.0.0.1';
  return { url: u.toString(), host };
}

/**
 * fetch() that works for *.localhost in Node. Node's fetch (undici) forbids setting Host, so those requests go through
 * node:http instead and come back as a standard Response.
 */
export async function localFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  const t = localTarget(input);
  if (!t) return fetch(input, init);
  const headers = new Headers(init.headers);
  headers.set('host', t.host);
  const body = init.body === undefined || init.body === null ? undefined
    : typeof init.body === 'string' ? init.body
    : init.body instanceof Uint8Array ? init.body
    : init.body instanceof ArrayBuffer ? new Uint8Array(init.body)
    : String(init.body);
  return new Promise<Response>((resolve, reject) => {
    const req = http.request(t.url, { method: init.method ?? 'GET', headers: Object.fromEntries(headers.entries()), signal: init.signal ?? undefined }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const h = new Headers();
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(', ') : String(v));
        const status = res.statusCode ?? 0;
        const nullBody = status === 204 || status === 304 || (init.method ?? 'GET').toUpperCase() === 'HEAD';
        resolve(new Response(nullBody ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage ?? '', headers: h }));
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

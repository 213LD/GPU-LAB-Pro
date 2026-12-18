import http from 'http';
import https from 'https';
import { URL } from 'url';
import { app, net } from 'electron';

export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PAGE_HEADERS: Record<string, string> = {
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
};

export function httpGetText(urlStr: string, headers: Record<string, string> = {}, timeoutMs = 12000): Promise<string> {
  return new Promise((resolve, reject) => {
    const requestUrl = (target: string, redirectsLeft: number) => {
      const parsed = new URL(target);
      const client = parsed.protocol === 'https:' ? https : http;
      const req = client.request(
        parsed,
        {
          method: 'GET',
          headers: {
            'User-Agent': DEFAULT_UA,
            Accept: 'text/html,application/json,application/xml;q=0.9,*/*;q=0.8',
            ...headers,
          },
          timeout: timeoutMs,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
            const nextUrl = new URL(res.headers.location, parsed).toString();
            res.resume();
            requestUrl(nextUrl, redirectsLeft - 1);
            return;
          }
          if (status < 200 || status >= 400) {
            res.resume();
            reject(new Error(`HTTP ${status} from ${parsed.hostname}`));
            return;
          }
          const chunks: Buffer[] = [];
          res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
          res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
          res.on('error', reject);
        }
      );
      req.on('timeout', () => {
        req.destroy(new Error(`Request timeout (${timeoutMs}ms)`));
      });
      req.on('error', reject);
      req.end();
    };
    requestUrl(urlStr, 5);
  });
}

/**
 * Electron's net module runs on Chromium's network stack: Chrome's TLS fingerprint and the system
 * proxy. Vendor bot protection (Intel's Akamai) refuses Node's https client but accepts this.
 * Outside a ready Electron main process (plain-Node scripts) `electron` resolves to a path string,
 * so this returns null and callers fall back to Node https.
 */
function chromiumNet(): typeof net | null {
  try {
    if (app && typeof app.isReady === 'function' && app.isReady() && net && typeof net.fetch === 'function') {
      return net;
    }
  } catch {
    // not running inside Electron
  }
  return null;
}

/**
 * Fetch an official vendor web page as text. Throws on network errors and non-2xx responses.
 * Uses Chromium's stack when available and falls back to Node https if that request fails.
 */
export async function fetchOfficialPage(url: string, timeoutMs = 20000): Promise<string> {
  const chromium = chromiumNet();
  if (!chromium) {
    return httpGetText(url, PAGE_HEADERS, timeoutMs);
  }
  try {
    return await fetchViaChromium(chromium, url, timeoutMs);
  } catch (chromiumErr) {
    try {
      return await httpGetText(url, PAGE_HEADERS, timeoutMs);
    } catch {
      throw chromiumErr;
    }
  }
}

async function fetchViaChromium(chromium: typeof net, url: string, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Electron's default User-Agent carries an "Electron/x" token, and AMD's EdgeOne front resets
    // those HTTP/2 streams (net::ERR_HTTP2_PROTOCOL_ERROR); a plain Chrome UA is served normally.
    const res = await chromium.fetch(url, {
      headers: { ...PAGE_HEADERS, 'User-Agent': DEFAULT_UA },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
    }
    return await res.text();
  } catch (err) {
    if (controller.signal.aborted) throw new Error(`Request timeout (${timeoutMs}ms)`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const pageCache = new Map<string, { at: number; body: Promise<string> }>();

/**
 * fetchOfficialPage with an in-memory cache. The promise itself is cached so concurrent callers
 * share one request; failures are evicted so the next call retries.
 */
export function fetchOfficialPageCached(url: string, ttlMs: number, timeoutMs?: number): Promise<string> {
  const hit = pageCache.get(url);
  if (hit && Date.now() - hit.at < ttlMs) return hit.body;
  const body = fetchOfficialPage(url, timeoutMs);
  pageCache.set(url, { at: Date.now(), body });
  body.catch(() => {
    if (pageCache.get(url)?.body === body) pageCache.delete(url);
  });
  return body;
}

/**
 * Simple in-memory sliding-window rate limiter for metaCAMPUS API routes.
 *
 * Suitable for single-instance demo / staging. For multi-instance production,
 * swap the store for Redis / Upstash (@upstash/ratelimit).
 */

interface Bucket {
  timestamps: number[];
}

const store = new Map<string, Bucket>();

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  resetMs: number;
}

/**
 * @param key   - usually IP or wallet address
 * @param limit - max requests in the window
 * @param windowMs - window length in milliseconds
 */
export function rateLimit(
  key: string,
  limit: number = 60,
  windowMs: number = 60_000
): RateLimitResult {
  const now = Date.now();
  const bucket = store.get(key) || { timestamps: [] };

  // Drop timestamps outside the window
  bucket.timestamps = bucket.timestamps.filter((t) => now - t < windowMs);

  if (bucket.timestamps.length >= limit) {
    store.set(key, bucket);
    const oldest = bucket.timestamps[0] || now;
    return {
      allowed: false,
      remaining: 0,
      resetMs: windowMs - (now - oldest),
    };
  }

  bucket.timestamps.push(now);
  store.set(key, bucket);

  // Opportunistic cleanup to avoid unbounded growth
  if (store.size > 10_000) {
    for (const [k, b] of store) {
      if (b.timestamps.every((t) => now - t >= windowMs)) {
        store.delete(k);
      }
    }
  }

  return {
    allowed: true,
    remaining: limit - bucket.timestamps.length,
    resetMs: windowMs,
  };
}

/** True while key has fewer than limit hits in the window. Reads only; does not count a hit. */
export function peekRateLimit(key: string, limit: number, windowMs: number = 60_000): boolean {
  const now = Date.now();
  const bucket = store.get(key);
  if (!bucket) return true;
  return bucket.timestamps.filter((t) => now - t < windowMs).length < limit;
}

export interface ApiRateLimitPolicy {
  /** Own bucket name (the key is bucket + ':' + client IP), or null for the shared per-IP bucket. */
  bucket: string | null;
  limit: number;
}

/**
 * Which per-IP bucket and limit an /api request counts against. Separate buckets keep the browser's
 * status polling (every 2.5 s while the QR is open) from starving the admin-session check, the
 * challenge and the callback:
 *   treasury-poll       GET  /api/auth/treasury/status     60 a minute
 *   treasury-challenge  POST /api/auth/treasury/challenge  10 a minute
 *   treasury-callback   POST /api/auth/treasury/callback   20 a minute (the route also limits failures per sid)
 *   admin-session       /api/auth/admin-session            60 a minute
 * The mC Wallet sign-in poll and everything else non-privileged share the general 60 a minute;
 * other /api/auth/* and the privileged admin APIs share 20 a minute. Counters are in memory, so they
 * are per server instance (on Vercel, per function instance), not global.
 */
export function apiRateLimitPolicy(pathname: string, method: string): ApiRateLimitPolicy {
  const m = method.toUpperCase();
  if (pathname === '/api/auth/treasury/status' && m === 'GET') return { bucket: 'treasury-poll', limit: 60 };
  if (pathname === '/api/auth/treasury/challenge') return { bucket: 'treasury-challenge', limit: 10 };
  if (pathname === '/api/auth/treasury/callback') return { bucket: 'treasury-callback', limit: 20 };
  if (pathname === '/api/auth/admin-session') return { bucket: 'admin-session', limit: 60 };
  const privileged =
    pathname.startsWith('/api/approve-university') ||
    pathname.startsWith('/api/reject-university') ||
    pathname.startsWith('/api/university-signups') ||
    pathname.startsWith('/api/storage/') ||
    pathname.startsWith('/api/update-transcript') ||
    pathname.startsWith('/api/blockchain/approve-badge') ||
    pathname.startsWith('/api/blockchain/mint-badge') ||
    // The browser polls the mC Wallet sign-in status every few seconds; keep that on the general limit.
    (pathname.startsWith('/api/auth/') && !(pathname === '/api/auth/mc-wallet/session' && m === 'GET'));
  return { bucket: null, limit: privileged ? 20 : 60 };
}

/** Rate-limit key for the global /api limiter. Same trusted IP rules as trustedClientIp(). */
export function clientKey(request: Request): string {
  return trustedClientIp(request);
}

/**
 * Client IP for rate limiting that a caller cannot spoof.
 * On Vercel (VERCEL=1) the platform sets x-real-ip itself, so use only that.
 * Elsewhere, proxy headers are trusted only when TRUST_PROXY_HEADERS=true
 * (you run behind a proxy that overwrites them). When TRUST_PROXY_HEADERS is not true,
 * every request shares one bucket ('untrusted-shared'), so one caller can use up the limit
 * for everyone; this is safe for local dev but not for a public deployment behind a proxy
 * that is not Vercel.
 */
export function trustedClientIp(request: Request): string {
  const realIp = request.headers.get('x-real-ip')?.trim();
  if (process.env.VERCEL === '1') {
    return realIp || 'vercel-unknown';
  }
  if (process.env.TRUST_PROXY_HEADERS === 'true') {
    const forwarded = request.headers.get('x-forwarded-for');
    // The rightmost hop is the one the trusted proxy added; earlier entries can be set by the caller.
    const hops = forwarded ? forwarded.split(',').map((h) => h.trim()).filter(Boolean) : [];
    return realIp || hops[hops.length - 1] || 'proxy-unknown';
  }
  return 'untrusted-shared';
}

/**
 * Per-route rate-limit buckets for the campus Treasury sign-in (middleware, in memory, no network):
 * the browser's status poll (every 2.5 s while the QR is open) no longer starves admin-session, the
 * challenge or the callback, because each has its own bucket per client IP.
 *
 *   treasury-poll 60 a minute, treasury-challenge 10, treasury-callback 20, admin-session 60 (own bucket);
 *   the general 60 and the privileged 20 are unchanged for everything else.
 *
 * The counters are per server instance (in memory); on Vercel each function instance counts on its own.
 *
 *   node --import tsx scripts/admin/check-rate-limits.ts
 */
import { NextRequest } from 'next/server'
import { apiRateLimitPolicy, peekRateLimit, rateLimit } from '../../lib/rate-limit'

let failures = 0
const ok = (cond: boolean, label: string, extra = '') => {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + label + (extra ? '  ' + extra : ''))
  if (!cond) failures++
}

process.env.TRUST_PROXY_HEADERS = 'true'
delete process.env.VERCEL
delete process.env.DEMO_READ_ONLY

async function main() {
  const { middleware } = await import('../../middleware')
  let n = 0
  const hit = async (method: string, path: string, ip: string) => {
    n++
    const res = await middleware(new NextRequest('http://localhost' + path, { method, headers: { 'x-real-ip': ip, 'content-type': 'application/json' } }))
    return res.status
  }
  const burst = async (method: string, path: string, ip: string, times: number) => {
    const codes: number[] = []
    for (let i = 0; i < times; i++) codes.push(await hit(method, path, ip))
    return codes
  }
  const limited = (codes: number[]) => codes.filter((c) => c === 429).length

  // Policy table.
  const p = apiRateLimitPolicy
  ok(p('/api/auth/treasury/status', 'GET').bucket === 'treasury-poll' && p('/api/auth/treasury/status', 'GET').limit === 60, 'policy: status poll → treasury-poll, 60 a minute')
  ok(p('/api/auth/treasury/challenge', 'POST').bucket === 'treasury-challenge' && p('/api/auth/treasury/challenge', 'POST').limit === 10, 'policy: challenge → treasury-challenge, 10 a minute')
  ok(p('/api/auth/treasury/callback', 'POST').bucket === 'treasury-callback' && p('/api/auth/treasury/callback', 'POST').limit === 20, 'policy: callback → treasury-callback, 20 a minute')
  ok(p('/api/auth/admin-session', 'GET').bucket === 'admin-session' && p('/api/auth/admin-session', 'GET').limit === 60, 'policy: admin-session → its own bucket, 60 a minute')
  ok(p('/api/auth/challenge', 'POST').bucket === null && p('/api/auth/challenge', 'POST').limit === 20, 'policy: other /api/auth/* stay on the privileged 20')
  ok(p('/api/auth/mc-wallet/session', 'GET').limit === 60 && p('/api/students', 'GET').limit === 60 && p('/api/storage/save', 'POST').limit === 20, 'policy: mC Wallet poll and general routes 60; storage 20 (unchanged)')

  // A poll loop (the QR open for 5 minutes polls ~120 times) does not starve the others.
  const IP = '192.0.2.10'
  const polls = await burst('GET', '/api/auth/treasury/status?sid=' + 'a'.repeat(32), IP, 100)
  ok(polls.slice(0, 60).every((c) => c !== 429) && limited(polls.slice(60)) === 40, 'poll loop: 60 polls a minute pass, the rest get 429', 'limited=' + limited(polls))
  const adminSession = await burst('GET', '/api/auth/admin-session', IP, 5)
  ok(limited(adminSession) === 0, 'poll loop: admin-session is not starved (own bucket)', adminSession.join(','))
  const challenges = await burst('POST', '/api/auth/treasury/challenge', IP, 10)
  ok(limited(challenges) === 0, 'poll loop: the challenge is not starved (own bucket, 10 a minute)', challenges.join(','))
  ok((await hit('POST', '/api/auth/treasury/challenge', IP)) === 429, 'challenge: the 11th in a minute → 429')
  const callbacks = await burst('POST', '/api/auth/treasury/callback', IP, 20)
  ok(limited(callbacks) === 0, 'poll loop: the callback is not starved (own bucket, 20 a minute)', callbacks.join(','))
  ok((await hit('POST', '/api/auth/treasury/callback', IP)) === 429, 'callback: the 21st in a minute → 429')
  ok((await hit('GET', '/api/auth/admin-session', IP)) !== 429, 'after all of that, admin-session still answers')

  // Another client IP has its own counters.
  ok((await hit('GET', '/api/auth/treasury/status?sid=x', '192.0.2.11')) !== 429 && (await hit('POST', '/api/auth/treasury/challenge', '192.0.2.11')) !== 429, 'another client IP is unaffected')

  // Admin-session traffic (every page load) cannot starve the poll or the challenge either.
  const IP2 = '192.0.2.12'
  const heavy = await burst('GET', '/api/auth/admin-session', IP2, 70)
  ok(limited(heavy.slice(0, 60)) === 0 && limited(heavy.slice(60)) === 10, 'admin-session: 60 a minute on its own bucket', 'limited=' + limited(heavy))
  ok((await hit('GET', '/api/auth/treasury/status?sid=x', IP2)) !== 429 && (await hit('POST', '/api/auth/treasury/challenge', IP2)) !== 429, 'admin-session traffic does not starve the poll or the challenge')

  // The general bucket and the privileged 20 are unchanged.
  const IP3 = '192.0.2.13'
  const priv = await burst('POST', '/api/auth/challenge', IP3, 22)
  ok(limited(priv.slice(0, 20)) === 0 && limited(priv.slice(20)) === 2, 'unchanged: other /api/auth/* routes are still 20 a minute')

  // Per-sid failure counter helpers.
  const key = 'rate-test-sid'
  ok(peekRateLimit(key, 3), 'peek: a fresh key may be tried')
  rateLimit(key, 3); rateLimit(key, 3)
  ok(peekRateLimit(key, 3), 'peek: does not count a hit and 2 of 3 is still allowed')
  rateLimit(key, 3)
  ok(!peekRateLimit(key, 3), 'peek: after 3 hits the key is blocked')
  console.log('(requests made: ' + n + ')')
}

main()
  .catch((e) => {
    console.error(e)
    failures++
  })
  .finally(() => {
    console.log(failures ? '\n' + failures + ' check(s) FAILED' : '\nAll checks passed')
    process.exit(failures ? 1 : 0)
  })

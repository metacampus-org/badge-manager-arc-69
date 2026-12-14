/**
 * DEMO_READ_ONLY: run the app as a public, read-only demo (for example on Vercel,
 * where the disk is read-only). Off unless DEMO_READ_ONLY=true.
 *
 * When on, middleware answers every write to /api/* with 503 and `readOnly: true`,
 * except the sign-in, verify, academic-catalog, student, and treasury-queue
 * routes below. Campus, department, course, student and treasury-queue writes
 * stay open so the demo can use a writable catalog (local SQLite, or later
 * Neon via DATABASE_URL). On-chain and badge-mint paths stay blocked, and so
 * does setting a campus Treasury address (/api/admin/campuses/:id/treasury).
 * Treasury sign-in (/api/auth/treasury/*) stays open; Approve and Record seal
 * (/api/badge-requests/*) stay blocked.
 * Edge-safe: no Node imports, so middleware can use it.
 */

export const DEMO_READ_ONLY_MESSAGE =
  'This is a read-only demo of metaCAMPUS. Saving and editing are turned off.';

export function isDemoReadOnly(): boolean {
  return (process.env.DEMO_READ_ONLY || '').trim().toLowerCase() === 'true';
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Write-method API routes that stay open in read-only mode. */
const ALLOWED_WRITE_PREFIXES = [
  '/api/auth/',
  '/api/blockchain/verify-badge',
  '/api/curriculum/validate/',
  // Academic catalog (campuses, departments, courses) is writable even in the
  // public demo. Do not widen this to all of /api/admin — badge-request
  // chain routes under /api/admin must stay blocked.
  '/api/admin/campuses',
  '/api/admin/departments',
  '/api/admin/courses',
  '/api/students',
  '/api/treasury',
];

// Exact paths allowed to write in read-only mode. The university sign-up
// form only sends a notification email there; its route skips the SQLite write.
const ALLOWED_WRITE_PATHS = new Set(['/api/university-signup']);

// Writes blocked even under an allowed prefix: the campus Treasury address.
const BLOCKED_WRITE_PATTERNS = [/^\/api\/admin\/campuses\/[^/]+\/treasury\/?$/];

export function isBlockedInReadOnly(pathname: string, method: string): boolean {
  if (!pathname.startsWith('/api/')) return false;
  if (READ_METHODS.has(method.toUpperCase())) return false;
  if (BLOCKED_WRITE_PATTERNS.some((re) => re.test(pathname))) return true;
  if (ALLOWED_WRITE_PATHS.has(pathname.replace(/\/$/, ''))) return false;
  return !ALLOWED_WRITE_PREFIXES.some(
    (p) => pathname === p.replace(/\/$/, '') || pathname.startsWith(p)
  );
}

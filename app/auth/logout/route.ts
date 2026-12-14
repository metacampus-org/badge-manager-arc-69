import type { NextRequest } from 'next/server';
import {
  ADMIN_COOKIE_NAME,
  clearCookie,
  isTrustedLogoutPost,
  redirectTo,
} from '@/lib/admin-google-auth';
import { logoutConfirmPage, logoutRejectedPage } from '@/lib/admin-auth-pages';
import { TREASURY_AUTH_COOKIE } from '@/lib/treasury-messages';

export const dynamic = 'force-dynamic';

/** Confirm only. Never clears the session cookie. */
export async function GET() {
  return logoutConfirmPage('/auth/logout');
}

/** Clears the session cookie and the campus Treasury sign-in cookie after a same-origin Origin or Sec-Fetch-Site check. */
export async function POST(request: NextRequest) {
  if (!isTrustedLogoutPost(request)) {
    return logoutRejectedPage();
  }
  const res = redirectTo('/', 303);
  clearCookie(res, ADMIN_COOKIE_NAME, '/');
  clearCookie(res, TREASURY_AUTH_COOKIE, '/');
  return res;
}

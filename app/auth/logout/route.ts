import type { NextRequest } from 'next/server';
import {
  ADMIN_COOKIE_NAME,
  clearCookie,
  isTrustedLogoutPost,
  redirectTo,
} from '@/lib/admin-google-auth';
import { logoutConfirmPage, logoutRejectedPage } from '@/lib/admin-auth-pages';
import { TREASURY_AUTH_COOKIE, TREASURY_LOGIN_COOKIE, TREASURY_LOGIN_PENDING_COOKIE } from '@/lib/treasury-messages';
import { verifyTreasuryLoginCookieSync } from '@/lib/treasury-login';
import { getTreasuryLoginSessionRepo } from '@/lib/treasury-login-store';

export const dynamic = 'force-dynamic';

/** Confirm only. Never clears the session cookie. */
export async function GET() {
  return logoutConfirmPage('/auth/logout');
}

/** Clears the session cookie and the campus Treasury sign-in and login cookies after a same-origin Origin or Sec-Fetch-Site check. */
export async function POST(request: NextRequest) {
  if (!isTrustedLogoutPost(request)) {
    return logoutRejectedPage();
  }
  // End the Treasury login on the server too, so a copied mc_treasury_login cookie stops working.
  const login = verifyTreasuryLoginCookieSync(request.cookies.get(TREASURY_LOGIN_COOKIE)?.value);
  if (login) {
    try {
      await (await getTreasuryLoginSessionRepo()).end(login.loginId);
    } catch (error) {
      console.error('logout: could not end the Treasury login:', error);
    }
  }
  const res = redirectTo('/', 303);
  clearCookie(res, ADMIN_COOKIE_NAME, '/');
  clearCookie(res, TREASURY_AUTH_COOKIE, '/');
  clearCookie(res, TREASURY_LOGIN_COOKIE, '/');
  clearCookie(res, TREASURY_LOGIN_PENDING_COOKIE, '/api/auth/treasury');
  return res;
}

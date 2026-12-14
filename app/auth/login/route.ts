import type { NextRequest } from 'next/server';
import { ADMIN_COOKIE_NAME, verifyAdminTokenString } from '@/lib/admin-session-token';
import { getAuthSessionSecret } from '@/lib/admin-session-sign';
import {
  getGoogleCredentials,
  redirectTo,
  requestOrigin,
  resolveRedirectUri,
  sanitizeReturnTo,
} from '@/lib/admin-google-auth';
import { notConfiguredPage, renderAuthPage } from '@/lib/admin-auth-pages';
import { TREASURY_LOGIN_COOKIE } from '@/lib/treasury-messages';
import { verifyTreasuryLoginToken } from '@/lib/treasury-login-token';

/** Label of the Treasury-only sign-in entry point, next to Google. */
const TREASURY_LOGIN_ENTRY_LABEL = 'Sign in with mC Badge Manager App (campus Treasury)';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const returnTo = sanitizeReturnTo(request.nextUrl.searchParams.get('returnTo'));

  const token = request.cookies.get(ADMIN_COOKIE_NAME)?.value;
  if (token && (await verifyAdminTokenString(token)).ok) {
    return redirectTo(returnTo);
  }

  if (!token && (await verifyTreasuryLoginToken(request.cookies.get(TREASURY_LOGIN_COOKIE)?.value))) {
    return redirectTo('/university-admin');
  }

  // A Treasury-only login needs AUTH_SESSION_SECRET only; Google also needs its credentials.
  if (!getAuthSessionSecret()) {
    return notConfiguredPage();
  }
  const googleReady = Boolean(getGoogleCredentials() && resolveRedirectUri(requestOrigin(request)));

  return renderAuthPage({
    status: 200,
    heading: 'Sign in to manage badges',
    subtitle: googleReady
      ? 'Sign in with an allowlisted Google account, or as your campus Treasury with mC Badge Manager App to manage that one campus.'
      : 'Sign in as your campus Treasury with mC Badge Manager App to manage that one campus.',
    actions: [
      ...(googleReady
        ? [
            {
              href: `/auth/google?returnTo=${encodeURIComponent(returnTo)}`,
              label: 'Sign in with Google',
            },
          ]
        : []),
      { href: '/auth/treasury-login', label: TREASURY_LOGIN_ENTRY_LABEL, secondary: googleReady },
      { href: '/', label: 'Return to home', secondary: true },
    ],
  });
}

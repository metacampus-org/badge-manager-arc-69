import { NextRequest, NextResponse } from 'next/server'
import {
  BodyTooLargeError,
  TREASURY_CALLBACK_MAX_BYTES,
  callbackFailuresAllowed,
  currentCampusTreasury,
  handleTreasuryCallback,
  readBodyTextCapped,
  recordCallbackFailure,
  shortSid,
  treasuryAuthDevLog,
  type TreasuryCallbackBody,
} from '@/lib/treasury-auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * POST /api/auth/treasury/callback — from Badge Manager iOS after the Treasury signs the challenge
 * (treasury-auth-protocol-v1 section 4). Body (protocol v2): { v: 2, sid, nonce, address, signature } with no purpose (the purpose comes from the stored row); v 1 gets 400 "Update mC Manager to the latest version." In the body, v is
 * the number 1 and signature is standard padded base64 (88 characters, "==") of the 64-byte ed25519
 * signature over "MX" ++ message. 200 { ok: true } once verified; 410 expired or collected, 409
 * already used, 401 nonce or signature, 403 signer is not the campus Treasury, 413 body over
 * 4 KB (checked before parsing), 429 after 10 failed attempts on one sid in a minute (per
 * instance). No Google session: the one-time sid and nonce from the QR are the credential.
 */
export async function POST(request: NextRequest) {
  const from = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
  const log = (status: number, outcome: string, sid?: unknown) =>
    treasuryAuthDevLog(`callback POST from ${from} sid ${shortSid(sid)} -> ${status} ${outcome}`)
  let text: string
  try {
    text = await readBodyTextCapped(request, TREASURY_CALLBACK_MAX_BYTES)
  } catch (error) {
    if (error instanceof BodyTooLargeError) {
      log(413, 'body too large')
      return NextResponse.json({ ok: false, error: 'Request body too large' }, { status: 413 })
    }
    log(400, 'unreadable body')
    return NextResponse.json({ ok: false, error: 'JSON body required' }, { status: 400 })
  }
  let body: TreasuryCallbackBody
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      log(400, 'JSON object body required')
      return NextResponse.json({ ok: false, error: 'JSON object body required' }, { status: 400 })
    }
    body = parsed as TreasuryCallbackBody
  } catch {
    log(400, 'JSON body required')
    return NextResponse.json({ ok: false, error: 'JSON body required' }, { status: 400 })
  }
  if (!callbackFailuresAllowed(body.sid)) {
    log(429, 'too many failed attempts', body.sid)
    return NextResponse.json(
      { ok: false, error: 'Too many failed attempts for this sign-in. Scan a new QR.' },
      { status: 429, headers: { 'Retry-After': '60' } }
    )
  }
  try {
    const result = await handleTreasuryCallback(body, currentCampusTreasury)
    if (!result.ok) {
      recordCallbackFailure(body.sid)
      log(result.status, result.error, body.sid)
      return NextResponse.json({ ok: false, error: result.error }, { status: result.status })
    }
    log(200, 'verified', body.sid)
    return NextResponse.json({ ok: true })
  } catch (error) {
    console.error('treasury callback error:', error)
    log(500, 'internal error', body.sid)
    return NextResponse.json({ ok: false, error: 'Internal server error' }, { status: 500 })
  }
}

import { NextRequest, NextResponse } from 'next/server'
import {
  currentCampusTreasury,
  handleTreasuryCallback,
  shortSid,
  treasuryAuthDevLog,
  type TreasuryCallbackBody,
} from '@/lib/treasury-auth'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * POST /api/auth/treasury/callback — from Badge Manager iOS after the Treasury signs the challenge
 * (treasury-auth-protocol-v1 section 4). Body: { v: 1, sid, nonce, address, signature } where
 * signature is base64 of the 64-byte ed25519 signature over "MX" ++ message. 200 { ok: true } once
 * verified; 410 expired, 409 already used, 401 nonce or signature, 403 signer is not the campus
 * Treasury. No Google session: the one-time sid and nonce from the QR are the credential.
 */
export async function POST(request: NextRequest) {
  const from = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'unknown'
  const log = (status: number, outcome: string, sid?: unknown) =>
    treasuryAuthDevLog(`callback POST from ${from} sid ${shortSid(sid)} -> ${status} ${outcome}`)
  let body: TreasuryCallbackBody
  try {
    const parsed: unknown = await request.json()
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      log(400, 'JSON object body required')
      return NextResponse.json({ ok: false, error: 'JSON object body required' }, { status: 400 })
    }
    body = parsed as TreasuryCallbackBody
  } catch {
    log(400, 'JSON body required')
    return NextResponse.json({ ok: false, error: 'JSON body required' }, { status: 400 })
  }
  try {
    const result = await handleTreasuryCallback(body, currentCampusTreasury)
    if (!result.ok) {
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

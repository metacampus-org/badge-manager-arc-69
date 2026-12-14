"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { QRCodeSVG } from "qrcode.react"
import { CheckCircle2, Loader2, RefreshCw, ShieldCheck, Smartphone } from "lucide-react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { issuanceUrls } from "@/lib/issuance-client"
import { TREASURY_AUTH_REQUIRED_MESSAGE } from "@/lib/treasury-messages"

/**
 * Campus Treasury sign-in with Badge Manager iOS (treasury-auth-protocol-v1): pick the campus (when
 * the admin sees more than one), show the QR and deep link, poll status until the phone has signed
 * the challenge, then the server sets the mc_treasury_auth cookie. The browser never holds keys,
 * signs or submits anything. Used by the /university-admin dashboard and the optional step after
 * Google sign-in.
 */

export interface TreasuryCampusOption {
  id: number
  name: string
  code?: string
}

type Phase = "pick" | "starting" | "waiting" | "verified" | "expired" | "error"

type Challenge = { sid: string; campusId: number; treasury: string; deepLink: string; expiresAt: number }

const POLL_MS = 2500

function formatRemaining(ms: number) {
  const total = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`
}

function short(address: string) {
  return address.length > 16 ? `${address.slice(0, 6)}…${address.slice(-6)}` : address
}

export function TreasurySignInPanel({
  campuses,
  initialCampusId,
  active = true,
  onVerified,
}: {
  campuses: TreasuryCampusOption[]
  initialCampusId?: number | null
  /** False pauses everything (dialog closed). */
  active?: boolean
  onVerified?: (campusId: number) => void
}) {
  const single = campuses.length === 1 ? campuses[0].id : null
  const [campusId, setCampusId] = useState<number | null>(initialCampusId ?? single)
  const [picked, setPicked] = useState<boolean>(campuses.length <= 1)
  const [phase, setPhase] = useState<Phase>(campuses.length > 1 ? "pick" : "starting")
  const [challenge, setChallenge] = useState<Challenge | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const attemptRef = useRef(0)
  const onVerifiedRef = useRef(onVerified)
  onVerifiedRef.current = onVerified

  useEffect(() => {
    if (campusId == null && single != null) setCampusId(single)
  }, [campusId, single])

  const start = useCallback(async (id: number) => {
    const attempt = ++attemptRef.current
    setPhase("starting")
    setError(null)
    setChallenge(null)
    try {
      const res = await fetch(issuanceUrls.treasuryChallenge, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ campusId: id }),
      })
      const data = await res.json().catch(() => null)
      if (attempt !== attemptRef.current) return
      if (!res.ok || !data?.success) {
        throw new Error(data?.message || data?.error || `Could not start Treasury sign-in (HTTP ${res.status})`)
      }
      setChallenge({ sid: data.sid, campusId: data.campusId, treasury: data.treasury, deepLink: data.deepLink, expiresAt: data.expiresAt })
      setPhase("waiting")
    } catch (e) {
      if (attempt !== attemptRef.current) return
      setError(e instanceof Error ? e.message : "Could not start Treasury sign-in")
      setPhase("error")
    }
  }, [])

  useEffect(() => {
    if (!active) {
      attemptRef.current += 1
      return
    }
    if (picked && campusId != null) start(campusId)
  }, [active, picked, campusId, start])

  useEffect(() => {
    if (!active || phase !== "waiting" || !challenge) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const tick = async () => {
      try {
        const res = await fetch(issuanceUrls.treasuryStatus(challenge.sid), { credentials: "same-origin", cache: "no-store" })
        const data = await res.json().catch(() => null)
        if (cancelled) return
        if (res.ok && data?.status === "verified") {
          setPhase("verified")
          onVerifiedRef.current?.(challenge.campusId)
          return
        }
        if (res.status === 404 || data?.status === "expired") {
          setPhase("expired")
          return
        }
        if (!res.ok && res.status !== 429) {
          setError(data?.error || `Treasury sign-in check failed (HTTP ${res.status})`)
          setPhase("error")
          return
        }
      } catch {
        // transient network error: keep polling until expiry
      }
      if (!cancelled) timer = setTimeout(tick, POLL_MS)
    }
    timer = setTimeout(tick, POLL_MS)
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [active, phase, challenge])

  useEffect(() => {
    if (phase !== "waiting") return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [phase])

  useEffect(() => {
    if (phase === "waiting" && challenge && now > challenge.expiresAt) setPhase("expired")
  }, [phase, challenge, now])

  if (campuses.length === 0) {
    return <p className="text-sm text-muted-foreground">No campus is in your scope.</p>
  }

  const campusName = (id: number | null) => campuses.find((c) => c.id === id)?.name ?? (id != null ? `Campus ${id}` : "")

  return (
    <div className="space-y-4" data-testid="treasury-sign-in-panel">
      {phase === "pick" && (
        <div className="space-y-3">
          <label className="block text-sm font-medium" htmlFor="treasury-campus">
            Campus
          </label>
          <select
            id="treasury-campus"
            aria-label="Treasury campus"
            className="w-full rounded-md border bg-background px-3 py-2 text-sm"
            value={campusId ?? ""}
            onChange={(e) => setCampusId(e.target.value ? Number(e.target.value) : null)}
          >
            <option value="">Choose a campus…</option>
            {campuses.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
                {c.code ? ` (${c.code})` : ""}
              </option>
            ))}
          </select>
          <Button type="button" disabled={campusId == null} onClick={() => setPicked(true)}>
            Continue
          </Button>
        </div>
      )}

      {phase === "starting" && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" /> Preparing the Treasury sign-in…
        </p>
      )}

      {phase === "waiting" && challenge && (
        <div className="space-y-3">
          <p className="text-sm">
            Scan with <strong>Badge Manager iOS</strong> and approve as the Treasury of <strong>{campusName(challenge.campusId)}</strong>{" "}
            (<span className="font-mono">{short(challenge.treasury)}</span>). The phone signs this sign-in only, never a transaction.
          </p>
          <div className="flex justify-center rounded-md bg-white p-3">
            <QRCodeSVG value={challenge.deepLink} size={208} level="M" includeMargin={false} data-testid="treasury-qr" />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button asChild variant="outline" size="sm">
              <a href={challenge.deepLink}>
                <Smartphone className="mr-1 h-4 w-4" /> Open in Badge Manager
              </a>
            </Button>
            <span className="text-xs text-muted-foreground" data-testid="treasury-countdown">
              Expires in {formatRemaining(challenge.expiresAt - now)}
            </span>
          </div>
          <details className="text-xs text-muted-foreground">
            <summary>Deep link</summary>
            <code className="block break-all" data-testid="treasury-deep-link">
              {challenge.deepLink}
            </code>
          </details>
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-3 w-3 animate-spin" /> Waiting for Badge Manager iOS…
          </p>
        </div>
      )}

      {phase === "verified" && (
        <p className="flex items-center gap-2 text-sm text-green-700" data-testid="treasury-verified">
          <CheckCircle2 className="h-4 w-4" /> Signed in as the Treasury of {campusName(challenge?.campusId ?? campusId)}. Approve and
          Record seal are enabled for 15 minutes.
        </p>
      )}

      {(phase === "expired" || phase === "error") && (
        <div className="space-y-2">
          <p className="text-sm text-destructive" data-testid="treasury-error">
            {phase === "expired" ? "This Treasury sign-in request expired." : error}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={() => campusId != null && start(campusId)}>
            <RefreshCw className="mr-1 h-4 w-4" /> Try again
          </Button>
        </div>
      )}
    </div>
  )
}

export function TreasurySignInDialog({
  open,
  onOpenChange,
  campuses,
  initialCampusId,
  onVerified,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  campuses: TreasuryCampusOption[]
  initialCampusId?: number | null
  onVerified?: (campusId: number) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" aria-label="Sign in as campus Treasury">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5" /> Sign in as campus Treasury
          </DialogTitle>
          <DialogDescription>{TREASURY_AUTH_REQUIRED_MESSAGE} to Approve and Record seal.</DialogDescription>
        </DialogHeader>
        {open && (
          <TreasurySignInPanel
            key={`${initialCampusId ?? "pick"}`}
            campuses={campuses}
            initialCampusId={initialCampusId}
            onVerified={onVerified}
          />
        )}
      </DialogContent>
    </Dialog>
  )
}

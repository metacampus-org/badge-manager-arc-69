"use client"

import { useEffect, useState } from "react"
import { Landmark } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { TreasurySignInPanel, type TreasuryCampusOption } from "@/components/treasury-sign-in"

/**
 * Sign in with mC Badge Manager App (campus Treasury), the entry point next to Google on /auth/login
 * (treasury-auth-protocol-v1 section 7). Pick the campus, scan the QR (or paste the link on the phone)
 * and sign with the campus Treasury account. The server opens a session for every active campus whose
 * Treasury is the signer (the picked campus is only the entry point): edit those campuses, manage
 * their courses, and
 * view, verify, approve and record seals for its badge requests. No Google account is needed.
 */
export default function TreasuryLoginPage() {
  const [campuses, setCampuses] = useState<TreasuryCampusOption[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let cancelled = false
    setError(null)
    fetch("/api/auth/treasury/campuses", { credentials: "same-origin", cache: "no-store" })
      .then(async (res) => {
        const json = await res.json().catch(() => ({}))
        if (!res.ok || json.success === false) throw new Error(json.error || `Could not load campuses (HTTP ${res.status})`)
        if (!cancelled) setCampuses((json.data || []) as TreasuryCampusOption[])
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error && e.message !== "Failed to fetch" ? e.message : "Could not reach the server. Check your connection and try again.")
      })
    return () => {
      cancelled = true
    }
  }, [attempt])

  return (
    <div className="mx-auto max-w-md px-4 py-12">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Landmark className="h-5 w-5" /> Sign in with mC Badge Manager App (campus Treasury)
          </CardTitle>
          <CardDescription>
            Choose a campus to start from, then scan the QR with mC Badge Manager App on the phone that holds the campus Treasury account. You can
            then edit your campus, manage its courses, and verify, approve and record seals for its badge requests. The phone signs this
            sign-in only, never a transaction.
          </CardDescription>
          <p className="px-6 text-sm font-medium" data-testid="treasury-scan-own-qr">Only scan a QR code you opened yourself.</p>
        </CardHeader>
        <CardContent className="space-y-4">
          {error && (
            <div className="space-y-2">
              <p className="text-sm text-destructive" data-testid="treasury-login-error">
                {error}
              </p>
              <Button type="button" variant="outline" size="sm" onClick={() => setAttempt((n) => n + 1)}>
                Retry
              </Button>
            </div>
          )}
          {!error && campuses === null && <p className="text-sm text-muted-foreground">Loading campuses…</p>}
          {campuses && (
            <TreasurySignInPanel
              purpose="login"
              campuses={campuses}
              onVerified={() => setTimeout(() => window.location.assign("/university-admin"), 900)}
            />
          )}
          <div className="flex justify-between text-sm">
            <a className="text-primary underline" href="/auth/login">
              Back to sign-in options
            </a>
            <a className="text-muted-foreground underline" href="/">
              Return to home
            </a>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

"use client"

import { Suspense, useEffect, useState } from "react"
import { useSearchParams } from "next/navigation"
import { ShieldCheck } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { TreasurySignInPanel, type TreasuryCampusOption } from "@/components/treasury-sign-in"

/**
 * Optional step right after Google sign-in (treasury-auth-protocol-v1 section 6): sign in as the
 * campus Treasury with Badge Manager iOS now, or skip. Google sign-in alone still covers campuses,
 * courses and viewing and verifying requests; Approve and Record seal need the Treasury sign-in.
 */

/** Same-site relative path only (mirrors sanitizeReturnTo on the server). */
function safeNext(raw: string | null): string {
  const v = (raw || "").trim()
  if (!v.startsWith("/") || v.startsWith("//") || v.includes("\\") || /[^\x20-\x7e]/.test(v) || v.length > 512) return "/university-admin"
  return v
}

function TreasuryStep() {
  const params = useSearchParams()
  const next = safeNext(params.get("next"))
  const [campuses, setCampuses] = useState<TreasuryCampusOption[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch("/api/admin/campuses", { credentials: "same-origin", cache: "no-store" })
      .then(async (res) => {
        const json = await res.json().catch(() => ({}))
        if (!res.ok || json.success === false) throw new Error(json.error || `Could not load campuses (HTTP ${res.status})`)
        const rows = (json.data || []) as Array<{ id: number; name: string; code: string; archivedAt: string | null }>
        if (!cancelled) setCampuses(rows.filter((c) => !c.archivedAt).map((c) => ({ id: c.id, name: c.name, code: c.code })))
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : "Could not load campuses")
      })
    return () => {
      cancelled = true
    }
  }, [])

  const go = () => window.location.assign(next)

  return (
    <div className="mx-auto max-w-md px-4 py-12">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5" /> Sign in as campus Treasury (optional)
          </CardTitle>
          <CardDescription>
            Approve and Record seal need the campus Treasury to sign in with Badge Manager iOS. You can skip this and do it later
            from the dashboard; Google sign-in already covers campuses, courses and viewing requests.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {error && <p className="text-sm text-destructive">{error}</p>}
          {!error && campuses === null && <p className="text-sm text-muted-foreground">Loading campuses…</p>}
          {campuses && <TreasurySignInPanel campuses={campuses} onVerified={() => setTimeout(go, 1200)} />}
          <div className="flex justify-end">
            <Button variant="ghost" onClick={go} data-testid="treasury-skip">
              Skip for now
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  )
}

export default function TreasurySignInStepPage() {
  return (
    <Suspense fallback={null}>
      <TreasuryStep />
    </Suspense>
  )
}

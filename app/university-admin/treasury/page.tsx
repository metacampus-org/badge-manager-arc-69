"use client"

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { ArrowLeft, Coins, Landmark, RefreshCw, Wallet } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useToast } from "@/hooks/use-toast"
import { TREASURY_NOT_CONFIGURED_MESSAGE, TREASURY_SOURCE_LABEL, type TreasurySource } from "@/lib/treasury-messages"

interface CampusOpt { id: number; name: string; code: string }
interface SeedStudent {
  id: number
  studentId: string
  studentHash: string | null
  walletAddress: string | null
  linkedAt: string | null
}
interface UnsignedPayment {
  type: "pay"
  from: string
  to: string
  amountMicroAlgos: number
  amountAlgo: number
  note: "mcseed/1"
  network: string
  signed: false
  instruction: string
}
interface SeedHistory {
  id: number
  studentHash: string
  walletAddress: string
  amountMicroAlgos: number
  note: string
  queuedAt: string
  queuedBy: string | null
  payment: UnsignedPayment
}
interface TreasuryPayload {
  campus: CampusOpt
  campuses: CampusOpt[]
  balances: {
    treasuryAddress: string | null
    treasuryConfigured: boolean
    algo: number | null
    mcToken: number | string
    mcTokenAsaId: number | null
    network: string
    error?: string
  }
  treasurySource?: TreasurySource | null
  treasuryMessage?: string | null
  seedAmountAlgo: number
  seedNote: string
  seedQueue: SeedStudent[]
  seedHistory: SeedHistory[]
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "same-origin",
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers || {}) },
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok || json.success === false) {
    throw new Error(json.error || `Request failed (${res.status})`)
  }
  return json.data as T
}

function fmtAlgo(n: number | null): string {
  if (n == null) return "—"
  return `${n.toLocaleString(undefined, { maximumFractionDigits: 6 })} ALGO`
}

export default function CampusTreasuryPage() {
  const { toast } = useToast()
  const [campusId, setCampusId] = useState<string>("")
  const [data, setData] = useState<TreasuryPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [queuingId, setQueuingId] = useState<number | null>(null)
  const [draft, setDraft] = useState<UnsignedPayment | null>(null)

  const fail = useCallback(
    (e: unknown) =>
      toast({
        title: "Something went wrong",
        description: e instanceof Error ? e.message : String(e),
        variant: "destructive",
      }),
    [toast]
  )

  const load = useCallback(
    async (id?: string) => {
      setLoading(true)
      try {
        const q = id || campusId
        const payload = await api<TreasuryPayload>(q ? `/api/treasury?campusId=${q}` : "/api/treasury")
        setData(payload)
        setCampusId(String(payload.campus.id))
      } catch (e) {
        fail(e)
      } finally {
        setLoading(false)
      }
    },
    [campusId, fail]
  )

  useEffect(() => {
    void load()
    // Load once on mount; later loads are triggered by the campus selector or Refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const queueSeed = async (studentId: number) => {
    if (!data) return
    setQueuingId(studentId)
    try {
      const record = await api<SeedHistory>("/api/treasury/seeds", {
        method: "POST",
        body: JSON.stringify({ campusId: data.campus.id, studentId }),
      })
      setDraft(record.payment)
      toast({ title: "Seed payment queued", description: "A human must sign this payment in the Campus Treasury wallet. It has not been sent." })
      await load(String(data.campus.id))
    } catch (e) {
      fail(e)
    } finally {
      setQueuingId(null)
    }
  }

  const balances = data?.balances
  const tokenLabel =
    !balances ? "—" : typeof balances.mcToken === "string" ? balances.mcToken : `${balances.mcToken} units`

  return (
    <div className="min-h-screen bg-background">
      <div className="container mx-auto px-4 py-8 space-y-8">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <Link href="/university-admin" className="mb-2 inline-flex items-center text-sm text-muted-foreground hover:text-primary">
              <ArrowLeft className="mr-1 h-4 w-4" /> Back to dashboard
            </Link>
            <h2 className="text-3xl font-bold text-foreground">Campus Treasury</h2>
            <p className="text-muted-foreground">
              Read-only ALGO and mC Token balances, plus the seed queue for linked students. The Badge Manager only
              builds an unsigned payment (note {data?.seedNote || "mcseed/1"}); a human signs it in their wallet.
            </p>
          </div>
          <div className="flex flex-col items-stretch gap-3 sm:items-end">
            {data && data.campuses.length > 1 && (
              <Select
                value={campusId}
                onValueChange={(v) => {
                  setCampusId(v)
                  void load(v)
                }}
              >
                <SelectTrigger className="w-[240px]" aria-label="Campus">
                  <SelectValue placeholder="Select campus" />
                </SelectTrigger>
                <SelectContent>
                  {data.campuses.map((c) => (
                    <SelectItem key={c.id} value={String(c.id)}>
                      {c.name} ({c.code})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
            <Button variant="outline" onClick={() => void load(campusId)} disabled={loading}>
              <RefreshCw className="mr-2 h-4 w-4" /> Refresh
            </Button>
          </div>
        </div>

        <div className="grid gap-6 md:grid-cols-3">
          <Card className="border-border">
            <CardHeader className="pb-3">
              <CardTitle className="text-sm font-medium text-muted-foreground flex items-center">
                <Wallet className="h-4 w-4 mr-2" />
                Treasury address
              </CardTitle>
            </CardHeader>
            <CardContent>
              {balances?.treasuryConfigured && balances.treasuryAddress ? (
                <>
                  <p className="font-mono text-sm break-all">{balances.treasuryAddress}</p>
                  {data?.treasurySource && (
                    <p className="mt-1 text-xs text-muted-foreground">{TREASURY_SOURCE_LABEL[data.treasurySource]}</p>
                  )}
                </>
              ) : (
                <p className="text-sm text-amber-600 dark:text-amber-400">
                  {data?.treasuryMessage || TREASURY_NOT_CONFIGURED_MESSAGE}.{" "}
                  <Link href="/university-admin/academics" className="underline">Open Campuses</Link>
                </p>
              )}
              <p className="mt-2 text-xs text-muted-foreground">Network: {balances?.network || "—"}</p>
            </CardContent>
          </Card>
          <Card className="border-border">
            <CardHeader className="pb-3">
              <CardTitle className="text-sm font-medium text-muted-foreground flex items-center">
                <Landmark className="h-4 w-4 mr-2" />
                Campus ALGO
              </CardTitle>
              <div className="text-2xl font-bold text-foreground">{fmtAlgo(balances?.algo ?? null)}</div>
            </CardHeader>
            <CardContent>
              {!balances?.treasuryConfigured && <p className="text-sm text-muted-foreground">not configured</p>}
              {balances?.error && <p className="text-sm text-destructive">{balances.error}</p>}
            </CardContent>
          </Card>
          <Card className="border-border">
            <CardHeader className="pb-3">
              <CardTitle className="text-sm font-medium text-muted-foreground flex items-center">
                <Coins className="h-4 w-4 mr-2" />
                mC Token
              </CardTitle>
              <div className="text-2xl font-bold text-foreground">{tokenLabel}</div>
            </CardHeader>
            <CardContent>
              <p className="text-sm text-muted-foreground">
                {balances?.mcTokenAsaId ? `ASA ${balances.mcTokenAsaId}` : "not configured"}
              </p>
            </CardContent>
          </Card>
        </div>

        {draft && (
          <Card className="border-amber-300">
            <CardHeader>
              <CardTitle>Unsigned seed payment</CardTitle>
              <CardDescription>
                {draft.instruction} The note is always <code>{draft.note}</code> and contains no student identifiers.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <pre className="overflow-x-auto rounded-md bg-muted p-4 text-xs">{JSON.stringify(draft, null, 2)}</pre>
              <Button variant="outline" className="mt-3" onClick={() => setDraft(null)}>
                Dismiss
              </Button>
            </CardContent>
          </Card>
        )}

        <Card className="border-border">
          <CardHeader>
            <CardTitle>Seed queue</CardTitle>
            <CardDescription>
              Linked students on this campus who have not yet been queued for a {data?.seedAmountAlgo ?? 0.3} ALGO seed.
              One seed per student hash per campus. Nothing is signed or sent from this page.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Student ID</TableHead>
                  <TableHead>Wallet</TableHead>
                  <TableHead>Linked</TableHead>
                  <TableHead className="text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {loading && (
                  <TableRow>
                    <TableCell colSpan={4} className="py-10 text-center text-muted-foreground">
                      Loading…
                    </TableCell>
                  </TableRow>
                )}
                {!loading && data && data.seedQueue.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={4} className="py-10 text-center text-muted-foreground">
                      No linked students are waiting for a seed.
                    </TableCell>
                  </TableRow>
                )}
                {data?.seedQueue.map((s) => (
                  <TableRow key={s.id}>
                    <TableCell className="font-mono text-sm">{s.studentId}</TableCell>
                    <TableCell className="font-mono text-xs break-all">{s.walletAddress}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">{s.linkedAt ? new Date(s.linkedAt).toLocaleString() : "—"}</TableCell>
                    <TableCell className="text-right">
                      <Button
                        size="sm"
                        disabled={!balances?.treasuryConfigured || queuingId === s.id}
                        onClick={() => void queueSeed(s.id)}
                      >
                        {queuingId === s.id ? "Queuing…" : "Prepare seed payment"}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        <Card className="border-border">
          <CardHeader>
            <CardTitle>Seed history</CardTitle>
            <CardDescription>Off-chain log of queued seed payments. The on-chain note is {data?.seedNote || "mcseed/1"}.</CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Queued</TableHead>
                  <TableHead>Amount</TableHead>
                  <TableHead>To</TableHead>
                  <TableHead>Note</TableHead>
                  <TableHead></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data && data.seedHistory.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5} className="py-10 text-center text-muted-foreground">
                      No seeds have been queued on this campus.
                    </TableCell>
                  </TableRow>
                )}
                {data?.seedHistory.map((h) => (
                  <TableRow key={h.id}>
                    <TableCell className="text-sm">{new Date(h.queuedAt).toLocaleString()}</TableCell>
                    <TableCell>{fmtAlgo(h.amountMicroAlgos / 1_000_000)}</TableCell>
                    <TableCell className="font-mono text-xs break-all">{h.walletAddress}</TableCell>
                    <TableCell>
                      <Badge variant="outline">{h.note}</Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      <Button size="sm" variant="outline" onClick={() => setDraft(h.payment)}>
                        View payment
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </div>
    </div>
  )
}

"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { useAdminSession } from "@/hooks/use-admin-session"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { AlertTriangle, Award, BookOpen, CheckCircle, Clock, Copy, Hash, Landmark, Link2, Lock, RefreshCw, Search, Undo2, Users } from "lucide-react"
import { useToast } from "@/hooks/use-toast"
import {
  type BadgeRequestList,
  type BadgeRequestRow,
  type IssuanceRecordView,
  type QueueFilter,
  STAGE_LABEL,
  TX_ID_PATTERN,
  describeIssuanceError,
  issuanceClient,
  loraUrl,
  parseAsaId,
  parseSloLines,
  queueStats,
  requestStage,
} from "@/lib/issuance-client"

interface CampusOpt { id: number; name: string; code: string; archivedAt: string | null }
interface CourseOpt { id: number; name: string; code: string; campusId?: number; archivedAt: string | null }
type ErrorView = ReturnType<typeof describeIssuanceError>
interface ApproveDraft { courseId: string; term: string; sessionAsa: string; slo: string }

const EMPTY_DRAFT: ApproveDraft = { courseId: "", term: "", sessionAsa: "", slo: "" }
const selectClass =
  "h-9 w-full rounded-md border border-input bg-transparent px-3 text-sm shadow-xs focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50"

async function loadJson<T>(url: string): Promise<T> {
  const res = await fetch(url, { credentials: "same-origin", cache: "no-store" })
  const json = await res.json().catch(() => ({}))
  if (!res.ok || json.success === false) throw new Error(json.error || `Request failed (HTTP ${res.status})`)
  return json.data as T
}

function short(s: string | null | undefined, n = 10): string {
  if (!s) return "—"
  return s.length > n * 2 ? `${s.slice(0, n)}…${s.slice(-6)}` : s
}

function ErrorAlert({ error }: { error: ErrorView }) {
  return (
    <Alert variant="destructive" data-testid="issuance-error" data-status={error.status ?? ""}>
      <AlertTriangle className="h-4 w-4" />
      <AlertTitle>{error.title}</AlertTitle>
      <AlertDescription>{error.message}</AlertDescription>
    </Alert>
  )
}

function SealGroupPanel({ issuance }: { issuance: IssuanceRecordView }) {
  const { toast } = useToast()
  const steps = issuance.seal?.steps ?? []
  const copy = async () => {
    if (!issuance.unsignedTxns) return
    try {
      await navigator.clipboard.writeText(JSON.stringify(issuance.unsignedTxns))
      toast({ title: "Copied", description: "Unsigned seal group copied. Sign it in the Treasury wallet; nothing was sent." })
    } catch {
      toast({ title: "Copy failed", description: "Select the text and copy it manually.", variant: "destructive" })
    }
  }
  return (
    <div className="space-y-3 rounded-md border border-border bg-muted/30 p-3" data-testid="seal-group">
      <p className="text-sm font-medium">Unsigned seal group (one atomic group, nothing signed or sent)</p>
      <ol className="space-y-1 text-xs">
        {steps.map((s) => (
          <li key={s.index} className="font-mono break-all" data-testid={`seal-step-${s.index}`}>
            [{s.index}] {s.type}{" "}
            {s.type === "acfg"
              ? `seal blank mC Token ${s.assetId} with its ARC-69 note (${s.noteBytes ?? "?"} bytes)`
              : s.type === "axfer"
                ? `transfer ${s.amount ?? 1} of ${s.assetId} to the student ${short(s.to)}`
                : `freeze the student holding of ${s.assetId} (${short(s.target)})`}
          </li>
        ))}
      </ol>
      {issuance.seal?.instruction && <p className="text-xs text-muted-foreground">{issuance.seal.instruction}</p>}
      {issuance.unsignedTxns ? (
        <div className="space-y-2">
          <Textarea
            readOnly
            aria-label="Unsigned seal group transactions (base64)"
            data-testid="unsigned-txns"
            className="font-mono text-xs h-24"
            value={issuance.unsignedTxns.join("\n")}
          />
          <Button type="button" size="sm" variant="outline" onClick={copy}>
            <Copy className="mr-2 h-4 w-4" /> Copy unsigned group
          </Button>
        </div>
      ) : issuance.notice ? (
        <p className="text-xs text-amber-700" data-testid="seal-group-notice">{issuance.notice}</p>
      ) : (
        <p className="text-xs text-muted-foreground">Load the seal group to get fresh unsigned transactions.</p>
      )}
    </div>
  )
}

export default function AdminDashboard() {
  const adminSession = useAdminSession()
  const { toast } = useToast()
  const [campuses, setCampuses] = useState<CampusOpt[]>([])
  const [courses, setCourses] = useState<CourseOpt[]>([])
  const [campusId, setCampusId] = useState<number | null>(null)
  const [queue, setQueue] = useState<BadgeRequestList | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<ErrorView | null>(null)
  const [searchTerm, setSearchTerm] = useState("")
  const [filter, setFilter] = useState<QueueFilter>("all")
  const [busy, setBusy] = useState<string | null>(null)
  const [errors, setErrors] = useState<Record<string, ErrorView | undefined>>({})
  const [openForm, setOpenForm] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Record<string, ApproveDraft>>({})
  const [sealInputs, setSealInputs] = useState<Record<string, string>>({})
  const [details, setDetails] = useState<Record<number, IssuanceRecordView>>({})

  const setError = (key: string, e: unknown) => {
    const view = e === null ? undefined : describeIssuanceError(e)
    setErrors((prev) => ({ ...prev, [key]: view }))
    if (view) toast({ title: view.title, description: view.message, variant: "destructive" })
  }

  const loadQueue = useCallback(async (id: number) => {
    setLoading(true)
    setLoadError(null)
    try {
      setQueue(await issuanceClient.list(id))
    } catch (e) {
      setQueue(null)
      setLoadError(describeIssuanceError(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!adminSession.authenticated) return
    let cancelled = false
    ;(async () => {
      try {
        const [cs, ks] = await Promise.all([
          loadJson<CampusOpt[]>("/api/admin/campuses"),
          loadJson<CourseOpt[]>("/api/admin/courses"),
        ])
        if (cancelled) return
        const active = cs.filter((c) => !c.archivedAt)
        setCampuses(active)
        setCourses(ks.filter((k) => !k.archivedAt))
        if (active[0]) {
          setCampusId(active[0].id)
          void loadQueue(active[0].id)
        }
      } catch (e) {
        if (!cancelled) setLoadError(describeIssuanceError(e))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [adminSession.authenticated, loadQueue])

  const campusCourses = useMemo(
    () => courses.filter((k) => k.campusId === undefined || k.campusId === campusId),
    [courses, campusId]
  )
  const issuanceById = useMemo(() => {
    const m = new Map<number, IssuanceRecordView>()
    for (const i of queue?.issuances ?? []) m.set(i.id, i)
    return m
  }, [queue])

  const rows = queue?.requests ?? []
  const stats = queueStats(rows)
  const filtered = rows.filter((r) => {
    const q = searchTerm.trim().toLowerCase()
    const hit =
      !q ||
      [r.requestHash, r.sender, r.student?.studentId, r.txId].some((f) => typeof f === "string" && f.toLowerCase().includes(q))
    return hit && (filter === "all" || requestStage(r) === filter)
  })

  const refresh = async () => {
    if (campusId !== null) await loadQueue(campusId)
  }

  const draftFor = (hash: string): ApproveDraft => drafts[hash] ?? EMPTY_DRAFT
  const updateDraft = (hash: string, patch: Partial<ApproveDraft>) =>
    setDrafts((prev) => ({ ...prev, [hash]: { ...(prev[hash] ?? EMPTY_DRAFT), ...patch } }))

  const approve = async (row: BadgeRequestRow) => {
    if (campusId === null) return
    const d = draftFor(row.requestHash)
    const courseId = Number(d.courseId)
    const sessionAsa = parseAsaId(d.sessionAsa)
    if (!courseId || !d.term.trim() || sessionAsa === null) {
      setErrors((prev) => ({
        ...prev,
        [row.requestHash]: {
          status: null,
          title: "Check the form",
          message: "Pick a course, enter the term, and enter the session ASA id (a positive whole number).",
        },
      }))
      return
    }
    setBusy(row.requestHash)
    setError(row.requestHash, null)
    try {
      const rec = await issuanceClient.approve({
        campusId,
        requestHash: row.requestHash,
        courseId,
        term: d.term,
        sessionAsa,
        slo: parseSloLines(d.slo),
      })
      setDetails((prev) => ({ ...prev, [rec.id]: rec }))
      setOpenForm(null)
      toast({
        title: "Approved: seal group queued",
        description: `Blank mC Token ${rec.asaId} is reserved. It becomes a metaBADGE only after a human signs the seal group in the Treasury wallet. Nothing was signed or sent.`,
      })
      await refresh()
    } catch (e) {
      setError(row.requestHash, e)
    } finally {
      setBusy(null)
    }
  }

  const loadSealGroup = async (row: BadgeRequestRow, id: number) => {
    setBusy(row.requestHash)
    setError(row.requestHash, null)
    try {
      const rec = await issuanceClient.get(id)
      setDetails((prev) => ({ ...prev, [id]: rec }))
    } catch (e) {
      setError(row.requestHash, e)
    } finally {
      setBusy(null)
    }
  }

  const recordSeal = async (row: BadgeRequestRow, id: number) => {
    const txId = (sealInputs[row.requestHash] ?? "").trim()
    if (!TX_ID_PATTERN.test(txId)) {
      setErrors((prev) => ({
        ...prev,
        [row.requestHash]: { status: null, title: "Check the transaction id", message: "Paste the 52-character transaction id of the signed seal group." },
      }))
      return
    }
    setBusy(row.requestHash)
    setError(row.requestHash, null)
    try {
      const rec = await issuanceClient.sealed(id, txId)
      setDetails((prev) => ({ ...prev, [id]: rec }))
      toast({
        title: "metaBADGE sealed",
        description: rec.sealChainVerified ? "The seal group was verified on chain." : rec.notice || "Recorded; not chain-verified yet.",
      })
      await refresh()
    } catch (e) {
      setError(row.requestHash, e)
    } finally {
      setBusy(null)
    }
  }

  const release = async (row: BadgeRequestRow, id: number) => {
    if (typeof window !== "undefined" && !window.confirm("Return the reserved blank mC Token to the pool? The request can then be approved again.")) return
    setBusy(row.requestHash)
    setError(row.requestHash, null)
    try {
      await issuanceClient.release(id)
      setDetails((prev) => {
        const next = { ...prev }
        delete next[id]
        return next
      })
      toast({ title: "Released", description: "The blank mC Token is back in the pool. The request can be approved again." })
      await refresh()
    } catch (e) {
      setError(row.requestHash, e)
    } finally {
      setBusy(null)
    }
  }

  const stageBadge = (stage: ReturnType<typeof requestStage>) => {
    const cls =
      stage === "sealed"
        ? "bg-green-100 text-green-800"
        : stage === "seal_queued"
          ? "bg-amber-100 text-amber-800"
          : "border border-primary/25 bg-secondary text-primary"
    return (
      <Badge variant="secondary" className={cls} data-testid="request-stage">
        {STAGE_LABEL[stage]}
      </Badge>
    )
  }

  return (
    <div className="min-h-screen bg-background">
      <div className="container mx-auto px-4 py-8">
        <div className="mb-8 flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div>
            <h2 className="text-3xl font-bold text-foreground mb-2">Badge Management Dashboard</h2>
            <p className="text-muted-foreground">
              Approve on-chain badge requests. Approving reserves a blank mC Token and queues one unsigned seal group:
              [0] acfg seal with the ARC-69 note, [1] axfer to the student, [2] afrz. A human signs it in the Treasury
              wallet; the token is a metaBADGE only after the seal. TestNet only.
            </p>
          </div>
          <div className="flex flex-wrap gap-3">
            <Link href="/university-admin/students">
              <Button size="lg" className="bg-primary hover:bg-primary/90">
                <Users className="mr-2 h-5 w-5" /> Manage Students
              </Button>
            </Link>
            <Link href="/university-admin/academics">
              <Button size="lg" variant="outline">
                <BookOpen className="mr-2 h-5 w-5" /> Campuses &amp; Courses
              </Button>
            </Link>
            <Link href="/university-admin/treasury">
              <Button size="lg" variant="outline">
                <Landmark className="mr-2 h-5 w-5" /> Campus Treasury
              </Button>
            </Link>
          </div>
        </div>

        <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end">
          <label className="flex flex-col gap-1 text-sm sm:w-72">
            <span className="text-muted-foreground">Campus</span>
            <select
              aria-label="Campus"
              className={selectClass}
              value={campusId ?? ""}
              onChange={(e) => {
                const id = Number(e.target.value)
                setCampusId(id)
                setErrors({})
                setDetails({})
                void loadQueue(id)
              }}
            >
              {campuses.length === 0 && <option value="">No campus available</option>}
              {campuses.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name} ({c.code})
                </option>
              ))}
            </select>
          </label>
          <Button variant="outline" onClick={() => void refresh()} disabled={loading || campusId === null}>
            <RefreshCw className="mr-2 h-4 w-4" /> {loading ? "Loading…" : "Refresh"}
          </Button>
        </div>

        <div className="grid md:grid-cols-2 lg:grid-cols-4 gap-6 mb-8">
          {[
            { label: "Awaiting approval", value: stats.awaiting, icon: Clock, id: "awaiting" },
            { label: "Seal pending", value: stats.sealQueued, icon: Lock, id: "seal-queued" },
            { label: "Sealed metaBADGES", value: stats.sealed, icon: Award, id: "sealed" },
            { label: "On-chain requests", value: stats.total, icon: Hash, id: "total" },
          ].map(({ label, value, icon: Icon, id }) => (
            <Card key={id} className="border-border">
              <CardHeader className="pb-3">
                <CardTitle className="text-sm font-medium text-muted-foreground flex items-center">
                  <Icon className="h-4 w-4 mr-2" /> {label}
                </CardTitle>
                <div className="text-2xl font-bold text-foreground" data-testid={`stat-${id}`}>{value}</div>
              </CardHeader>
            </Card>
          ))}
        </div>

        <div className="space-y-6">
          {loadError && <ErrorAlert error={loadError} />}

          {queue && (queue.notices.length > 0 || queue.hiddenUnlinked > 0) && (
            <Alert data-testid="queue-notices">
              <AlertTriangle className="h-4 w-4" />
              <AlertTitle>Badge request queue</AlertTitle>
              <AlertDescription>
                <ul className="list-disc pl-4 space-y-1">
                  {queue.notices.map((n) => (
                    <li key={n}>{n}</li>
                  ))}
                  {queue.hiddenUnlinked > 0 && (
                    <li>
                      Student ID verification is on: {queue.hiddenUnlinked} request(s) hidden because the sender wallet is not
                      linked to an active student on this campus.
                    </li>
                  )}
                </ul>
              </AlertDescription>
            </Alert>
          )}

          <Card className="border-border">
            <CardHeader>
              <CardTitle>Filter Requests</CardTitle>
            </CardHeader>
            <CardContent>
              <div className="flex flex-col sm:flex-row gap-4">
                <div className="flex-1 relative">
                  <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <Input
                    placeholder="Search by request hash, wallet, Student ID or transaction id..."
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                    className="pl-10"
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  {(
                    [
                      ["all", "All"],
                      ["awaiting", "Awaiting approval"],
                      ["seal_queued", "Seal pending"],
                      ["sealed", "Sealed"],
                    ] as [QueueFilter, string][]
                  ).map(([key, label]) => (
                    <Button key={key} variant={filter === key ? "default" : "outline"} size="sm" onClick={() => setFilter(key)}>
                      {label}
                    </Button>
                  ))}
                </div>
              </div>
            </CardContent>
          </Card>

          <Card className="border-border">
            <CardHeader>
              <CardTitle>Badge Requests</CardTitle>
              <CardDescription>
                On-chain requests from mC Wallet for this campus ({filtered.length} shown). Approve, then sign the seal group in
                the Treasury wallet and record its transaction id. Badges are never revocable; deleting is not permitted.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <div className="space-y-4">
                {filtered.map((row) => {
                  const stage = requestStage(row)
                  const iss = row.issuance
                  const full = iss ? details[iss.id] ?? issuanceById.get(iss.id) : undefined
                  const err = errors[row.requestHash]
                  const isBusy = busy === row.requestHash
                  const d = draftFor(row.requestHash)
                  return (
                    <div
                      key={row.requestHash}
                      className="border border-border rounded-lg p-4 space-y-3"
                      data-testid="badge-request"
                      data-request-hash={row.requestHash}
                      data-stage={stage}
                    >
                      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                        <div className="space-y-1 text-sm">
                          <div className="flex flex-wrap items-center gap-2">
                            {stage === "sealed" ? <CheckCircle className="h-4 w-4 text-green-600" /> : <Clock className="h-4 w-4 text-primary" />}
                            <span className="font-mono break-all">{row.requestHash}</span>
                            {stageBadge(stage)}
                          </div>
                          <div className="text-xs text-muted-foreground">
                            Wallet: <span className="font-mono break-all">{row.sender ?? "unknown yet (indexer)"}</span>
                          </div>
                          <div className="text-xs text-muted-foreground">
                            Student:{" "}
                            {row.student ? (
                              <span className="text-foreground">{row.student.studentId}</span>
                            ) : (
                              <span className="text-amber-700">not linked to an active student on this campus</span>
                            )}
                          </div>
                          {row.requestedAt ? (
                            <div className="text-xs text-muted-foreground">Requested {new Date(row.requestedAt * 1000).toLocaleString()}</div>
                          ) : null}
                          {row.txId ? (
                            <div className="flex items-center gap-1 text-xs">
                              <Link2 className="h-3 w-3" />
                              <a className="text-primary underline" href={loraUrl("testnet", "transaction", row.txId)} target="_blank" rel="noopener noreferrer">
                                request txn
                              </a>
                            </div>
                          ) : null}
                          {iss && stage !== "awaiting" && (
                            <div className="text-xs text-muted-foreground" data-testid="issuance-summary">
                              {stage === "sealed" ? "metaBADGE" : "Reserved blank mC Token"} ASA{" "}
                              <a className="text-primary underline" href={loraUrl(full?.network ?? "testnet", "asset", iss.asaId)} target="_blank" rel="noopener noreferrer">
                                {iss.asaId}
                              </a>{" "}
                              · term {iss.term} · session_asa {iss.sessionAsa} · approved {new Date(iss.approvedAt).toLocaleDateString()}
                            </div>
                          )}
                          {stage === "sealed" && full?.sealTxId && (
                            <div className="text-xs" data-testid="sealed-summary">
                              Seal txn{" "}
                              <a className="text-primary underline font-mono" href={loraUrl(full.network, "transaction", full.sealTxId)} target="_blank" rel="noopener noreferrer">
                                {short(full.sealTxId)}
                              </a>{" "}
                              {full.sealChainVerified ? "(chain-verified)" : "(not chain-verified yet)"}
                            </div>
                          )}
                        </div>

                        <div className="flex flex-wrap gap-2 lg:justify-end">
                          {stage === "awaiting" && (
                            <Button
                              onClick={() => setOpenForm(openForm === row.requestHash ? null : row.requestHash)}
                              disabled={isBusy || !adminSession.authenticated || !row.student}
                              title={row.student ? undefined : "Link the requester wallet to an active student first"}
                            >
                              {openForm === row.requestHash ? "Cancel" : "Approve…"}
                            </Button>
                          )}
                          {stage === "seal_queued" && iss && (
                            <>
                              <Button variant="outline" onClick={() => void loadSealGroup(row, iss.id)} disabled={isBusy}>
                                {isBusy ? "Loading…" : "Show unsigned seal group"}
                              </Button>
                              <Button variant="outline" onClick={() => void release(row, iss.id)} disabled={isBusy}>
                                <Undo2 className="mr-2 h-4 w-4" /> Release blank mC Token
                              </Button>
                            </>
                          )}
                        </div>
                      </div>

                      {stage === "awaiting" && openForm === row.requestHash && (
                        <form
                          className="grid gap-3 rounded-md border border-border p-3 md:grid-cols-2"
                          data-testid="approve-form"
                          onSubmit={(e) => {
                            e.preventDefault()
                            void approve(row)
                          }}
                        >
                          <label className="flex flex-col gap-1 text-sm">
                            <span>Course</span>
                            <select
                              aria-label="Course"
                              className={selectClass}
                              value={d.courseId}
                              onChange={(e) => updateDraft(row.requestHash, { courseId: e.target.value })}
                            >
                              <option value="">Select a course</option>
                              {campusCourses.map((k) => (
                                <option key={k.id} value={k.id}>
                                  {k.code} · {k.name}
                                </option>
                              ))}
                            </select>
                          </label>
                          <label className="flex flex-col gap-1 text-sm">
                            <span>Term</span>
                            <Input aria-label="Term" placeholder="Fall 2026" value={d.term} onChange={(e) => updateDraft(row.requestHash, { term: e.target.value })} />
                          </label>
                          <label className="flex flex-col gap-1 text-sm">
                            <span>Session ASA id (session_asa)</span>
                            <Input
                              aria-label="Session ASA id"
                              inputMode="numeric"
                              placeholder="ASA id of the session's SLO text"
                              value={d.sessionAsa}
                              onChange={(e) => updateDraft(row.requestHash, { sessionAsa: e.target.value })}
                            />
                          </label>
                          <label className="flex flex-col gap-1 text-sm md:row-span-2">
                            <span>SLOs (one per line, optional)</span>
                            <Textarea aria-label="SLOs" value={d.slo} onChange={(e) => updateDraft(row.requestHash, { slo: e.target.value })} />
                          </label>
                          <div className="flex items-end">
                            <Button type="submit" disabled={isBusy}>
                              {isBusy ? "Approving…" : "Approve and queue seal group"}
                            </Button>
                          </div>
                        </form>
                      )}

                      {stage === "seal_queued" && iss && (
                        <div className="space-y-3">
                          {full && (details[iss.id] || full.seal) && <SealGroupPanel issuance={full} />}
                          <form
                            className="flex flex-col gap-2 sm:flex-row"
                            data-testid="seal-form"
                            onSubmit={(e) => {
                              e.preventDefault()
                              void recordSeal(row, iss.id)
                            }}
                          >
                            <Input
                              aria-label="Seal transaction id"
                              className="font-mono"
                              placeholder="Transaction id of the signed seal group (52 characters)"
                              value={sealInputs[row.requestHash] ?? ""}
                              onChange={(e) => setSealInputs((prev) => ({ ...prev, [row.requestHash]: e.target.value }))}
                            />
                            <Button type="submit" disabled={isBusy}>
                              Record seal
                            </Button>
                          </form>
                        </div>
                      )}

                      {err && <ErrorAlert error={err} />}
                    </div>
                  )
                })}

                {!loading && filtered.length === 0 && (
                  <div className="text-center py-8 text-muted-foreground">
                    <Award className="h-12 w-12 mx-auto mb-4 opacity-50" />
                    <p>No badge requests found matching your criteria.</p>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  )
}

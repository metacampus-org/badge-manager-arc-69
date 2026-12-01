"use client"

import { useCallback, useEffect, useState } from "react"
import Link from "next/link"
import { Archive, ArchiveRestore, ArrowLeft, Link2, Plus, Upload } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { useToast } from "@/hooks/use-toast"

interface Campus { id: number; name: string; code: string; archivedAt: string | null }
interface Student {
  id: number
  campusId: number
  studentId: string
  name: string | null
  studentHash: string | null
  walletAddress: string | null
  linkedAt: string | null
  source: string
  archivedAt: string | null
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

export default function StudentsPage() {
  const { toast } = useToast()
  const [campuses, setCampuses] = useState<Campus[]>([])
  const [campusId, setCampusId] = useState("")
  const [students, setStudents] = useState<Student[]>([])
  const [showArchived, setShowArchived] = useState(false)
  const [loading, setLoading] = useState(true)
  const [studentId, setStudentId] = useState("")
  const [name, setName] = useState("")
  const [saving, setSaving] = useState(false)
  const [importText, setImportText] = useState("")
  const [linkFor, setLinkFor] = useState<Student | null>(null)
  const [linkHash, setLinkHash] = useState("")
  const [linkWallet, setLinkWallet] = useState("")

  const fail = useCallback(
    (e: unknown) =>
      toast({
        title: "Something went wrong",
        description: e instanceof Error ? e.message : String(e),
        variant: "destructive",
      }),
    [toast]
  )

  const loadCampuses = useCallback(async () => {
    const list = await api<Campus[]>("/api/admin/campuses")
    setCampuses(list)
    setCampusId((cur) => (cur && list.some((c) => String(c.id) === cur) ? cur : list[0] ? String(list[0].id) : ""))
  }, [])

  const loadStudents = useCallback(async (id: string, archived: boolean) => {
    if (!id) {
      setStudents([])
      return
    }
    const list = await api<Student[]>(`/api/students?campusId=${id}${archived ? "&includeArchived=true" : ""}`)
    setStudents(list)
  }, [])

  useEffect(() => {
    ;(async () => {
      setLoading(true)
      try {
        await loadCampuses()
      } catch (e) {
        fail(e)
      } finally {
        setLoading(false)
      }
    })()
  }, [fail, loadCampuses])

  useEffect(() => {
    if (!campusId) return
    setLoading(true)
    loadStudents(campusId, showArchived)
      .catch(fail)
      .finally(() => setLoading(false))
  }, [campusId, showArchived, loadStudents, fail])

  const refresh = () => loadStudents(campusId, showArchived).catch(fail)

  const createOne = async () => {
    if (!campusId) return
    setSaving(true)
    try {
      await api("/api/students", {
        method: "POST",
        body: JSON.stringify({ campusId: Number(campusId), studentId, name: name || undefined }),
      })
      setStudentId("")
      setName("")
      toast({ title: "Student record created" })
      await refresh()
    } catch (e) {
      fail(e)
    } finally {
      setSaving(false)
    }
  }

  const runImport = async () => {
    if (!campusId) return
    setSaving(true)
    try {
      const trimmed = importText.trim()
      const isCsv = trimmed.includes(",") && !trimmed.startsWith("{") && !trimmed.startsWith("[")
      let result: { summary: { created: number; updated: number; unchanged: number; error: number } }
      if (isCsv) {
        const res = await fetch(`/api/students/import?campusId=${campusId}`, {
          method: "POST",
          credentials: "same-origin",
          headers: { "Content-Type": "text/csv" },
          body: trimmed,
        })
        const json = await res.json().catch(() => ({}))
        if (!res.ok || json.success === false) throw new Error(json.error || `Request failed (${res.status})`)
        result = json.data
      } else {
        const parsed = JSON.parse(trimmed) as unknown
        const rows = Array.isArray(parsed) ? parsed : (parsed as { rows?: unknown[] }).rows
        if (!Array.isArray(rows)) throw new Error("JSON must be an array of rows or { rows: [...] }")
        result = await api("/api/students/import", {
          method: "POST",
          body: JSON.stringify({ campusId: Number(campusId), rows }),
        })
      }
      toast({
        title: "Import finished",
        description: `${result.summary.created} created, ${result.summary.updated} updated, ${result.summary.unchanged} unchanged, ${result.summary.error} errors.`,
      })
      await refresh()
    } catch (e) {
      fail(e)
    } finally {
      setSaving(false)
    }
  }

  const saveLink = async () => {
    if (!linkFor) return
    setSaving(true)
    try {
      await api(`/api/students/${linkFor.id}/link`, {
        method: "POST",
        body: JSON.stringify({ studentHash: linkHash, walletAddress: linkWallet }),
      })
      setLinkFor(null)
      setLinkHash("")
      setLinkWallet("")
      toast({ title: "Wallet linked" })
      await refresh()
    } catch (e) {
      fail(e)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="min-h-screen bg-background">
      <div className="container mx-auto px-4 py-8 space-y-8">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <Link href="/university-admin" className="mb-2 inline-flex items-center text-sm text-muted-foreground hover:text-primary">
              <ArrowLeft className="mr-1 h-4 w-4" /> Back to dashboard
            </Link>
            <h2 className="text-3xl font-bold text-foreground">Student records</h2>
            <p className="text-muted-foreground">
              SIS Student IDs live only in the Badge Manager. The student hash is assigned by mC Wallet; this page only
              links it. Records can be archived, never deleted.
            </p>
          </div>
          <div className="flex flex-col items-stretch gap-3 sm:items-end">
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} className="h-4 w-4 accent-primary" />
              Show archived
            </label>
            <Select value={campusId} onValueChange={setCampusId} disabled={campuses.length === 0}>
              <SelectTrigger className="w-[240px]" aria-label="Campus">
                <SelectValue placeholder="Select campus" />
              </SelectTrigger>
              <SelectContent>
                {campuses.map((c) => (
                  <SelectItem key={c.id} value={String(c.id)}>
                    {c.name} ({c.code})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          <Card className="border-border">
            <CardHeader>
              <CardTitle>Add one student</CardTitle>
              <CardDescription>Creates an off-chain SIS record with a Student ID. Do not enter a hash here unless you are also linking a wallet.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <div>
                <Label htmlFor="sid">Student ID</Label>
                <Input id="sid" value={studentId} onChange={(e) => setStudentId(e.target.value)} placeholder="e.g. S10001" />
              </div>
              <div>
                <Label htmlFor="sname">Display name (optional)</Label>
                <Input id="sname" value={name} onChange={(e) => setName(e.target.value)} placeholder="Off-chain only" />
              </div>
              <Button onClick={() => void createOne()} disabled={saving || !campusId || !studentId}>
                <Plus className="mr-2 h-4 w-4" /> Create
              </Button>
            </CardContent>
          </Card>
          <Card className="border-border">
            <CardHeader>
              <CardTitle>SIS batch import</CardTitle>
              <CardDescription>JSON array of &#123; studentId, name? &#125; or CSV with a studentId or student_id header. Idempotent on Student ID. Cap 500 rows.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              <Textarea
                value={importText}
                onChange={(e) => setImportText(e.target.value)}
                rows={6}
                placeholder={'[{"studentId":"S10001","name":"Alex Example"}]'}
              />
              <Button onClick={() => void runImport()} disabled={saving || !campusId || !importText.trim()}>
                <Upload className="mr-2 h-4 w-4" /> Import
              </Button>
            </CardContent>
          </Card>
        </div>

        <Card className="border-border">
          <CardHeader>
            <CardTitle>Records</CardTitle>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Student ID</TableHead>
                  <TableHead>Name</TableHead>
                  <TableHead>Wallet</TableHead>
                  <TableHead>Source</TableHead>
                  <TableHead className="text-right">Actions</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {loading && (
                  <TableRow>
                    <TableCell colSpan={5} className="py-10 text-center text-muted-foreground">Loading…</TableCell>
                  </TableRow>
                )}
                {!loading && students.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={5} className="py-10 text-center text-muted-foreground">No student records on this campus.</TableCell>
                  </TableRow>
                )}
                {students.map((s) => (
                  <TableRow key={s.id} className={s.archivedAt ? "opacity-60" : undefined}>
                    <TableCell className="font-mono text-sm">{s.studentId}</TableCell>
                    <TableCell>{s.name || "—"}</TableCell>
                    <TableCell className="font-mono text-xs break-all">{s.walletAddress || "not linked"}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">{s.source}{s.archivedAt ? " · archived" : ""}</TableCell>
                    <TableCell className="text-right space-x-2">
                      {!s.archivedAt && (
                        <Button size="sm" variant="outline" onClick={() => { setLinkFor(s); setLinkHash(s.studentHash || ""); setLinkWallet(s.walletAddress || "") }}>
                          <Link2 className="mr-1 h-4 w-4" /> Link
                        </Button>
                      )}
                      {s.archivedAt ? (
                        <Button size="sm" variant="outline" onClick={() => api(`/api/students/${s.id}/unarchive`, { method: "POST" }).then(refresh).catch(fail)}>
                          <ArchiveRestore className="mr-1 h-4 w-4" /> Unarchive
                        </Button>
                      ) : (
                        <Button size="sm" variant="outline" onClick={() => api(`/api/students/${s.id}/archive`, { method: "POST" }).then(refresh).catch(fail)}>
                          <Archive className="mr-1 h-4 w-4" /> Archive
                        </Button>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        <Dialog open={!!linkFor} onOpenChange={(open) => !open && setLinkFor(null)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Link mC Wallet</DialogTitle>
              <DialogDescription>
                The student hash is assigned by mC Wallet at account creation. The Badge Manager only stores the link, off chain.
              </DialogDescription>
            </DialogHeader>
            <div className="space-y-3">
              <div>
                <Label htmlFor="hash">Student hash</Label>
                <Input id="hash" value={linkHash} onChange={(e) => setLinkHash(e.target.value)} className="font-mono" />
              </div>
              <div>
                <Label htmlFor="wallet">Wallet address</Label>
                <Input id="wallet" value={linkWallet} onChange={(e) => setLinkWallet(e.target.value)} className="font-mono" />
              </div>
            </div>
            <DialogFooter>
              <Button variant="outline" onClick={() => setLinkFor(null)}>Cancel</Button>
              <Button onClick={() => void saveLink()} disabled={saving || !linkHash || !linkWallet}>Save link</Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    </div>
  )
}

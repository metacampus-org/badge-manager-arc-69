"use client"

import { useCallback, useEffect, useMemo, useState } from "react"
import Link from "next/link"
import { Archive, ArchiveRestore, ArrowLeft, BookOpen, Building2, Landmark, Pencil, Plus, Users, Wallet } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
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
import { useAdminSession } from "@/hooks/use-admin-session"
import { TREASURY_NOT_CONFIGURED_MESSAGE, TREASURY_SOURCE_LABEL, type TreasurySource } from "@/lib/treasury-messages"

interface Campus {
  id: number
  name: string
  code: string
  location: string | null
  departmentCount: number
  archivedAt: string | null
  treasuryAddress?: string | null
  treasury?: { address: string | null; source: TreasurySource | null; message: string | null }
  /** True in the read-only demo: the Treasury address can be viewed but not set. */
  treasuryReadOnly?: boolean
}
interface TreasuryChange {
  id: number
  oldAddress: string | null
  newAddress: string
  changedBy: string | null
  changedAt: string
}
interface CampusTreasuryView {
  campusId: number
  address: string | null
  source: TreasurySource | null
  canEdit: boolean
  network: string
  history: TreasuryChange[]
  readOnly?: boolean
}
interface Department {
  id: number
  campusId: number
  campusName: string
  name: string
  code: string
  courseCount: number
  archivedAt: string | null
}
interface Course {
  id: number
  departmentId: number
  departmentName: string
  name: string
  code: string
  credits: number | null
  description: string | null
  archivedAt: string | null
}

type Kind = "campus" | "department" | "course"
const API: Record<Kind, string> = {
  campus: "/api/admin/campuses",
  department: "/api/admin/departments",
  course: "/api/admin/courses",
}
const LABEL: Record<Kind, string> = { campus: "Campus", department: "Department", course: "Course" }

async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "same-origin",
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers || {}) },
  })
  if (res.status === 204) return undefined as T
  const json = await res.json().catch(() => ({}))
  if (!res.ok || json.success === false) {
    throw new Error(json.error || `Request failed (${res.status})`)
  }
  return json.data as T
}

interface FormState {
  name: string
  code: string
  location: string
  credits: string
  description: string
  parentId: string
}
const EMPTY_FORM: FormState = { name: "", code: "", location: "", credits: "", description: "", parentId: "" }

const shortAddress = (a: string) => (a.length > 16 ? `${a.slice(0, 8)}…${a.slice(-6)}` : a)

export default function AcademicStructurePage() {
  const { toast } = useToast()
  const adminSession = useAdminSession()
  const canSetTreasury = adminSession.authenticated && adminSession.isSuperAdmin
  // Only a super admin creates campuses (the API answers 403 for everyone else, so the button is hidden).
  const canCreateCampus = adminSession.authenticated && adminSession.isSuperAdmin
  // A Treasury-only login edits its campus but does not archive or unarchive it.
  const canArchiveCampus = adminSession.authenticated && adminSession.provider !== "treasury"
  const [treasuryCampus, setTreasuryCampus] = useState<Campus | null>(null)
  const [treasuryView, setTreasuryView] = useState<CampusTreasuryView | null>(null)
  const [treasuryInput, setTreasuryInput] = useState("")
  const [treasurySaving, setTreasurySaving] = useState(false)
  const [tab, setTab] = useState<string>("campuses")
  const [campuses, setCampuses] = useState<Campus[]>([])
  const [departments, setDepartments] = useState<Department[]>([])
  const [courses, setCourses] = useState<Course[]>([])
  const [deptCampus, setDeptCampus] = useState<string>("")
  const [courseDept, setCourseDept] = useState<string>("")
  const [allDepartments, setAllDepartments] = useState<Department[]>([])
  const [loading, setLoading] = useState(true)
  const [showArchived, setShowArchived] = useState(false)
  const [archivingId, setArchivingId] = useState<string | null>(null)

  const [dialog, setDialog] = useState<{ kind: Kind; editId: number | null } | null>(null)
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)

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
    const list = await api<Campus[]>(`${API.campus}?includeArchived=true`)
    setCampuses(list)
    const visible = list.filter((c) => showArchived || !c.archivedAt)
    setDeptCampus((cur) => (cur && visible.some((c) => String(c.id) === cur) ? cur : visible[0] ? String(visible[0].id) : ""))
  }, [showArchived])

  const loadAllDepartments = useCallback(async () => {
    const list = await api<Department[]>(`${API.department}?includeArchived=true`)
    setAllDepartments(list)
    const visible = list.filter((d) => showArchived || !d.archivedAt)
    setCourseDept((cur) => (cur && visible.some((d) => String(d.id) === cur) ? cur : visible[0] ? String(visible[0].id) : ""))
  }, [showArchived])

  const refreshAll = useCallback(async () => {
    try {
      await Promise.all([loadCampuses(), loadAllDepartments()])
    } catch (e) {
      fail(e)
    } finally {
      setLoading(false)
    }
  }, [loadCampuses, loadAllDepartments, fail])

  useEffect(() => {
    refreshAll()
  }, [refreshAll])

  useEffect(() => {
    if (!deptCampus) return setDepartments([])
    api<Department[]>(`${API.department}?campusId=${deptCampus}&includeArchived=true`).then(setDepartments).catch(fail)
  }, [deptCampus, campuses, allDepartments, fail])

  useEffect(() => {
    if (!courseDept) return setCourses([])
    api<Course[]>(`${API.course}?departmentId=${courseDept}&includeArchived=true`).then(setCourses).catch(fail)
  }, [courseDept, allDepartments, fail])

  const openCreate = (kind: Kind) => {
    setForm({
      ...EMPTY_FORM,
      parentId: kind === "department" ? deptCampus : kind === "course" ? courseDept : "",
    })
    setDialog({ kind, editId: null })
  }

  const openEdit = (kind: Kind, row: Campus | Department | Course) => {
    setForm({
      name: row.name,
      code: row.code,
      location: (row as Campus).location || "",
      credits: (row as Course).credits == null ? "" : String((row as Course).credits),
      description: (row as Course).description || "",
      parentId:
        kind === "department"
          ? String((row as Department).campusId)
          : kind === "course"
            ? String((row as Course).departmentId)
            : "",
    })
    setDialog({ kind, editId: row.id })
  }

  const save = async () => {
    if (!dialog) return
    const { kind, editId } = dialog
    const body: Record<string, unknown> = { name: form.name, code: form.code }
    if (kind === "campus") body.location = form.location
    if (kind === "department") body.campusId = Number(form.parentId)
    if (kind === "course") {
      body.departmentId = Number(form.parentId)
      body.credits = form.credits === "" ? null : Number(form.credits)
      body.description = form.description
    }
    setSaving(true)
    try {
      await api(editId ? `${API[kind]}/${editId}` : API[kind], {
        method: editId ? "PATCH" : "POST",
        body: JSON.stringify(body),
      })
      toast({ title: `${LABEL[kind]} ${editId ? "updated" : "added"}`, description: form.name })
      setDialog(null)
      await refreshAll()
    } catch (e) {
      fail(e)
    } finally {
      setSaving(false)
    }
  }

  const openTreasury = async (campus: Campus) => {
    setTreasuryCampus(campus)
    setTreasuryView(null)
    setTreasuryInput(campus.treasuryAddress || "")
    try {
      setTreasuryView(await api<CampusTreasuryView>(`${API.campus}/${campus.id}/treasury`))
    } catch (e) {
      fail(e)
    }
  }

  const saveTreasury = async () => {
    if (!treasuryCampus) return
    setTreasurySaving(true)
    try {
      const res = await api<{ change: TreasuryChange | null }>(`${API.campus}/${treasuryCampus.id}/treasury`, {
        method: "PUT",
        body: JSON.stringify({ treasuryAddress: treasuryInput.trim() }),
      })
      toast({
        title: res.change ? "Treasury address saved" : "No change",
        description: res.change
          ? `${treasuryCampus.name} now uses ${shortAddress(res.change.newAddress)}. Recorded in the Treasury history. Nothing was signed or sent.`
          : "That address is already set for this campus.",
      })
      setTreasuryCampus(null)
      await refreshAll()
    } catch (e) {
      fail(e)
    } finally {
      setTreasurySaving(false)
    }
  }

  const treasuryCell = (c: Campus) => {
    const t = c.treasury
    return (
      <div className="flex flex-col items-start gap-1">
        {t?.address ? (
          <>
            <span className="font-mono text-xs" title={t.address}>{shortAddress(t.address)}</span>
            {t.source && <span className="text-xs text-muted-foreground">{TREASURY_SOURCE_LABEL[t.source]}</span>}
          </>
        ) : (
          <span className="text-xs text-amber-600 dark:text-amber-400">{t?.message || TREASURY_NOT_CONFIGURED_MESSAGE}</span>
        )}
        <Button variant="link" size="sm" className="h-auto p-0 text-xs" onClick={() => openTreasury(c)} aria-label={`Treasury for ${c.name}`}>
          <Wallet className="h-3 w-3" /> {canSetTreasury && !c.archivedAt && !c.treasuryReadOnly ? (c.treasuryAddress ? "Change Treasury" : "Set Treasury") : "View Treasury"}
        </Button>
      </div>
    )
  }

  const visibleCampuses = useMemo(
    () => campuses.filter((c) => showArchived || !c.archivedAt),
    [campuses, showArchived]
  )
  const visibleDepartments = useMemo(
    () => departments.filter((d) => showArchived || !d.archivedAt),
    [departments, showArchived]
  )
  const visibleCourses = useMemo(
    () => courses.filter((c) => showArchived || !c.archivedAt),
    [courses, showArchived]
  )
  const visibleAllDepartments = useMemo(
    () => allDepartments.filter((d) => showArchived || !d.archivedAt),
    [allDepartments, showArchived]
  )
  const activeCampuses = useMemo(() => campuses.filter((c) => !c.archivedAt), [campuses])
  const activeDepartments = useMemo(() => allDepartments.filter((d) => !d.archivedAt), [allDepartments])

  const selectedCampus = useMemo(() => campuses.find((c) => String(c.id) === deptCampus), [campuses, deptCampus])
  const selectedDept = useMemo(
    () => allDepartments.find((d) => String(d.id) === courseDept),
    [allDepartments, courseDept]
  )

  const toggleArchive = async (kind: Kind, row: Campus | Department | Course) => {
    const archived = Boolean(row.archivedAt)
    const key = `${kind}-${row.id}`
    setArchivingId(key)
    try {
      await api(`${API[kind]}/${row.id}/${archived ? "unarchive" : "archive"}`, { method: "POST" })
      toast({ title: `${LABEL[kind]} ${archived ? "restored" : "archived"}`, description: row.name })
      await refreshAll()
    } catch (e) {
      fail(e)
    } finally {
      setArchivingId(null)
    }
  }

  const rowActions = (kind: Kind, row: Campus | Department | Course) => {
    const archived = Boolean(row.archivedAt)
    const busy = archivingId === `${kind}-${row.id}`
    return (
      <div className="flex justify-end gap-2">
        <Button variant="outline" size="sm" onClick={() => openEdit(kind, row)} aria-label={`Edit ${row.name}`}>
          <Pencil className="h-4 w-4" /> Edit
        </Button>
        {(kind !== "campus" || canArchiveCampus) && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => toggleArchive(kind, row)}
            disabled={busy}
            aria-label={`${archived ? "Restore" : "Archive"} ${row.name}`}
          >
            {archived ? <ArchiveRestore className="h-4 w-4" /> : <Archive className="h-4 w-4" />}
            {busy ? "Saving…" : archived ? "Restore" : "Archive"}
          </Button>
        )}
      </div>
    )
  }

  const empty = (text: string, cols: number) => (
    <TableRow>
      <TableCell colSpan={cols} className="py-10 text-center text-muted-foreground">
        {loading ? "Loading…" : text}
      </TableCell>
    </TableRow>
  )

  return (
    <div className="min-h-screen bg-background">
      <div className="container mx-auto px-4 py-8 space-y-8">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <Link href="/university-admin" className="mb-2 inline-flex items-center text-sm text-muted-foreground hover:text-primary">
              <ArrowLeft className="mr-1 h-4 w-4" /> Back to dashboard
            </Link>
            <h2 className="text-3xl font-bold text-foreground">Campuses, Departments &amp; Courses</h2>
            <p className="text-muted-foreground">Manage your institution&apos;s academic structure in metaCAMPUS. Courses, departments and campuses can be archived, never deleted.</p>
          </div>
          <div className="flex flex-col items-stretch gap-3 sm:items-end">
          <label className="flex items-center gap-2 text-sm text-muted-foreground">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => setShowArchived(e.target.checked)}
              className="h-4 w-4 accent-primary"
            />
            Show archived
          </label>
          <div className="flex gap-2">
          <Link href="/university-admin/students">
            <Button size="lg" variant="outline">
              <Users className="mr-2 h-5 w-5" /> Student records
            </Button>
          </Link>
          <Link href="/university-admin/treasury">
            <Button size="lg" variant="outline">
              Campus Treasury
            </Button>
          </Link>
          </div>
          </div>
        </div>

        <div className="grid gap-6 md:grid-cols-3">
          {[
            { icon: Landmark, label: "Campuses", value: activeCampuses.length },
            { icon: Building2, label: "Departments", value: activeDepartments.length },
            {
              icon: BookOpen,
              label: "Courses",
              value: activeDepartments.reduce((n, d) => n + (d.courseCount || 0), 0),
            },
          ].map(({ icon: Icon, label, value }) => (
            <Card key={label} className="border-border">
              <CardHeader className="pb-3">
                <CardTitle className="flex items-center text-sm font-medium text-muted-foreground">
                  <Icon className="mr-2 h-4 w-4 text-primary" /> {label}
                </CardTitle>
                <div className="text-2xl font-bold text-foreground">{value}</div>
              </CardHeader>
            </Card>
          ))}
        </div>

        <Tabs value={tab} onValueChange={setTab} className="space-y-6">
          <TabsList>
            <TabsTrigger value="campuses">Campuses</TabsTrigger>
            <TabsTrigger value="departments">Departments</TabsTrigger>
            <TabsTrigger value="courses">Courses</TabsTrigger>
          </TabsList>

          {/* Campuses */}
          <TabsContent value="campuses">
            <Card className="border-border">
              <CardHeader className="flex flex-row items-start justify-between gap-4">
                <div>
                  <CardTitle>Campuses</CardTitle>
                  <CardDescription>{visibleCampuses.length} campus(es)</CardDescription>
                </div>
                {canCreateCampus && (
                  <Button onClick={() => openCreate("campus")}>
                    <Plus className="h-4 w-4" /> Add campus
                  </Button>
                )}
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Code</TableHead>
                      <TableHead>Name</TableHead>
                      <TableHead>Location</TableHead>
                      <TableHead>Departments</TableHead>
                      <TableHead>Treasury</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {visibleCampuses.length === 0
                      ? empty(canCreateCampus ? "No campuses yet. Add your first campus." : "No campus in your scope yet. A super admin adds campuses.", 6)
                      : visibleCampuses.map((c) => (
                          <TableRow key={c.id} className={c.archivedAt ? "opacity-60" : undefined}>
                            <TableCell><Badge variant="secondary" className="font-mono">{c.code}</Badge></TableCell>
                            <TableCell className="font-medium">
                              {c.name}
                              {c.archivedAt ? <Badge variant="outline" className="ml-2">Archived</Badge> : null}
                            </TableCell>
                            <TableCell className="text-muted-foreground">{c.location || "—"}</TableCell>
                            <TableCell>{c.departmentCount}</TableCell>
                            <TableCell>{treasuryCell(c)}</TableCell>
                            <TableCell>{rowActions("campus", c)}</TableCell>
                          </TableRow>
                        ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>

          {/* Departments */}
          <TabsContent value="departments">
            <Card className="border-border">
              <CardHeader className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <CardTitle>Departments</CardTitle>
                  <CardDescription>
                    {selectedCampus ? `${visibleDepartments.length} department(s) at ${selectedCampus.name}` : "Add a campus first"}
                  </CardDescription>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <Select value={deptCampus} onValueChange={setDeptCampus} disabled={visibleCampuses.length === 0}>
                    <SelectTrigger className="w-56" aria-label="Campus">
                      <SelectValue placeholder="Choose a campus" />
                    </SelectTrigger>
                    <SelectContent>
                      {visibleCampuses.map((c) => (
                        <SelectItem key={c.id} value={String(c.id)}>{c.name}{c.archivedAt ? " (archived)" : ""}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button onClick={() => openCreate("department")} disabled={!deptCampus || Boolean(selectedCampus?.archivedAt)}>
                    <Plus className="h-4 w-4" /> Add department
                  </Button>
                </div>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Code</TableHead>
                      <TableHead>Name</TableHead>
                      <TableHead>Courses</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {visibleDepartments.length === 0
                      ? empty(deptCampus ? "No departments on this campus yet." : "Add a campus first.", 4)
                      : visibleDepartments.map((d) => (
                          <TableRow key={d.id} className={d.archivedAt ? "opacity-60" : undefined}>
                            <TableCell><Badge variant="secondary" className="font-mono">{d.code}</Badge></TableCell>
                            <TableCell className="font-medium">
                              {d.name}
                              {d.archivedAt ? <Badge variant="outline" className="ml-2">Archived</Badge> : null}
                            </TableCell>
                            <TableCell>{d.courseCount}</TableCell>
                            <TableCell>{rowActions("department", d)}</TableCell>
                          </TableRow>
                        ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>

          {/* Courses */}
          <TabsContent value="courses">
            <Card className="border-border">
              <CardHeader className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
                <div>
                  <CardTitle>Courses</CardTitle>
                  <CardDescription>
                    {selectedDept
                      ? `${visibleCourses.length} course(s) in ${selectedDept.name} · ${selectedDept.campusName}`
                      : "Add a department first"}
                  </CardDescription>
                </div>
                <div className="flex flex-wrap items-center gap-3">
                  <Select value={courseDept} onValueChange={setCourseDept} disabled={visibleAllDepartments.length === 0}>
                    <SelectTrigger className="w-72" aria-label="Department">
                      <SelectValue placeholder="Choose a department" />
                    </SelectTrigger>
                    <SelectContent>
                      {visibleAllDepartments.map((d) => (
                        <SelectItem key={d.id} value={String(d.id)}>
                          {d.campusName} · {d.name}{d.archivedAt ? " (archived)" : ""}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Button onClick={() => openCreate("course")} disabled={!courseDept || Boolean(selectedDept?.archivedAt)}>
                    <Plus className="h-4 w-4" /> Add course
                  </Button>
                </div>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Code</TableHead>
                      <TableHead>Name</TableHead>
                      <TableHead>Credits</TableHead>
                      <TableHead>Description</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {visibleCourses.length === 0
                      ? empty(courseDept ? "No courses in this department yet." : "Add a department first.", 5)
                      : visibleCourses.map((k) => (
                          <TableRow key={k.id} className={k.archivedAt ? "opacity-60" : undefined}>
                            <TableCell><Badge variant="secondary" className="font-mono">{k.code}</Badge></TableCell>
                            <TableCell className="font-medium">
                              {k.name}
                              {k.archivedAt ? <Badge variant="outline" className="ml-2">Archived</Badge> : null}
                            </TableCell>
                            <TableCell>{k.credits ?? "—"}</TableCell>
                            <TableCell className="max-w-xs truncate text-muted-foreground">{k.description || "—"}</TableCell>
                            <TableCell>{rowActions("course", k)}</TableCell>
                          </TableRow>
                        ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </TabsContent>
        </Tabs>
      </div>

      {/* Campus Treasury address: super admin sets or changes it; everyone else sees it read-only */}
      <Dialog open={treasuryCampus !== null} onOpenChange={(open) => !open && setTreasuryCampus(null)}>
        <DialogContent>
          {treasuryCampus && (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                if (canSetTreasury && !treasuryCampus.archivedAt && !treasuryCampus.treasuryReadOnly && treasuryView?.readOnly !== true) saveTreasury()
              }}
              className="space-y-4"
            >
              <DialogHeader>
                <DialogTitle>Campus Treasury · {treasuryCampus.name}</DialogTitle>
                <DialogDescription>
                  The Treasury wallet sends each metaBADGE (1 mC Token) and seed payment. metaCAMPUS stores the address
                  only; a human signs every transaction in the Treasury wallet. TestNet only.
                </DialogDescription>
              </DialogHeader>

              <div className="space-y-1 text-sm">
                <div className="text-muted-foreground">In use now</div>
                {treasuryView?.address ? (
                  <>
                    <div className="font-mono text-xs break-all">{treasuryView.address}</div>
                    {treasuryView.source && <div className="text-xs text-muted-foreground">{TREASURY_SOURCE_LABEL[treasuryView.source]}</div>}
                  </>
                ) : treasuryView ? (
                  <div className="text-amber-600 dark:text-amber-400">{TREASURY_NOT_CONFIGURED_MESSAGE}</div>
                ) : (
                  <div className="text-muted-foreground">Loading…</div>
                )}
              </div>

              {canSetTreasury && !treasuryCampus.archivedAt && !treasuryCampus.treasuryReadOnly && treasuryView?.readOnly !== true ? (
                <div className="space-y-2">
                  <Label htmlFor="ac-treasury">Treasury address (TestNet)</Label>
                  <Input id="ac-treasury" value={treasuryInput} maxLength={58} required spellCheck={false}
                    className="font-mono text-xs"
                    onChange={(e) => setTreasuryInput(e.target.value)} placeholder="58-character Algorand address" />
                  <p className="text-xs text-muted-foreground">
                    Saved on this campus and used before the env fallbacks. Each change is recorded in the history below.
                  </p>
                </div>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {treasuryCampus.treasuryReadOnly || treasuryView?.readOnly
                    ? "Read-only demo: the campus Treasury address cannot be changed here."
                    : treasuryCampus.archivedAt
                    ? "Archived campus: unarchive it first to change the Treasury."
                    : "Read-only. Only a super admin can set or change the campus Treasury address."}
                </p>
              )}

              {treasuryView && treasuryView.history.length > 0 && (
                <div className="space-y-1">
                  <div className="text-sm text-muted-foreground">History</div>
                  <ul className="max-h-40 space-y-1 overflow-y-auto text-xs">
                    {treasuryView.history.map((h) => (
                      <li key={h.id} className="font-mono">
                        {new Date(h.changedAt).toLocaleString()} · {h.oldAddress ? shortAddress(h.oldAddress) : "(unset)"} → {shortAddress(h.newAddress)}
                        {h.changedBy ? ` · ${h.changedBy}` : ""}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setTreasuryCampus(null)}>Close</Button>
                {canSetTreasury && !treasuryCampus.archivedAt && !treasuryCampus.treasuryReadOnly && treasuryView?.readOnly !== true && (
                  <Button type="submit" disabled={treasurySaving || !treasuryInput.trim()}>
                    {treasurySaving ? "Saving…" : "Save Treasury"}
                  </Button>
                )}
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {/* Add / edit dialog */}
      <Dialog open={dialog !== null} onOpenChange={(open) => !open && setDialog(null)}>
        <DialogContent>
          {dialog && (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                save()
              }}
              className="space-y-4"
            >
              <DialogHeader>
                <DialogTitle>
                  {dialog.editId ? "Edit" : "Add"} {LABEL[dialog.kind].toLowerCase()}
                </DialogTitle>
                <DialogDescription>
                  Codes must be unique{dialog.kind === "campus" ? "" : dialog.kind === "department" ? " within a campus" : " within a department"}.
                </DialogDescription>
              </DialogHeader>

              {dialog.kind === "department" && (
                <div className="space-y-2">
                  <Label>Campus</Label>
                  <Select value={form.parentId} onValueChange={(v) => setForm({ ...form, parentId: v })}>
                    <SelectTrigger aria-label="Campus"><SelectValue placeholder="Choose a campus" /></SelectTrigger>
                    <SelectContent>
                      {activeCampuses.map((c) => (
                        <SelectItem key={c.id} value={String(c.id)}>{c.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
              {dialog.kind === "course" && (
                <div className="space-y-2">
                  <Label>Department</Label>
                  <Select value={form.parentId} onValueChange={(v) => setForm({ ...form, parentId: v })}>
                    <SelectTrigger aria-label="Department"><SelectValue placeholder="Choose a department" /></SelectTrigger>
                    <SelectContent>
                      {activeDepartments.map((d) => (
                        <SelectItem key={d.id} value={String(d.id)}>{d.campusName} · {d.name}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}

              <div className="grid gap-4 sm:grid-cols-3">
                <div className="space-y-2">
                  <Label htmlFor="ac-code">Code</Label>
                  <Input id="ac-code" value={form.code} maxLength={20} required
                    onChange={(e) => setForm({ ...form, code: e.target.value })} placeholder="e.g. CS101" />
                </div>
                <div className="space-y-2 sm:col-span-2">
                  <Label htmlFor="ac-name">Name</Label>
                  <Input id="ac-name" value={form.name} maxLength={160} required
                    onChange={(e) => setForm({ ...form, name: e.target.value })} />
                </div>
              </div>

              {dialog.kind === "campus" && (
                <div className="space-y-2">
                  <Label htmlFor="ac-location">Location (optional)</Label>
                  <Input id="ac-location" value={form.location} maxLength={120}
                    onChange={(e) => setForm({ ...form, location: e.target.value })} />
                </div>
              )}
              {dialog.kind === "course" && (
                <>
                  <div className="space-y-2">
                    <Label htmlFor="ac-credits">Credits (optional)</Label>
                    <Input id="ac-credits" type="number" min={0} max={60} value={form.credits}
                      onChange={(e) => setForm({ ...form, credits: e.target.value })} />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="ac-desc">Description (optional)</Label>
                    <Textarea id="ac-desc" rows={3} maxLength={1000} value={form.description}
                      onChange={(e) => setForm({ ...form, description: e.target.value })} />
                  </div>
                </>
              )}

              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setDialog(null)}>Cancel</Button>
                <Button type="submit" disabled={saving}>
                  {saving ? "Saving…" : dialog.editId ? "Save changes" : `Add ${LABEL[dialog.kind].toLowerCase()}`}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

    </div>
  )
}

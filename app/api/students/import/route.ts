import { NextRequest } from 'next/server'
import { readJson } from '@/lib/academic-api'
import { AcademicError, parseId } from '@/lib/academic-structure'
import { assertCampusIdAccess, studentMethodNotAllowed, studentRoute } from '@/lib/student-api'
import { parseStudentCsv } from '@/lib/student-records'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

/**
 * POST /api/students/import — SIS batch import.
 * JSON: { campusId, rows: [{ studentId, name? }, ...] } or { campusId, students: [...] }.
 * CSV: text/csv body with a campusId query param; header must include studentId or student_id.
 * Idempotent on (campusId, studentId). Per-row created/updated/unchanged/error. Cap 500 rows.
 */
export async function POST(request: NextRequest) {
  return studentRoute(request, async (store, session) => {
    const contentType = (request.headers.get('content-type') || '').toLowerCase()
    let campusId: number
    let rows: unknown[]

    if (contentType.includes('text/csv') || contentType.includes('application/csv')) {
      const rawCampus = request.nextUrl.searchParams.get('campusId')
      if (!rawCampus) throw new AcademicError(400, 'campusId query parameter is required for CSV import')
      campusId = parseId(rawCampus, 'campusId')
      const text = await request.text()
      rows = parseStudentCsv(text)
    } else {
      const body = await readJson(request)
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new AcademicError(400, 'Request body must be a JSON object with campusId and rows')
      }
      const obj = body as Record<string, unknown>
      campusId = parseId(obj.campusId, 'campusId')
      const list = obj.rows ?? obj.students
      if (!Array.isArray(list)) throw new AcademicError(400, 'rows must be an array')
      rows = list
    }

    await assertCampusIdAccess(session, campusId, 'write access')
    return store.importStudents(campusId, rows)
  })
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Deleting is not permitted. Archive the student instead.', 'POST')
}

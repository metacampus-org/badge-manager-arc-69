import { NextRequest } from 'next/server'
import { parseId } from '@/lib/academic-structure'
import { assertStudentCampusAccess, studentMethodNotAllowed, studentRoute } from '@/lib/student-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ id: string }> }

/** GET /api/students/:id (includes archived students) */
export async function GET(request: NextRequest, { params }: Ctx) {
  const { id } = await params
  return studentRoute(request, async (store, session) => {
    const student = await store.getStudent(parseId(id))
    await assertStudentCampusAccess(session, student)
    return student
  })
}

export async function DELETE(request: NextRequest) {
  return studentMethodNotAllowed(request, 'Deleting is not permitted. Archive the student instead.', 'GET')
}

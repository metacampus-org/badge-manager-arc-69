import { NextRequest } from 'next/server'
import { parseId } from '@/lib/academic-structure'
import { assertStudentCampusAccess, studentRoute } from '@/lib/student-api'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ id: string }> }

export async function POST(request: NextRequest, { params }: Ctx) {
  const { id } = await params
  return studentRoute(request, async (store, session) => {
    const student = await store.getStudent(parseId(id))
    await assertStudentCampusAccess(session, student)
    return store.unarchiveStudent(student.id)
  })
}

import { NextRequest } from 'next/server'
import { academicRoute } from '@/lib/academic-api'
import { parseId } from '@/lib/academic-structure'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

type Ctx = { params: Promise<{ id: string }> }

export async function POST(request: NextRequest, { params }: Ctx) {
  const { id } = await params
  return academicRoute(request, (repo) => repo.unarchiveDepartment(parseId(id)))
}

import { NextResponse } from 'next/server'
import { isAdmin } from '@/lib/auth'
import { db } from '@/lib/db'
import type { Prisma } from '@prisma/client'

/**
 * Holoo integration (phase 1) — the synced product list for the panel
 * (GET ?q=&page=&pageSize=). Read-only view over ErpProduct (Holoo-owned
 * accounting data: prices etc.). Search matches name/code/group.
 */
export async function GET(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  const url = new URL(req.url)
  const q = (url.searchParams.get('q') || '').trim()
  const page = Math.max(1, Number(url.searchParams.get('page')) || 1)
  const pageSize = Math.min(100, Math.max(10, Number(url.searchParams.get('pageSize')) || 25))

  const where: Prisma.ErpProductWhereInput = q
    ? {
        OR: [
          { name: { contains: q } },
          { code: { contains: q } },
          { group: { contains: q } },
        ],
      }
    : {}

  const [items, total] = await Promise.all([
    db.erpProduct.findMany({
      where,
      orderBy: { name: 'asc' },
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: {
        erpCode: true,
        code: true,
        name: true,
        few: true,
        buyPrice: true,
        sellPrice: true,
        group: true,
        active: true,
        lastSyncedAt: true,
      },
    }),
    db.erpProduct.count({ where }),
  ])
  return NextResponse.json({ ok: true, items, total, page, pageSize })
}

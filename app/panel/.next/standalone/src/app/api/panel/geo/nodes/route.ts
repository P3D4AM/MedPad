import { NextResponse } from 'next/server'
import { db } from '@/lib/db'
import { isAdmin } from '@/lib/auth'
import { normalizeFa } from '@/lib/iran-cities'
import { GEO_PARENT_RULES, isGeoAreaType } from '@/lib/geo-areas'
import { writeAudit } from '@/lib/audit'

/**
 * Phase 5 (geo) — POST /api/panel/geo/nodes (admin session)
 *
 * Create a geo node (zone | neighborhood | street — provinces and cities
 * are SEED-ONLY, the packaged dataset owns them). This is the structured
 * path the roadmap asks for: adding a neighborhood or street through the
 * API always NORMALIZES the name, so «کوی سلمان» / «کوي سلمان» / «کوی
 * سلمان» can never become three nodes («جلوگیری از رکورد تکراری با املای
 * متفاوت»).
 *
 * Body: { type, parentId, name, code?, lat?, lng? }
 *  - type must be zone|neighborhood|street with a parent allowed by
 *    GEO_PARENT_RULES (zone→city, neighborhood→zone|city, street→city|neighborhood)
 *  - the (parentId, normalizedName) pair must not already exist → 409 with
 *    the existing node's name so the admin sees the duplicate
 *  - code, when given, must be unique → 409
 */
export async function POST(req: Request) {
  if (!(await isAdmin())) {
    return NextResponse.json({ ok: false, error: 'unauthorized' }, { status: 401 })
  }
  let b: Record<string, unknown>
  try {
    b = (await req.json()) as Record<string, unknown>
  } catch {
    return NextResponse.json({ ok: false, error: 'بدنهٔ درخواست نامعتبر است' }, { status: 400 })
  }
  const type = typeof b.type === 'string' ? b.type : ''
  if (!isGeoAreaType(type) || type === 'province' || type === 'city') {
    return NextResponse.json({ ok: false, error: 'نوع گره فقط محدوده، محله یا خیابان می‌تواند باشد (استان و شهر فقط از طریق دادهٔ بستهٔ نصب)' }, { status: 400 })
  }
  const parentId = typeof b.parentId === 'string' ? b.parentId.trim() : ''
  if (!parentId) return NextResponse.json({ ok: false, error: 'گرهٔ والد مشخص نیست' }, { status: 400 })
  const name = typeof b.name === 'string' ? b.name.trim() : ''
  if (!name || name.length > 120) {
    return NextResponse.json({ ok: false, error: 'نام گره نامعتبر است (۱ تا ۱۲۰ نویسه)' }, { status: 400 })
  }
  const parent = await db.geoArea.findUnique({ where: { id: parentId } })
  if (!parent || !parent.active) {
    return NextResponse.json({ ok: false, error: 'گرهٔ والد موجود یا فعال نیست' }, { status: 400 })
  }
  if (!GEO_PARENT_RULES[type].includes(parent.type as never)) {
    return NextResponse.json(
      { ok: false, error: `والد مجاز برای «${type === 'zone' ? 'محدوده' : type === 'neighborhood' ? 'محله' : 'خیابان'}» در این ساختار نیست (والد فعلی: ${parent.type})` },
      { status: 400 },
    )
  }

  const normalizedName = normalizeFa(name)
  const dup = await db.geoArea.findFirst({ where: { parentId, type, normalizedName } })
  if (dup) {
    return NextResponse.json(
      { ok: false, error: `گره‌ای با همین نام در همین والد از قبل وجود دارد: «${dup.name}» — برای جلوگیری از رکورد تکراری، همان گره را ویرایش کنید` },
      { status: 409 },
    )
  }
  const code = typeof b.code === 'string' && b.code.trim() ? b.code.trim() : undefined
  if (code) {
    const dupCode = await db.geoArea.findUnique({ where: { code } })
    if (dupCode) return NextResponse.json({ ok: false, error: `کد «${code}» تکراری است` }, { status: 409 })
  }
  const lat = typeof b.lat === 'number' ? b.lat : undefined
  const lng = typeof b.lng === 'number' ? b.lng : undefined
  const hasCoords = typeof lat === 'number' && typeof lng === 'number' && Math.abs(lat) <= 90 && Math.abs(lng) <= 180

  const row = await db.geoArea.create({
    data: {
      type,
      parentId,
      name,
      normalizedName,
      code,
      ...(hasCoords ? { lat, lng } : {}),
      source: 'ایجاد دستی توسط مدیر',
      sourceDate: new Date().toISOString().slice(0, 10),
    },
  })
  await writeAudit({
    action: 'geo.node.create',
    targetType: 'GeoArea',
    targetId: row.id,
    detail: `ایجاد گرهٔ جغرافیایی (${type}) «${name}» زیر «${parent.name}»`,
  })
  return NextResponse.json({ ok: true, node: { id: row.id, name: row.name, type: row.type, parentId: row.parentId } }, { status: 201 })
}

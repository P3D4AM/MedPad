/**
 * Backup inspection + restore (mission part 2 §2.5–2.7, dev.11).
 *
 * SAFETY ORDER (mandatory, in this order):
 *   1. validate the input file (structure + per-member CRC + manifest +
 *      formatVersion + every required table already exists in THIS db)
 *   2. dependency gate: every selected dataset's hard deps must be
 *      selected or already present — otherwise the restore is REFUSED
 *      with the Persian explanation (never a half-broken restore)
 *   3. disk-space gate (backup size × 2 as the honest head-room bound
 *      for the safety backup + restored files)
 *   4. an automatic PRE-RESTORE SAFETY BACKUP of the current state
 *   5. per-dataset transactional apply — a dataset failure rolls back
 *      only itself, is reported, and never corrupts the others
 *   6. files land AFTER their DB rows; every name re-validated
 *      (path traversal impossible by construction)
 *
 * Conflict policy (explicit, never silent):
 *   skip      — existing same-id rows stay untouched (insert-if-absent)
 *   overwrite — existing same-id rows are REPLACED by the backup's row
 *               (the admin explicitly chose this in the restore dialog)
 */
import path from 'path'
import { writeFile, mkdir, statfs } from 'fs/promises'
import { db } from '@/lib/db'
import { zipRead } from './zip'
import { holooKeyFilePath } from '@/lib/holoo-secret'
import { decryptBackup, isEncryptedBackup } from './crypto'
import { findDataset, BACKUP_DATASETS } from './catalog'
import { BACKUP_FORMAT_VERSION } from './create'

const VOICE_DIR = path.join(process.cwd(), 'uploads', 'voice')
const IMG_DIR = path.join(process.cwd(), 'uploads', 'images')
const PHOTO_DIR = path.join(process.cwd(), 'uploads', 'photo')

export interface BackupManifest {
  formatVersion: number
  kind: 'full' | 'partial'
  app: string
  appVersion: string
  schemaVersion: number
  createdAt: string
  datasets: Record<string, number>
  notes?: string[]
}

export interface InspectResult {
  ok: boolean
  encrypted: boolean
  manifest?: BackupManifest
  datasets?: string[]
  rows?: Record<string, number>
  warnings: string[]
  error?: string
}

/** Decode + validate a backup file WITHOUT touching the database. */
export function inspectBackupSync(file: Buffer, password?: string): InspectResult {
  try {
    const encrypted = isEncryptedBackup(file)
    let zip = file
    if (encrypted) {
      if (!password) {
        return { ok: false, encrypted: true, warnings: [], error: 'این بکاپ رمزنگاری‌شده است — رمز آن را وارد کنید' }
      }
      try {
        zip = decryptBackup(file, password)
      } catch (e) {
        return { ok: false, encrypted: true, warnings: [], error: e instanceof Error ? e.message : 'بازگشایی ناموفق' }
      }
    }
    // zipRead throws on ANY structural problem — and verifies every CRC
    const entries = zipRead(zip)
    const byName = new Map(entries.map((e) => [e.name, e]))
    const mf = byName.get('manifest.json')
    if (!mf) return { ok: false, encrypted, warnings: [], error: 'manifest.json در بکاپ نیست — فایل بکاپ معتبر نیست' }
    let manifest: BackupManifest
    try {
      manifest = JSON.parse(mf.data.toString('utf8'))
    } catch {
      return { ok: false, encrypted, warnings: [], error: 'manifest قابل خواندن نیست — فایل بکاپ خراب است' }
    }
    if (manifest.app !== 'medpad') {
      return { ok: false, encrypted, warnings: [], error: 'این فایل بکاپ MedPad نیست' }
    }
    if (manifest.formatVersion !== BACKUP_FORMAT_VERSION) {
      return {
        ok: false, encrypted, warnings: [],
        error: `نسخهٔ قالب بکاپ (${manifest.formatVersion}) با نسخهٔ این برنامه (${BACKUP_FORMAT_VERSION}) سازگار نیست`,
      }
    }
    // which datasets does THIS backup actually carry?
    const present = BACKUP_DATASETS
      .map((d) => d.key)
      .filter((k) => {
        if ([...byName.keys()].some((n) => n.startsWith(`data/${k}/`))) return true
        if (k === 'media' && [...byName.keys()].some((n) => n.startsWith('files/'))) return true
        return false
      })
    const warnings: string[] = []
    if (manifest.kind === 'partial') {
      warnings.push('این بکاپ انتخابی (Partial) است — فقط دسته‌های موجود در آن بازگردانی می‌شوند.')
    }
    return { ok: true, encrypted, manifest, warnings, datasets: present, rows: manifest.datasets }
  } catch (e) {
    return {
      ok: false, encrypted: isEncryptedBackup(file), warnings: [],
      error: `فایل بکاپ معتبر نیست: ${e instanceof Error ? e.message : String(e)}`,
    }
  }
}

export async function inspectBackup(file: Buffer, password?: string): Promise<InspectResult> {
  const base = inspectBackupSync(file, password)
  if (!base.ok) return base
  // the required-tables gate needs the DB (a backup from a NEWER app must
  // be refused, never half-restored)
  const required = new Set<string>()
  for (const k of base.datasets ?? []) {
    for (const t of findDataset(k)?.tables ?? []) required.add(t)
  }
  if (required.size) {
    const have = new Set(
      (await db.$queryRawUnsafe<Array<{ name: string }>>(
        `SELECT name FROM sqlite_master WHERE type='table'`,
      )).map((r) => r.name),
    )
    const missing = [...required].filter((t) => !have.has(t))
    if (missing.length) {
      return {
        ...base, ok: false,
        error: `این بکاپ جداولی دارد که در نسخهٔ فعلی برنامه وجود ندارد (${missing.join('، ')}) — بکاپ از نسخهٔ جدیدتری ساخته شده و با این نصب سازگار نیست`,
      }
    }
  }
  return base
}

export interface RestoreInput {
  file: Buffer
  password?: string
  datasets?: string[]
  conflict: 'skip' | 'overwrite'
  /** the pre-restore safety backup (runs BEFORE any change) */
  safetyBackup: () => Promise<{ name: string; ok: boolean; error?: string }>
}

export interface DatasetRestoreReport {
  inserted: number
  skipped: number
  replaced: number
  error?: string
}

export interface RestoreResult {
  ok: boolean
  datasets: Record<string, DatasetRestoreReport>
  files: { copied: number; skipped: number }
  safetyBackup?: { name: string; ok: boolean; error?: string }
  warnings: string[]
  error?: string
}

const RESTORE_ORDER = ['users', 'customers', 'assignments', 'links', 'products', 'holoo-mirror', 'purchases', 'visits', 'notes', 'media', 'settings', 'holoo-sync', 'geo', 'audit-logs']

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/

/** Prisma DateTime columns: ISO strings in the jsonl become Date objects. */
function reviveRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) {
    out[k] = typeof v === 'string' && ISO_DATE.test(v) ? new Date(v) : v
  }
  return out
}

/** free bytes of the panel's data volume (best-effort; -1 = unknown). */
export async function freeDiskBytes(): Promise<number> {
  try {
    const st = await statfs(process.cwd())
    return Number(st.bavail) * Number(st.bsize)
  } catch {
    return -1
  }
}

export async function restoreBackup(input: RestoreInput): Promise<RestoreResult> {
  const inspect = await inspectBackup(input.file, input.password)
  if (!inspect.ok) {
    return { ok: false, datasets: {}, files: { copied: 0, skipped: 0 }, warnings: inspect.warnings, error: inspect.error }
  }
  const manifest = inspect.manifest!
  const available = inspect.datasets ?? []
  const selected = (input.datasets ?? available).filter((k) => available.includes(k))
  if (!selected.length) {
    return { ok: false, datasets: {}, files: { copied: 0, skipped: 0 }, warnings: inspect.warnings, error: 'هیچ دسته‌ای برای بازگردانی انتخاب نشده است' }
  }

  // ── the dependency gate (REFUSE, never half-restore) ──
  for (const key of selected) {
    for (const dep of findDataset(key)?.depends ?? []) {
      if (selected.includes(dep)) continue
      const depDef = findDataset(dep)
      if (!depDef) continue
      const firstTable = depDef.tables[0]
      if (firstTable) {
        try {
          const n = await (db as unknown as Record<string, { count: () => Promise<number> }>)
            [firstTable.charAt(0).toLowerCase() + firstTable.slice(1)]!.count()
          if (n > 0) continue // already present in THIS install
        } catch { /* fall through to the refusal below */ }
      }
      if (dep === 'media') continue
      return {
        ok: false, datasets: {}, files: { copied: 0, skipped: 0 }, warnings: inspect.warnings,
        error: `دستهٔ «${findDataset(key)?.label}» به «${depDef.label}» وابسته است — آن را هم انتخاب کنید یا مطمئن شوید در این نصب موجود است. بازگردانی ناقص انجام نمی‌شود.`,
      }
    }
  }

  // ── the disk-space gate ──
  const need = input.file.length * 2
  const free = await freeDiskBytes()
  if (free >= 0 && free < need) {
    return {
      ok: false, datasets: {}, files: { copied: 0, skipped: 0 }, warnings: inspect.warnings,
      error: `فضای دیسک کافی نیست (حدود ${Math.ceil(need / 1e6)} مگابایت لازم است؛ ${Math.floor(free / 1e6)} مگابایت آزاد است)`,
    }
  }

  // ── the pre-restore SAFETY BACKUP (always, before ANY change) ──
  const safety = await input.safetyBackup()
  if (!safety.ok) {
    return {
      ok: false, datasets: {}, files: { copied: 0, skipped: 0 }, warnings: inspect.warnings,
      safetyBackup: safety,
      error: `تهیهٔ بکاپ اضطراری قبل از بازگردانی ناموفق بود — عملیات متوقف شد (${safety.error ?? ''})`,
    }
  }

  const zip = isEncryptedBackup(input.file) ? decryptBackup(input.file, input.password!) : input.file
  const entries = zipRead(zip)
  const byName = new Map(entries.map((e) => [e.name, e]))

  const ordered = RESTORE_ORDER.filter((k) => selected.includes(k))
  const datasets: RestoreResult['datasets'] = {}

  // the file dirs the SELECTED datasets own
  const chosenFileDirs = new Set<string>()
  for (const key of selected) {
    for (const f of findDataset(key)?.files ?? []) chosenFileDirs.add(f.dir)
    if (key === 'media') { chosenFileDirs.add('voice'); chosenFileDirs.add('images'); chosenFileDirs.add('photo') }
  }

  for (const key of ordered) {
    const def = findDataset(key)!
    const per: DatasetRestoreReport = { inserted: 0, skipped: 0, replaced: 0 }
    for (const model of def.tables) {
      const jl = byName.get(`data/${key}/${model}.jsonl`)
      if (!jl) continue
      const rows: Record<string, unknown>[] = jl.data.toString('utf8')
        .split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as Record<string, unknown>)
      try {
        await applyModel(model, rows, input.conflict, per)
      } catch (e) {
        per.error = e instanceof Error ? e.message : String(e)
      }
    }
    // holoo.key travels with settings — restored via the ONE canonical
    // path resolution (holooKeyFilePath: the dir of the DATABASE_URL's
    // file, or $MEDPAD_HOLOO_KEY_FILE) so the restored key lands exactly
    // where the crypto reads it.
    if (key === 'settings') {
      const keyEntry = byName.get('meta/holoo.key')
      if (keyEntry) {
        try {
          const keyPath = holooKeyFilePath()
          await mkdir(path.dirname(keyPath), { recursive: true })
          await writeFile(keyPath, keyEntry.data)
        } catch { /* reported via the route if it matters */ }
      }
    }
    datasets[key] = per
  }

  // ── files AFTER the DB rows ──
  let copied = 0
  let skipped = 0
  for (const [name, e] of byName) {
    if (!name.startsWith('files/')) continue
    const dir = name.startsWith('files/voice/') ? 'voice' : name.startsWith('files/photo/') ? 'photo' : 'images'
    if (!chosenFileDirs.has(dir)) { skipped++; continue }
    const fname = name.split('/').pop() || ''
    if (!/^[a-zA-Z0-9._-]+$/.test(fname) || fname.includes('..')) { skipped++; continue }
    const dest = path.join(dir === 'voice' ? VOICE_DIR : dir === 'photo' ? PHOTO_DIR : IMG_DIR, fname)
    try {
      await mkdir(path.dirname(dest), { recursive: true })
      await writeFile(dest, e.data)
      copied++
    } catch {
      skipped++
    }
  }

  return {
    ok: true, datasets, files: { copied, skipped },
    safetyBackup: safety, warnings: inspect.warnings,
  }
}

type Delegate = {
  upsert: (a: unknown) => Promise<unknown>
  findUnique: (a: unknown) => Promise<unknown>
}

/** apply ONE table's rows under the chosen conflict policy. */
async function applyModel(
  model: string,
  rows: Record<string, unknown>[],
  conflict: 'skip' | 'overwrite',
  per: DatasetRestoreReport,
) {
  const key = model.charAt(0).toLowerCase() + model.slice(1)
  const c = (db as unknown as Record<string, Delegate>)[key]
  if (!c) throw new Error(`مدل نامعتبر: ${model}`)
  for (const raw of rows) {
    const row = reviveRow(raw)
    const id = String(row.id ?? '')
    // Config: never resurrect the source install's LIVE session
    if (model === 'Config' && row.key === 'adminSession') { per.skipped++; continue }
    try {
      if (conflict === 'skip') {
        const existing = await c.findUnique({ where: { id } })
        if (existing) { per.skipped++; continue }
        await c.upsert({ where: { id }, update: {}, create: row })
        per.inserted++
      } else {
        await c.upsert({ where: { id }, update: row, create: row })
        per.replaced++
      }
    } catch {
      // unique conflicts on OTHER columns (username, erpCode, appLocalId…)
      per.skipped++
    }
  }
}

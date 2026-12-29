/**
 * Backup creation (mission part 2 §2.3/2.4, dev.11) — the snapshot
 * builder. One consistent DB snapshot (a single Prisma transaction
 * reads EVERY selected table), the referenced file bytes, and a
 * manifest; packaged as a ZIP (dependency-free zip.ts), optionally
 * encrypted (crypto.ts). The result is portable across installs: NO
 * absolute paths anywhere in the archive.
 *
 * Layout of a backup file:
 *   manifest.json                  formatVersion/kind/versions/datasets
 *   data/<dataset>/<Model>.jsonl   one JSON row per line (ids preserved)
 *   files/voice/<name>             the referenced voice files
 *   files/images/<name>            the referenced gallery images
 *   files/photo/<name>             the check-in/out photos (Phase 19)
 *   meta/holoo.key                (settings dataset) the AES master key
 *                                  the encrypted Holoo credentials need
 */
import path from 'path'
import { readFile, writeFile, mkdir, readdir } from 'fs/promises'
import { db } from '@/lib/db'
import { zipWrite } from './zip'
import { encryptBackup } from './crypto'
import { BACKUP_DATASETS, findDataset } from './catalog'
import { holooKeyFilePath } from '@/lib/holoo-secret'

export const BACKUP_FORMAT_VERSION = 1

const VOICE_DIR = path.join(process.cwd(), 'uploads', 'voice')
const IMG_DIR = path.join(process.cwd(), 'uploads', 'images')
const PHOTO_DIR = path.join(process.cwd(), 'uploads', 'photo')

type Tx = Record<string, { findMany: () => Promise<Record<string, unknown>[]> }>

export interface CreateBackupInput {
  /** dataset keys; empty/undefined = ALL datasets (full backup) */
  datasets?: string[]
  /** optional password → AES-256-GCM encrypted backup */
  password?: string
  /** the backups directory (validated by the store) */
  outDir: string
}

export interface CreateBackupResult {
  ok: boolean
  name: string
  size: number
  tookMs: number
  kind: 'full' | 'partial'
  datasets: Record<string, number>
  encrypted: boolean
  error?: string
}

export async function createBackup(input: CreateBackupInput): Promise<CreateBackupResult> {
  const t0 = Date.now()
  const wanted = (input.datasets ?? []).filter((k) => findDataset(k))
  const all = wanted.length === 0
  const defs = all ? BACKUP_DATASETS : BACKUP_DATASETS.filter((d) => wanted.includes(d.key))
  if (!defs.length) {
    return { ok: false, error: 'هیچ دستهٔ معتبری انتخاب نشده است', name: '', size: 0, tookMs: 0, kind: 'partial', datasets: {}, encrypted: false }
  }

  const entries: Array<{ name: string; data: Buffer; compress?: boolean }> = []
  const datasetRows: Record<string, number> = {}

  // ── ONE transaction = one consistent snapshot across every table ──
  await db.$transaction(
    async (tx) => {
      const t = tx as unknown as Tx
      for (const def of defs) {
        let n = 0
        for (const model of def.tables) {
          const rows = await t[model.charAt(0).toLowerCase() + model.slice(1)]!.findMany()
          // ALWAYS write the member — an empty dataset is PRESENT in the
          // backup (zero rows) so the restore's dataset/dependency logic
          // sees it, instead of a silently-absent dataset.
          entries.push({
            name: `data/${def.key}/${model}.jsonl`,
            data: Buffer.from(rows.map((r) => JSON.stringify(r)).join('\n'), 'utf8'),
          })
          n += rows.length
        }
        // media carries files only — a zero-file media dataset still gets
        // its (empty) marker so its presence is detectable the same way
        if (!def.tables.length) {
          entries.push({ name: `data/${def.key}/MEDIA.jsonl`, data: Buffer.alloc(0) })
        }
        datasetRows[def.key] = n
        // media files: read INSIDE the transaction — the row set defines
        // the file set (a file added after this read belongs to a LATER
        // snapshot; the row would be absent too)
        for (const f of def.files ?? []) {
          const rows = await t[f.via]!.findMany()
          for (const r of rows) {
            const fname = String(r.filename ?? r.path ?? '').split('/').pop() || ''
            if (!/^[a-zA-Z0-9._-]+$/.test(fname) || fname.includes('..')) continue
            const dir = f.dir === 'voice' ? VOICE_DIR : f.dir === 'photo' ? PHOTO_DIR : IMG_DIR
            let bytes: Buffer
            try {
              bytes = await readFile(path.join(dir, fname))
            } catch {
              continue // file missing on disk — the row is still backed up
            }
            entries.push({ name: `files/${f.dir}/${fname}`, data: bytes, compress: false })
          }
        }
      }
    },
    { timeout: 120000 },
  )

  // holoo.key travels with the settings dataset (restore onto a NEW
  // install needs it to decrypt the stored Holoo credentials). The path
  // resolution is the ONE canonical one — holooKeyFilePath() (the dir of
  // the DATABASE_URL's file, or $MEDPAD_HOLOO_KEY_FILE) — the same
  // function the crypto itself uses, so the backup always carries THE key
  // the encrypted credentials actually need (audit: a process.cwd()-based
  // guess diverged from the real location on standalone installs).
  if (defs.some((d) => d.key === 'settings')) {
    try {
      const keyBytes = await readFile(holooKeyFilePath())
      entries.push({ name: 'meta/holoo.key', data: keyBytes, compress: false })
    } catch { /* no key on this install — nothing to carry */ }
  }

  // FULL = every dataset (explicitly enumerated or defaulted); PARTIAL =
  // any subset. Selecting all 14 keys is the same full backup as {}.
  const kind: 'full' | 'partial' =
    defs.length === BACKUP_DATASETS.length ? 'full' : 'partial'
  const appVersion = process.env.MEDPAD_VERSION
    || (await db.config.findUnique({ where: { key: 'panelVersion' } }))?.value
    || 'unknown'
  const manifest = {
    formatVersion: BACKUP_FORMAT_VERSION,
    kind,
    app: 'medpad',
    appVersion,
    schemaVersion: BACKUP_FORMAT_VERSION,
    createdAt: new Date().toISOString(),
    datasets: datasetRows,
    notes: [
      'ids are preserved; the restore conflict policy is chosen at restore time',
      'device/session state (tokens, push subscriptions, location pings) is excluded by design',
    ],
  }
  entries.unshift({ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') })

  let payload = zipWrite(entries.map((e) => ({ name: e.name, data: e.data, compress: e.compress })))
  let encrypted = false
  if (input.password) {
    payload = encryptBackup(payload, input.password)
    encrypted = true
  }

  // millisecond precision: the previous second-resolution stamp let two
  // backups created within the same second OVERWRITE each other (a
  // restore's automatic safety backup colliding with the very file it was
  // restoring) — the ms suffix makes collisions practically impossible.
  const stamp = new Date().toISOString().replace(/[-:T.]/g, '').slice(0, 17).replace(/(\d{8})(\d{6})(\d{3})/, '$1-$2-$3')
  const name = `medpad-backup-${stamp}${kind === 'partial' ? '-partial' : ''}${encrypted ? '.enc' : '.zip'}`
  const outFile = path.join(input.outDir, name)
  await mkdir(input.outDir, { recursive: true })
  await writeFile(outFile, payload)

  return {
    ok: true, name, size: payload.length, tookMs: Date.now() - t0,
    kind, datasets: datasetRows, encrypted,
  }
}

/** list backup files in a directory (used by tests too) */
export async function listBackupFiles(dir: string): Promise<string[]> {
  try {
    return (await readdir(dir)).filter((f) => f.startsWith('medpad-backup-'))
  } catch {
    return []
  }
}

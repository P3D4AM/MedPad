/**
 * The backup store (mission part 2 §2.8, dev.11) — where backups live,
 * the listing with health checks, download/delete with admin-only
 * guards, retention pruning, and the DAILY AUTO-SCHEDULE (a config-driven
 * boot-time check + a 6-hour re-check interval in instrumentation).
 *
 * Default location: <install>/backups (NEVER inside the repo tree of a
 * dev checkout). A custom absolute path is accepted via Config
 * backup.dir — validated (absolute, no traversal, creatable).
 */
import path from 'path'
// NOTE — the fs module is loaded per-call via `await import('fs')` on
// purpose: Turbopack's output-file tracing flags direct fs calls whose
// path base crosses an `await backupDir()` boundary ("Dynamic filesystem
// access causes tracing of the whole project" — the ENTIRE source tree
// then ships in the standalone bundle; observed Dec 2026). The awaited
// module reference is the SAME escape the media route already uses for
// its Range serving (`await import('fs/promises')`), and the tracer
// handles it cleanly. defaultBackupDir() keeps plain readFileSync —
// its process.cwd()-rooted probe follows the media route's module-level
// pattern and was never flagged.
import { readFileSync as readMarkerFileSync } from 'fs'
import { getConfig, setConfig } from '@/lib/auth'
import { createBackup } from './create'
import { inspectBackupSync } from './restore'

/**
 * The default backup dir = the INSTALL ROOT's backups/ (NOT the Next
 * standalone cwd, which is a build layout detail). The panel server's
 * process.cwd() is the standalone dir; the install root is found by
 * walking up until medpad-config.json appears (the install marker —
 * server-manager.mjs, the services and the db/ folder all live there).
 */
export function defaultBackupDir(): string {
  let dir = process.cwd()
  for (let i = 0; i < 6; i++) {
    try {
      // existsSync(<dynamic path>) makes Turbopack's output-file tracing ship
      // the ENTIRE source tree in the standalone bundle (observed Nov 2026 —
      // the same lesson as holoo-secret.ts): a readFileSync + ENOENT catch
      // probes the install marker without the tracing penalty.
      readMarkerFileSync(path.join(dir, 'medpad-config.json'))
      return path.join(dir, 'backups')
    } catch { /* not this dir — keep walking */ }
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return path.join(process.cwd(), 'backups') // honest fallback
}
export const DEFAULT_BACKUP_DIR = defaultBackupDir()

/** resolve the configured backup dir (validated absolute path). */
export async function backupDir(): Promise<string> {
  const custom = await getConfig('backup.dir', '')
  if (custom && path.isAbsolute(custom) && !custom.includes('..')) {
    return custom
  }
  return defaultBackupDir()
}

export async function setBackupDir(candidate: string): Promise<{ ok: boolean; error?: string }> {
  const p = candidate.trim()
  if (!p) { await setConfig('backup.dir', ''); return { ok: true } }
  if (!path.isAbsolute(p)) return { ok: false, error: 'مسیر باید مطلق باشد (مثلاً D:\\MedPadBackups یا /srv/backups)' }
  if (p.includes('..')) return { ok: false, error: 'مسیر نامعتبر است' }
  const fs = await import('fs')
  try {
    fs.mkdirSync(p, { recursive: true })
  } catch {
    return { ok: false, error: 'مسیر قابل ایجاد نیست' }
  }
  await setConfig('backup.dir', p)
  return { ok: true }
}

export interface BackupFileMeta {
  name: string
  size: number
  createdAt: string // file mtime
  encrypted: boolean
  kind: 'full' | 'partial' | 'unknown'
  /** health = the zip actually parses + manifest validates (crc-checked) */
  healthy: boolean
  healthError?: string
}

export async function listBackups(): Promise<BackupFileMeta[]> {
  const fs = await import('fs')
  const dir = await backupDir()
  let names: string[] = []
  try {
    names = fs.readdirSync(dir).filter((f) => /^medpad-backup-[0-9]/.test(f))
  } catch {
    return []
  }
  const out: BackupFileMeta[] = []
  for (const name of names) {
    try {
      const p = path.join(dir, name)
      const st = fs.statSync(p)
      const head = fs.readFileSync(p)
      const insp = inspectBackupSync(head)
      out.push({
        name, size: st.size,
        createdAt: st.mtime.toISOString(),
        encrypted: insp.encrypted,
        kind: insp.manifest?.kind ?? 'unknown',
        healthy: insp.ok,
        healthError: insp.error,
      })
    } catch (e) {
      out.push({
        name, size: 0, createdAt: new Date(0).toISOString(), encrypted: false,
        kind: 'unknown', healthy: false,
        healthError: e instanceof Error ? e.message : 'نامعتبر',
      })
    }
  }
  out.sort((a, b) => b.name.localeCompare(a.name))
  return out
}

/** read a backup file's bytes — the name is validated (no traversal). */
export async function readBackup(name: string): Promise<Buffer | null> {
  if (!/^medpad-backup-[0-9-]+(-\d{3})?(-partial)?\.(zip|enc)$/.test(name)) return null
  const fs = await import('fs')
  const dir = await backupDir()
  try {
    return fs.readFileSync(path.join(dir, name))
  } catch {
    return null
  }
}

export async function deleteBackup(name: string): Promise<{ ok: boolean; error?: string }> {
  if (!/^medpad-backup-[0-9-]+(-\d{3})?(-partial)?\.(zip|enc)$/.test(name)) {
    return { ok: false, error: 'نام فایل نامعتبر است' }
  }
  const fs = await import('fs')
  const dir = await backupDir()
  try {
    fs.unlinkSync(path.join(dir, name))
    return { ok: true }
  } catch {
    return { ok: false, error: 'حذف ناموفق بود' }
  }
}

/** retention pruning: keep the newest N finished backups. */
export async function pruneByRetention(keep: number): Promise<number> {
  if (!(keep >= 1)) return 0
  const list = await listBackups()
  const drop = list.slice(keep).filter((b) => b.healthy)
  let n = 0
  for (const b of drop) {
    const r = await deleteBackup(b.name)
    if (r.ok) n++
  }
  return n
}

/** move a backup file OUT (for the «انتقال به محل دیگر» requirement) */
export async function moveBackupOut(name: string, destDir: string): Promise<{ ok: boolean; error?: string }> {
  if (!/^medpad-backup-[0-9-]+(-\d{3})?(-partial)?\.(zip|enc)$/.test(name)) {
    return { ok: false, error: 'نام فایل نامعتبر است' }
  }
  if (!path.isAbsolute(destDir) || destDir.includes('..')) {
    return { ok: false, error: 'مسیر مقصد باید مطلق و معتبر باشد' }
  }
  const fs = await import('fs')
  try {
    fs.mkdirSync(destDir, { recursive: true })
    const dir = await backupDir()
    fs.copyFileSync(path.join(dir, name), path.join(destDir, name))
    return { ok: true }
  } catch {
    return { ok: false, error: 'انتقال ناموفق بود' }
  }
}

// ── the daily auto-backup schedule (§2.8) ────────────────────────────────────

export async function scheduleState() {
  const hour = parseInt(await getConfig('backup.autoHour', '3'), 10)
  const retention = parseInt(await getConfig('backup.retention', '14'), 10)
  return {
    enabled: (await getConfig('backup.autoEnabled', '')) === '1',
    // hour 0 (midnight) is a VALID setting — do not || it away
    hour: Number.isFinite(hour) ? hour : 3,
    retention: Number.isFinite(retention) && retention >= 1 ? retention : 14,
    lastAutoAt: await getConfig('backup.lastAutoAt', ''),
  }
}

export async function setSchedule(cfg: { enabled?: boolean; hour?: number; retention?: number }) {
  if (cfg.enabled !== undefined) await setConfig('backup.autoEnabled', cfg.enabled ? '1' : '0')
  if (cfg.hour !== undefined) {
    const h = Math.max(0, Math.min(23, Math.floor(cfg.hour)))
    await setConfig('backup.autoHour', String(h))
  }
  if (cfg.retention !== undefined) {
    const r = Math.max(1, Math.min(365, Math.floor(cfg.retention)))
    await setConfig('backup.retention', String(r))
  }
  return scheduleState()
}

/**
 * The schedule tick — called at boot and every 6 hours. Runs a FULL
 * backup when: enabled AND (no backup from today exists) AND the current
 * local time is PAST the configured hour. Then prunes by retention.
 * Every outcome is recorded (audit + console); failures never throw.
 */
export async function scheduleTick(reason: string): Promise<{ ran: boolean; name?: string; note: string }> {
  const cfg = await scheduleState()
  if (!cfg.enabled) return { ran: false, note: 'خاموش' }
  const now = new Date()
  const dir = await backupDir()
  const today = now.toISOString().slice(0, 10)
  // a backup from today already exists?
  const fs = await import('fs')
  try {
    const names = fs.readdirSync(dir).filter((f) => /^medpad-backup-[0-9]/.test(f))
    const haveToday = names.some((n) => n.includes(today.replace(/-/g, '')) || (cfg.lastAutoAt || '').startsWith(today))
    if (haveToday) return { ran: false, note: 'امروز بکاپ گرفته شده است' }
  } catch { /* dir missing → the create makes it */ }
  if (now.getHours() < cfg.hour) {
    return { ran: false, note: `ساعت زمان‌بندی‌شده ${cfg.hour} هنوز نرسیده است` }
  }
  const res = await createBackup({ outDir: dir })
  if (res.ok) {
    await setConfig('backup.lastAutoAt', new Date().toISOString())
    const pruned = await pruneByRetention(cfg.retention)
    console.log(`[medpad] auto-backup (${reason}): ${res.name} (${Math.round(res.size / 1e6)}MB)${pruned ? ` · pruned ${pruned}` : ''}`)
    return { ran: true, name: res.name, note: `گرفته شد${pruned ? ` · ${pruned} نسخهٔ قدیمی حذف شد` : ''}` }
  }
  console.error(`[medpad] auto-backup FAILED (${reason}): ${res.error}`)
  return { ran: false, note: `خطا: ${res.error}` }
}

/** import an EXTERNAL backup file into the store («بازیابی از بکاپ خارجی»). */
export async function importExternal(
  srcPath: string,
  password = '',
): Promise<{ ok: boolean; name?: string; error?: string }> {
  if (!path.isAbsolute(srcPath) || srcPath.includes('..')) {
    return { ok: false, error: 'مسیر فایل باید مطلق و معتبر باشد' }
  }
  const fs = await import('fs')
  try {
    const bytes = fs.readFileSync(srcPath)
    const insp = inspectBackupSync(bytes, password || undefined)
    if (!insp.ok) return { ok: false, error: insp.error ?? 'فایل بکاپ معتبر نیست' }
    const name = path.basename(srcPath)
    if (!/^medpad-backup-[0-9]/.test(name)) return { ok: false, error: 'نام فایل باید با medpad-backup- شروع شود' }
    const dir = await backupDir()
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, name), bytes)
    return { ok: true, name }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'درج ناموفق بود' }
  }
}

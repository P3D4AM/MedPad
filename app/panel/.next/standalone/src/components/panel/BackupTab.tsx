'use client'

/**
 * BackupTab (mission part 2, dev.11) — the admin's backup & restore
 * console. Three panes:
 *   1. ایجاد بکاپ — full/selective with per-dataset checkboxes (+ deps
 *      marked), optional password encryption, the live row counts.
 *   2. فهرست بکاپ‌ها — the store: health, size, kind, download/delete,
 *      the auto-backup schedule + retention + storage dir.
 *   3. بازیابی — upload/inspect (validation + manifest info shown) →
 *      dataset checkboxes + dependency info + conflict policy → the
 *      loud warning → restore → the per-dataset report (inserted/
 *      replaced/skipped + files copied).
 * ADMIN ONLY by the route layer (this tab sits behind the admin session
 * like every other admin surface).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import {
  AlertTriangle, CheckCircle2, DatabaseBackup, Download, HardDriveDownload, HardDriveUpload, RefreshCw, Trash2,
} from 'lucide-react'

interface DatasetInfo {
  key: string
  label: string
  desc: string
  depends: string[]
  rows: number
  hasFiles: boolean
}
interface CatalogResp {
  ok: boolean
  datasets: DatasetInfo[]
  schedule: { enabled: boolean; hour: number; retention: number; lastAutoAt: string }
  dir: string
  freeBytes: number
  excludedByDesign: string[]
}
interface BackupFile {
  name: string
  size: number
  createdAt: string
  encrypted: boolean
  kind: 'full' | 'partial' | 'unknown'
  healthy: boolean
  healthError?: string
}
interface InspectResp {
  ok: boolean
  encrypted: boolean
  manifest: { appVersion: string; createdAt: string; kind: string; datasets: Record<string, number> }
  datasets: { key: string; label: string; rows: number; depends: string[]; hasFiles: boolean }[]
  warnings: string[]
  error?: string
}
interface RestoreResp {
  ok: boolean
  datasets: Record<string, { inserted: number; skipped: number; replaced: number; error?: string }>
  files: { copied: number; skipped: number }
  safetyBackup?: { name: string; ok: boolean; error?: string }
  warnings: string[]
  error?: string
}

const fa = (n: number | null | undefined) => (n ?? 0).toLocaleString('fa-IR')
const faBytes = (b: number) => b >= 1e9 ? `${(b / 1e9).toLocaleString('fa-IR', { maximumFractionDigits: 1 })} گیگابایت` : `${Math.max(1, Math.round(b / 1e6)).toLocaleString('fa-IR')} مگابایت`
const faDate = (iso: string) => {
  try { return new Date(iso).toLocaleString('fa-IR') } catch { return iso }
}

export default function BackupTab() {
  const [catalog, setCatalog] = useState<CatalogResp | null>(null)
  const [backups, setBackups] = useState<BackupFile[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [encPwd, setEncPwd] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null)
  const [lastResult, setLastResult] = useState<Record<string, number> | null>(null)

  // restore pane state
  const [rFile, setRFile] = useState<File | null>(null)
  const [rPwd, setRPwd] = useState('')
  const [inspected, setInspected] = useState<InspectResp | null>(null)
  const [rDatasets, setRDatasets] = useState<string[]>([])
  const [conflict, setConflict] = useState<'skip' | 'overwrite'>('skip')
  const [restoreResult, setRestoreResult] = useState<RestoreResp | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null)

  const loadAll = useCallback(async () => {
    try {
      const [c, l] = await Promise.all([
        fetch('/api/admin/backup/catalog', { cache: 'no-store' }).then((r) => r.json()),
        fetch('/api/admin/backup/list', { cache: 'no-store' }).then((r) => r.json()),
      ])
      if (c.ok) setCatalog(c)
      if (l.ok) setBackups(l.backups ?? [])
    } catch { /* shown by the empty state */ }
  }, [])

  useEffect(() => { loadAll() }, [loadAll])

  const toggleDs = (key: string) => {
    setSelected((cur) => (cur.includes(key) ? cur.filter((k) => k !== key) : [...cur, key]))
  }

  async function createBackup() {
    setBusy('create')
    setMsg(null)
    setLastResult(null)
    try {
      const res = await fetch('/api/admin/backup/create', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          datasets: selected.length && selected.length !== catalog?.datasets.length ? selected : undefined,
          password: encPwd || undefined,
        }),
      })
      const d = await res.json().catch(() => null)
      if (res.ok && d?.ok) {
        setMsg({ kind: 'ok', text: `بکاپ ${d.kind === 'full' ? 'کامل' : 'انتخابی'} ساخته شد: ${d.name} · ${faBytes(d.size)} · ${d.tookMs}ms` })
        setLastResult(d.datasets)
        setEncPwd('')
        await loadAll()
      } else {
        setMsg({ kind: 'err', text: d?.error ?? 'خطا در ساخت بکاپ' })
      }
    } catch { setMsg({ kind: 'err', text: 'خطا در ارتباط' }) } finally { setBusy(null) }
  }

  async function inspectCurrent() {
    if (!rFile) return
    setBusy('inspect')
    setInspected(null)
    setRestoreResult(null)
    try {
      const fd = new FormData()
      fd.append('file', rFile)
      if (rPwd) fd.append('password', rPwd)
      const res = await fetch('/api/admin/backup/inspect', { method: 'POST', body: fd })
      const d = await res.json().catch(() => null)
      if (res.ok && d?.ok) {
        setInspected(d)
        setRDatasets(d.datasets.map((x: { key: string }) => x.key))
      } else {
        setInspected({ ok: false, encrypted: false, manifest: { appVersion: '', createdAt: '', kind: '', datasets: {} }, datasets: [], warnings: [], error: d?.error ?? 'فایل بکاپ معتبر نیست' })
      }
    } catch { setMsg({ kind: 'err', text: 'خطا در ارتباط' }) } finally { setBusy(null) }
  }

  async function runRestore() {
    if (!rFile || !inspected?.ok) return
    if (!confirm('بازگردانی روی داده‌های فعلی انجام می‌شود.\nقبل از آن یک بکاپ اضطراری خودکار از وضعیت فعلی گرفته می‌شود.\nادامه می‌دهید؟')) return
    setBusy('restore')
    setRestoreResult(null)
    try {
      const fd = new FormData()
      fd.append('file', rFile)
      if (rPwd) fd.append('password', rPwd)
      fd.append('datasets', rDatasets.join(','))
      fd.append('conflict', conflict)
      const res = await fetch('/api/admin/backup/restore', { method: 'POST', body: fd })
      const d = await res.json().catch(() => null)
      setRestoreResult(d)
      await loadAll()
    } catch { setMsg({ kind: 'err', text: 'خطا در ارتباط' }) } finally { setBusy(null) }
  }

  async function delBackup(name: string) {
    if (!confirm(`فایل بکاپ ${name} برای همیشه حذف شود؟`)) return
    setBusy(`del:${name}`)
    try {
      const res = await fetch(`/api/admin/backup/file/${encodeURIComponent(name)}`, { method: 'DELETE' })
      if (res.ok) await loadAll()
    } finally { setBusy(null) }
  }

  async function saveSchedule(enabled: boolean, hour: number, retention: number) {
    setBusy('schedule')
    try {
      await fetch('/api/admin/backup/ops', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'schedule', enabled, hour, retention }),
      })
      await loadAll()
    } finally { setBusy(null) }
  }

  const allSelected = catalog ? selected.length === catalog.datasets.length : false

  return (
    <div className="space-y-4" dir="rtl">
      <div className="flex items-center justify-between">
        <h2 className="flex items-center gap-2 text-lg font-bold">
          <DatabaseBackup className="h-5 w-5 text-primary" /> پشتیبان‌گیری و بازگردانی
        </h2>
        <Button variant="outline" size="sm" onClick={loadAll}><RefreshCw className="h-4 w-4" /> بازآوری</Button>
      </div>
      {msg && (
        <p className={`rounded-md border p-2 text-sm ${msg.kind === 'ok' ? 'border-green-200 bg-green-50 text-green-800 dark:border-green-900 dark:bg-green-950/40 dark:text-green-300' : 'border-red-200 bg-red-50 text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300'}`}>
          {msg.text}
        </p>
      )}

      {/* ── pane 1: create ── */}
      <Card className="border/60">
        <CardContent className="p-4">
          <p className="mb-2 text-sm font-semibold">۱. تهیهٔ بکاپ</p>
          <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
            <button className="underline" onClick={() => setSelected(catalog?.datasets.map((d) => d.key) ?? [])}>انتخاب همه</button>
            <button className="underline" onClick={() => setSelected([])}>لغو انتخاب همه</button>
            {selected.length > 0 && selected.length < (catalog?.datasets.length ?? 0) && (
              <Badge variant="secondary">بکاپ انتخابی ({fa(selected.length)} دسته)</Badge>
            )}
            {allSelected && <Badge variant="secondary">بکاپ کامل</Badge>}
          </div>
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
            {catalog?.datasets.map((d) => (
              <label key={d.key} className="flex cursor-pointer items-start gap-2 rounded-md border p-2 hover:bg-muted/40">
                <Checkbox checked={selected.includes(d.key)} onCheckedChange={() => toggleDs(d.key)} className="mt-0.5" />
                <span className="min-w-0">
                  <span className="block text-sm font-medium">
                    {d.label}
                    <span className="mr-1 text-[10px] text-muted-foreground">({fa(d.rows)} ردیف)</span>
                  </span>
                  <span className="block text-[11px] leading-4 text-muted-foreground">{d.desc}</span>
                  {d.depends.length > 0 && (
                    <span className="block text-[10px] text-amber-700 dark:text-amber-400">
                      وابسته به: {d.depends.join('، ')}
                    </span>
                  )}
                </span>
              </label>
            ))}
          </div>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <div className="min-w-52">
              <Label className="text-xs">رمز بکاپ (اختیاری — AES-256 رمزنگاری می‌کند)</Label>
              <Input type="password" value={encPwd} onChange={(e) => setEncPwd(e.target.value)} placeholder="خالی = بدون رمز" className="h-8" />
            </div>
            <Button className="bg-primary hover:bg-primary/90" disabled={busy === 'create'} onClick={createBackup}>
              {busy === 'create' ? 'در حال تهیه…' : 'تهیهٔ بکاپ'}
            </Button>
          </div>
          {lastResult && (
            <div className="mt-2 rounded-md border bg-muted/30 p-2 text-xs">
              {Object.entries(lastResult).map(([k, v]) => (
                <span key={k} className="ml-3">{catalog?.datasets.find((d) => d.key === k)?.label ?? k}: {fa(v)}</span>
              ))}
            </div>
          )}
          {catalog && (
            <p className="mt-2 text-[11px] leading-4 text-muted-foreground">
              محل ذخیره: <code>{catalog.dir}</code>
              {catalog.freeBytes >= 0 ? ` · فضای آزاد: ${faBytes(catalog.freeBytes)}` : ''}
              <br />
              خارج از بکاپ (عمدی): {catalog.excludedByDesign.join(' · ')}
            </p>
          )}
        </CardContent>
      </Card>

      {/* ── pane 2: the store + schedule ── */}
      <Card className="border/60">
        <CardContent className="p-4">
          <p className="mb-2 text-sm font-semibold">۲. بکاپ‌های موجود</p>
          {backups.length === 0 ? (
            <p className="py-3 text-center text-sm text-muted-foreground">هنوز بکاپی موجود نیست</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-right text-sm">
                <thead>
                  <tr className="border-b text-[11px] text-muted-foreground">
                    <th className="p-1.5">فایل</th><th className="p-1.5">نوع</th><th className="p-1.5">حجم</th>
                    <th className="p-1.5">تاریخ</th><th className="p-1.5">سلامت</th><th className="p-1.5">عملیات</th>
                  </tr>
                </thead>
                <tbody>
                  {backups.map((b) => (
                    <tr key={b.name} className="border-b/60">
                      <td className="p-1.5 font-mono text-[11px]">{b.name}</td>
                      <td className="p-1.5 text-xs">{b.kind === 'full' ? 'کامل' : b.kind === 'partial' ? 'انتخابی' : '—'}{b.encrypted ? ' 🔒' : ''}</td>
                      <td className="p-1.5 text-xs">{faBytes(b.size)}</td>
                      <td className="p-1.5 text-xs">{faDate(b.createdAt)}</td>
                      <td className="p-1.5">
                        {b.healthy ? (
                          <span className="flex items-center gap-1 text-xs text-green-700 dark:text-green-400"><CheckCircle2 className="h-3.5 w-3.5" /> سالم</span>
                        ) : (
                          <span className="flex items-center gap-1 text-xs text-red-700 dark:text-red-400" title={b.healthError}><AlertTriangle className="h-3.5 w-3.5" /> خراب</span>
                        )}
                      </td>
                      <td className="p-1.5">
                        <span className="flex items-center gap-1">
                          <a href={`/api/admin/backup/download/${encodeURIComponent(b.name)}`} className="rounded p-1 hover:bg-muted" title="دانلود"><Download className="h-3.5 w-3.5" /></a>
                          <button onClick={() => delBackup(b.name)} disabled={busy === `del:${b.name}`} className="rounded p-1 text-muted-foreground hover:text-destructive" title="حذف"><Trash2 className="h-3.5 w-3.5" /></button>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {catalog && (
            <div className="mt-3 flex flex-wrap items-end gap-3 rounded-md border bg-muted/30 p-2">
              <label className="flex items-center gap-2 text-xs">
                <Checkbox
                  checked={catalog.schedule.enabled}
                  onCheckedChange={(v) => saveSchedule(!!v, catalog.schedule.hour, catalog.schedule.retention)}
                />
                بکاپ خودکار روزانه ساعت
                <Input
                  type="number" min={0} max={23} value={catalog.schedule.hour}
                  onChange={() => { /* number input blurs — commit on save below */ }}
                  onBlur={(e) => saveSchedule(catalog.schedule.enabled, parseInt(e.target.value) || 3, catalog.schedule.retention)}
                  className="h-7 w-14"
                />
                · نگهداری
                <Input
                  type="number" min={1} max={365} defaultValue={catalog.schedule.retention}
                  onBlur={(e) => saveSchedule(catalog.schedule.enabled, catalog.schedule.hour, parseInt(e.target.value) || 14)}
                  className="h-7 w-16"
                />
                نسخه
              </label>
              {catalog.schedule.lastAutoAt && (
                <span className="text-[10px] text-muted-foreground">آخرین بکاپ خودکار: {faDate(catalog.schedule.lastAutoAt)}</span>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── pane 3: restore ── */}
      <Card className="border/60">
        <CardContent className="p-4">
          <p className="mb-2 flex items-center gap-2 text-sm font-semibold">
            <HardDriveUpload className="h-4 w-4 text-primary" /> ۳. بازیابی از فایل بکاپ
          </p>
          <div className="flex flex-wrap items-end gap-3">
            <input
              ref={fileRef}
              type="file"
              accept=".zip,.enc,application/zip"
              className="hidden"
              onChange={(e) => { setRFile(e.target.files?.[0] ?? null); setInspected(null); setRestoreResult(null) }}
            />
            <Button variant="outline" onClick={() => fileRef.current?.click()}>
              <HardDriveDownload className="h-4 w-4" /> {rFile ? 'تغییر فایل' : 'انتخاب فایل بکاپ'}
            </Button>
            {rFile && <span className="max-w-72 truncate text-xs text-muted-foreground">{rFile.name} ({faBytes(rFile.size)})</span>}
            {rFile && (
              <div className="min-w-44">
                <Label className="text-xs">رمز (اگر بکاپ رمز دارد)</Label>
                <Input type="password" value={rPwd} onChange={(e) => setRPwd(e.target.value)} className="h-8" />
              </div>
            )}
            {rFile && (
              <Button variant="secondary" disabled={busy === 'inspect'} onClick={inspectCurrent}>
                {busy === 'inspect' ? 'در حال بررسی…' : 'اعتبارسنجی و نمایش'}
              </Button>
            )}
          </div>

          {inspected && !inspected.ok && (
            <p className="mt-3 rounded-md border border-red-200 bg-red-50 p-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
              {inspected.error}
            </p>
          )}

          {inspected?.ok && (
            <div className="mt-3 space-y-2">
              <div className="rounded-md border bg-muted/30 p-2 text-xs">
                <p>نسخهٔ سازندهٔ بکاپ: {inspected.manifest.appVersion || '—'} · تاریخ تهیه: {faDate(inspected.manifest.createdAt)} · نوع: {inspected.manifest.kind === 'full' ? 'کامل' : 'انتخابی'}</p>
                {inspected.warnings.map((w, i) => (
                  <p key={i} className="mt-1 flex items-start gap-1 text-amber-700 dark:text-amber-400">
                    <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {w}
                  </p>
                ))}
              </div>
              <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
                <button className="underline" onClick={() => setRDatasets(inspected.datasets.map((d) => d.key))}>انتخاب همه</button>
                <button className="underline" onClick={() => setRDatasets([])}>لغو انتخاب همه</button>
              </div>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                {inspected.datasets.map((d) => (
                  <label key={d.key} className="flex cursor-pointer items-start gap-2 rounded-md border p-2 hover:bg-muted/40">
                    <Checkbox checked={rDatasets.includes(d.key)} onCheckedChange={() => setRDatasets((cur) => (cur.includes(d.key) ? cur.filter((k) => k !== d.key) : [...cur, d.key]))} className="mt-0.5" />
                    <span className="min-w-0">
                      <span className="block text-sm font-medium">{d.label} <span className="text-[10px] text-muted-foreground">({fa(d.rows)} ردیف)</span></span>
                      {d.depends.length > 0 && <span className="block text-[10px] text-amber-700 dark:text-amber-400">وابسته به: {d.depends.join('، ')}</span>}
                      {d.hasFiles && <span className="block text-[10px] text-muted-foreground">شامل فایل‌ها (صوت/تصویر)</span>}
                    </span>
                  </label>
                ))}
              </div>
              <div className="flex flex-wrap items-end gap-3">
                <div className="min-w-52">
                  <Label className="text-xs">سیاست تعارض شناسه‌ها</Label>
                  <Select value={conflict} onValueChange={(v: string) => setConflict(v as 'skip' | 'overwrite')}>
                    <SelectTrigger className="h-8"><SelectValue /></SelectTrigger>
                    <SelectContent dir="rtl">
                      <SelectItem value="skip">ادغام ایمن — رکورد موجود دست‌نخورده می‌ماند</SelectItem>
                      <SelectItem value="overwrite">بازنویسی — رکورد هم‌شناسه با نسخهٔ بکاپ جایگزین می‌شود</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <Button className="bg-primary hover:bg-primary/90" disabled={busy === 'restore' || rDatasets.length === 0} onClick={runRestore}>
                  {busy === 'restore' ? 'در حال بازگردانی…' : 'شروع بازگردانی'}
                </Button>
              </div>
              <p className="text-[11px] text-muted-foreground">
                پیش از بازگردانی، یک بکاپ اضطراری کامل از وضعیت فعلی گرفته می‌شود؛ دسته‌های انتخاب‌نشده بدون تغییر می‌مانند.
              </p>
            </div>
          )}

          {restoreResult && (
            <div className={`mt-3 rounded-md border p-3 text-sm ${restoreResult.ok ? 'border-green-200 bg-green-50 dark:border-green-900 dark:bg-green-950/40' : 'border-red-200 bg-red-50 dark:border-red-900 dark:bg-red-950/40'}`}>
              {restoreResult.ok ? (
                <>
                  <p className="mb-1 font-medium">بازگردانی انجام شد (بکاپ اضطراری: {restoreResult.safetyBackup?.name})</p>
                  <div className="text-xs leading-5">
                    {Object.entries(restoreResult.datasets).map(([k, v]) => (
                      <p key={k}>
                        {catalog?.datasets.find((d) => d.key === k)?.label ?? k}: {fa(v.inserted)} درج
                        {v.replaced ? ` · ${fa(v.replaced)} بازنویسی` : ''} · {fa(v.skipped)} رد/موجود
                        {v.error ? ` · خطا: ${v.error}` : ''}
                      </p>
                    ))}
                    <p>فایل‌ها: {fa(restoreResult.files.copied)} کپی{restoreResult.files.skipped ? ` · ${fa(restoreResult.files.skipped)} رد` : ''}</p>
                  </div>
                </>
              ) : (
                <p>{restoreResult.error}</p>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

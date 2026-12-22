'use client'

import { useCallback, useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Mic, Trash2, MapPin, LogIn, LogOut, RefreshCw, History, PencilLine } from 'lucide-react'
import AudioPlayer from '@/components/panel/AudioPlayer'
import type { Checkin, CheckinNoteVersion } from '@/lib/types'
import NoteDiff from './NoteDiff'
import { faDateTime } from '@/lib/realtime'

export default function CheckinsTab({ refreshKey }: { refreshKey: number }) {
  const [rows, setRows] = useState<Checkin[]>([])
  const [loading, setLoading] = useState(true)
  const [q, setQ] = useState('')
  const [kind, setKind] = useState<'all' | 'checkin' | 'checkout'>('all')
  // phase 2 / §2 — version-history dialog state
  const [histFor, setHistFor] = useState<Checkin | null>(null)
  const [histRows, setHistRows] = useState<CheckinNoteVersion[]>([])
  const [histLoading, setHistLoading] = useState(false)
  const [histError, setHistError] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch('/api/checkins?limit=300', { cache: 'no-store' })
      const data = await res.json()
      if (data.ok) setRows(data.checkins)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    load()
  }, [load, refreshKey])

  const filtered = rows.filter((r) => {
    if (kind !== 'all' && r.kind !== kind) return false
    if (!q) return true
    const hay = `${r.employee?.name} ${r.customer?.name || ''} ${r.note || ''}`
    return hay.includes(q)
  })

  async function remove(id: string) {
    if (!confirm('این چک‌این حذف شود؟ (برای پاک‌کردن رکوردهای تکراری)')) return
    const res = await fetch(`/api/checkins/${id}`, { method: 'DELETE' })
    if (res.ok) setRows((rs) => rs.filter((r) => r.id !== id))
  }

  // phase 2 / §2 — open the append-only edit history of one report
  async function openHistory(r: Checkin) {
    setHistFor(r)
    setHistRows([])
    setHistError('')
    setHistLoading(true)
    try {
      const res = await fetch(`/api/checkins/versions?id=${encodeURIComponent(r.id)}`, {
        cache: 'no-store',
      })
      const data = await res.json()
      if (data.ok) setHistRows(data.versions)
      else setHistError(data.error || 'خطا در دریافت تاریخچه')
    } catch {
      setHistError('خطا در دریافت تاریخچه')
    } finally {
      setHistLoading(false)
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          placeholder="جست‌وجو (نام کارمند/مشتری/متن)…"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          className="max-w-xs"
        />
        <div className="flex rounded-lg border overflow-hidden">
          {(
            [
              ['all', 'همه'],
              ['checkin', 'چک‌این'],
              ['checkout', 'چک‌اوت'],
            ] as const
          ).map(([k, label]) => (
            <button
              key={k}
              onClick={() => setKind(k)}
              className={`px-3 py-1.5 text-sm transition-colors ${
                kind === k ? 'bg-primary text-white' : 'bg-background hover:bg-muted'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <Button variant="outline" size="sm" onClick={load} disabled={loading}>
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          به‌روزرسانی
        </Button>
        <span className="text-sm text-muted-foreground mr-auto">
          {filtered.length.toLocaleString('fa-IR')} رکورد
        </span>
      </div>

      <ScrollArea className="h-[62vh] rounded-xl border">
        <div className="divide-y mp-scroll">
          {filtered.length === 0 && !loading && (
            <p className="p-8 text-center text-muted-foreground">رکوردی یافت نشد</p>
          )}
          {filtered.map((r) => (
            <div key={r.id} className="flex flex-col gap-2 p-4 sm:flex-row sm:items-center">
              <div className="flex items-center gap-2 min-w-[150px]">
                {r.kind === 'checkin' ? (
                  <Badge className="bg-primary hover:bg-primary/90 gap-1">
                    <LogIn className="h-3 w-3" /> چک‌این
                  </Badge>
                ) : (
                  <Badge className="bg-warning hover:bg-warning/90 gap-1">
                    <LogOut className="h-3 w-3" /> چک‌اوت
                  </Badge>
                )}
                <span className="font-medium">{r.employee?.name}</span>
              </div>
              <div className="flex items-center gap-1 text-sm text-muted-foreground min-w-[170px]">
                <MapPin className="h-3.5 w-3.5" />
                {r.customer?.name || '—'}
              </div>
              {/* G-6 (phase 1 / task 2): explicit location status */}
              {r.kind === 'checkin' && r.locationMissing && (
                <Badge variant="outline" className="bg-gray-100 text-gray-600 shrink-0">
                  بدون موقعیت GPS
                </Badge>
              )}
              {r.kind === 'checkin' && !r.locationMissing && r.distanceM != null && (
                <Badge
                  variant="outline"
                  className={`shrink-0 ${
                    r.outOfRadius
                      ? 'bg-warning/15 text-warning'
                      : 'bg-emerald-50 text-emerald-700'
                  }`}
                  title={r.outOfRadius ? 'فاصله بیشتر از شعاع مجاز مشتری' : 'فاصله از مشتری'}
                >
                  {r.outOfRadius ? 'خارج از شعاع · ' : ''}
                  {Math.round(r.distanceM).toLocaleString('fa-IR')} متر
                </Badge>
              )}
              <div className="flex-1 text-sm">
                <div className="flex items-center gap-1.5">
                  {/* phase 2 / §2 — edited badge: versionCount >= 1 */}
                  {(r.noteVersionCount ?? 0) > 0 && (
                    <Badge
                      variant="outline"
                      className="bg-sky-50 text-sky-700 gap-1 shrink-0"
                      title="متن این گزارش ویرایش شده است"
                      data-testid={`note-edited-badge-${r.id}`}
                    >
                      <PencilLine className="h-3 w-3" /> ویرایش‌شده
                    </Badge>
                  )}
                  {r.note ? (
                    <p className="line-clamp-2">{r.note}</p>
                  ) : (
                    <p className="text-muted-foreground">بدون متن</p>
                  )}
                </div>
                <span className="text-xs text-muted-foreground">{faDateTime(r.createdAt)}</span>
              </div>
              <div className="flex items-center gap-2">
                {/* phase 2 / §3 — dedicated player (no simultaneous playback,
                    speed, resume, error states).
                    mission 12 / item 9 — one player PER RECORDING (ordered);
                    the single-flight registry keeps exactly one of them
                    audible. Legacy rows without voiceFiles rows fall back
                    to the old single voicePath player. */}
                {(r.voiceFiles?.length ?? 0) > 0 ? (
                  <div className="flex flex-col items-end gap-1" dir="rtl">
                    {(r.voiceFiles ?? []).map((f: { id: string; path: string }, i: number) => {
                      // single-file events keep the LEGACY testid (the
                      // checkin id) so every existing consumer/script finds
                      // the player exactly as before; multi-file rows use
                      // the per-file id — unique per player row.
                      const tid = (r.voiceFiles?.length ?? 0) === 1 ? r.id : f.id
                      return (
                        <div key={f.id} className="flex items-center gap-1">
                          <span className="text-[11px] text-muted-foreground">صوت {(i + 1).toLocaleString('fa-IR')}</span>
                          <AudioPlayer src={`/api/media/${f.path}`} tid={tid} />
                        </div>
                      )
                    })}
                  </div>
                ) : (
                  r.voicePath && <AudioPlayer src={`/api/media/${r.voicePath}`} tid={r.id} />
                )}
                {(r.voiceFiles?.length ?? 0) > 0 || r.voicePath ? (
                  <Mic className="h-4 w-4 text-primary shrink-0" />
                ) : null}
                {/* phase 2 / §2 — version history */}
                {(r.noteVersionCount ?? 0) > 0 && (
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={() => openHistory(r)}
                    title="تاریخچه ویرایش گزارش"
                    data-testid={`note-history-${r.id}`}
                  >
                    <History className="h-4 w-4 text-sky-600" />
                  </Button>
                )}
                <Button variant="ghost" size="icon" onClick={() => remove(r.id)} title="حذف رکورد">
                  <Trash2 className="h-4 w-4 text-destructive" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      </ScrollArea>

      {/* phase 2 / §2 — version-history dialog */}
      <Dialog open={!!histFor} onOpenChange={(o) => !o && setHistFor(null)}>
        <DialogContent className="max-w-lg" data-testid="note-history-dialog">
          <DialogHeader>
            <DialogTitle>تاریخچه ویرایش گزارش</DialogTitle>
            <DialogDescription>
              {histFor?.employee?.name} · {histFor?.customer?.name || '—'} ·{' '}
              {histFor ? faDateTime(histFor.createdAt) : ''}
            </DialogDescription>
          </DialogHeader>
          {histLoading && (
            <p className="text-sm text-muted-foreground" data-testid="note-history-loading">
              در حال بارگذاری…
            </p>
          )}
          {histError && (
            <p className="text-sm text-destructive" data-testid="note-history-error">
              {histError}
            </p>
          )}
          {!histLoading && !histError && histRows.length === 0 && (
            <p className="text-sm text-muted-foreground" data-testid="note-history-empty">
              هیچ ویرایشی ثبت نشده است
            </p>
          )}
          {/* mission item 5 — GitHub-like story view: the ORIGINAL text, then
              every edit as a version with a visible word-diff (removed =
              struck-through red, added = highlighted green), oldest first,
              ending at the current text. All versions remain listed — none
              is ever rewritten or hidden. */}
          <div className="max-h-[50vh] space-y-3 overflow-y-auto mp-scroll" data-testid="note-history-story">
            {histRows.length > 0 && (
              <div className="rounded-lg border p-3 space-y-1.5" data-testid="note-history-original">
                <div className="text-xs font-medium text-muted-foreground">متن اولیه (پیش از ویرایش)</div>
                <p dir="rtl" className="whitespace-pre-wrap break-words text-sm leading-7" data-testid="note-history-original-text">
                  {histRows[histRows.length - 1].oldNote || '—'}
                </p>
              </div>
            )}
            {[...histRows]
              .reverse()
              .map((v, i) => (
                <div
                  key={v.id}
                  className="rounded-lg border p-3 space-y-1.5"
                  data-testid={`note-history-row-${i}`}
                >
                  <div className="flex items-center justify-between text-xs text-muted-foreground">
                    <span data-testid={`note-history-editor-${i}`}>
                      ویرایش {i + 1} از {histRows.length} — {v.editor?.name}
                    </span>
                    <span data-testid={`note-history-time-${i}`}>{faDateTime(v.createdAt)}</span>
                  </div>
                  <NoteDiff oldText={v.oldNote} newText={v.newNote} testId={`note-history-diff-${i}`} />
                </div>
              ))}
            {histRows.length > 0 && (
              <div className="rounded-lg border border-dashed p-3 space-y-1.5" data-testid="note-history-current">
                <div className="text-xs font-medium text-muted-foreground">متن فعلی</div>
                <p dir="rtl" className="whitespace-pre-wrap break-words text-sm leading-7" data-testid="note-history-current-text">
                  {histFor?.note || '—'}
                </p>
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}

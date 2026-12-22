'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useToast } from '@/hooks/use-toast'
import {
  Calculator,
  DatabaseBackup,
  ClipboardList,
  CalendarCheck,
  CalendarClock,
  DoorOpen,
  Download,
  LogOut,
  MapPin,
  Navigation,
  RadioTower,
  Settings,
  Users,
} from 'lucide-react'
import OverviewTab from './OverviewTab'
import CheckinsTab from './CheckinsTab'
import CustomersTab from './CustomersTab'
import EmployeesTab from './EmployeesTab'
import PlansTab from './PlansTab'
// phase 3 — live tracking status + policy + route history
import TrackingTab from './TrackingTab'
import EventsTab from './EventsTab'
// phase 4 — the UNIFIED settings section (11 categories)
import SettingsTab from './SettingsTab'
// Holoo integration (phase 1) — the Holoo ERP sync tab
import HolooTab from './HolooTab'
// Phase 5 (geo) — structured geography: Mashhad zones/neighborhoods/streets,
// the «در انتظار تکمیل» worklist and the geographic reports
import GeoTab from './GeoTab'
import BackupTab from './BackupTab'
// package 5 / phase 5-C — the panel's notification center (persisted bell)
import NotificationsBell from './NotificationsBell'
// UI/UX redesign — theme switcher (Light / Dark / System, persisted)
import ThemeToggle from './ThemeToggle'
import type { Checkin, PanelConfigInfo, RealtimeEvent } from '@/lib/types'
import {
  browserNotify,
  faDateTime,
  useRealtimeSocket,
} from '@/lib/realtime'

type TabKey = 'overview' | 'plans' | 'checkins' | 'customers' | 'employees' | 'tracking' | 'events' | 'holoo' | 'geo' | 'backup' | 'settings'

const TABS: { key: TabKey; label: string; short: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { key: 'overview', label: 'نمای کلی', short: 'نمای کلی', icon: RadioTower },
  // phase 2 / task 1 — planned field visits
  { key: 'plans', label: 'برنامهٔ بازدیدها', short: 'برنامه‌ها', icon: CalendarClock },
  { key: 'checkins', label: 'چک‌این‌ها', short: 'چک‌این‌ها', icon: CalendarCheck },
  { key: 'customers', label: 'مدیریت مشتریان', short: 'مشتریان', icon: DoorOpen },
  { key: 'employees', label: 'کارمندان', short: 'کارمندان', icon: Users },
  // phase 3 — background location + live panel status
  { key: 'tracking', label: 'وضعیت زنده', short: 'وضعیت زنده', icon: Navigation },
  { key: 'events', label: 'گزارش رویدادها', short: 'رویدادها', icon: ClipboardList },
  // Holoo integration (phase 1) — ERP accounting sync (admin only)
  { key: 'holoo', label: 'هلو (حسابداری)', short: 'هلو', icon: Calculator },
  { key: 'geo', label: 'جغرافیا و محلات', short: 'جغرافیا', icon: MapPin },
  // mission part 2 (dev.11) — the comprehensive backup & restore console
  { key: 'backup', label: 'پشتیبان‌گیری و بازگردانی', short: 'بکاپ', icon: DatabaseBackup },
  // phase 4 — the UNIFIED settings section (comprehensive phase 4) replaces the
  // old security dialog: every server policy lives in ONE place now
  { key: 'settings', label: 'تنظیمات', short: 'تنظیمات', icon: Settings },
]

export default function Dashboard({ cfg, onLogout }: { cfg: PanelConfigInfo; onLogout: () => void }) {
  const { toast } = useToast()
  const [tab, setTab] = useState<TabKey>('overview')
  const [refreshKey, setRefreshKey] = useState(0)
  const [connected, setConnected] = useState(false)
  const [live, setLive] = useState<Checkin[]>([]) // realtime events stream
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const bumpRefresh = useCallback(() => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current)
    refreshTimer.current = setTimeout(() => setRefreshKey((k) => k + 1), 400)
  }, [])

  useEffect(() => {
    // phase 4 — notification click-through: the service worker opens (or
    // navigates an open window to) /#tab=<key> — the tab the notification
    // is about. Hash-only navigation does NOT reload the document, so the
    // hash is applied on mount AND on every hashchange; unknown values are
    // ignored (the current tab stays).
    const applyHash = () => {
      const m = window.location.hash.match(/^#tab=([a-z-]+)$/)
      if (m && TABS.some((t) => t.key === m[1])) setTab(m[1] as TabKey)
    }
    applyHash()
    window.addEventListener('hashchange', applyHash)
    return () => window.removeEventListener('hashchange', applyHash)
  }, [])

  const onEvent = useCallback(
    (event: string, payload: unknown) => {
      if (event === 'hello') {
        setConnected(true)
        return
      }
      const p = payload as RealtimeEvent
      if (event === 'checkin' || event === 'checkout' || event === 'proximity') {
        const title =
          event === 'checkin'
            ? `چک‌این: ${p.employeeName}`
            : event === 'checkout'
              ? `چک‌اوت: ${p.employeeName}`
              : `حضور در محدوده: ${p.employeeName}`
        const body = `${p.customerName ?? ''}${p.notePreview ? ' — ' + p.notePreview : ''}`.trim()
        toast({ title, description: body || undefined })
        browserNotify(title, body)
        if (event !== 'proximity') bumpRefresh()
      } else if (event === 'notification') {
        toast({ title: String(p.title || 'اعلان جدید'), description: String(p.body || '') })
        browserNotify(String(p.title || 'اعلان'), String(p.body || ''))
        bumpRefresh()
      } else if (event === 'customer-added') {
        toast({ title: `مشتری جدید توسط ${p.by}`, description: String(p.name || '') })
        bumpRefresh()
      }
    },
    [toast, bumpRefresh],
  )

  useRealtimeSocket(cfg, onEvent)

  async function logout() {
    await fetch('/api/logout', { method: 'POST' })
    onLogout()
  }

  // phase 4 — the old «تنظیمات امنیتی» dialog (G-2 + mission item 6 +
  // package 9 defaultCity) moved to the unified SettingsTab: same
  // /api/admin/settings route, same validation, same audit — one place.

  const activeTab = TABS.find((t) => t.key === tab)

  return (
    <div className="flex min-h-screen">
      {/* ── Sidebar (desktop ≥lg) — RTL: pinned RIGHT, matching the
            reference CRM design. Mobile keeps the top pill tabs below. ── */}
      <aside className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col border-l bg-sidebar lg:flex">
        <div className="flex items-center gap-3 px-5 pb-4 pt-6">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-primary to-brand2 text-lg font-black text-white shadow-lg">
            M
          </div>
          <div className="min-w-0">
            <div className="text-base font-extrabold leading-tight">MedPad</div>
            <div className="text-[11px] text-muted-foreground">سیستم مدیریت فروش میدانی</div>
          </div>
        </div>

        <nav className="mp-scroll flex-1 space-y-1 overflow-y-auto px-3">
          {TABS.map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-colors ${
                tab === t.key
                  ? 'bg-primary text-primary-foreground shadow-md'
                  : 'text-muted-foreground hover:bg-sidebar-accent hover:text-foreground'
              }`}
            >
              <t.icon className="h-[18px] w-[18px]" />
              {t.label}
              {tab === t.key && <span className="mr-auto h-1.5 w-1.5 rounded-full bg-primary-foreground/80" />}
            </button>
          ))}
        </nav>

        <div className="space-y-3 border-t px-4 py-4">
          <div className="flex items-center justify-between">
            <span className="text-[11px] text-muted-foreground">نمایش</span>
            <ThemeToggle compact />
          </div>
          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
            <span>نسخهٔ پنل</span>
            <span className="num" dir="ltr">{cfg.panelVersion}</span>
          </div>
          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
            <span>نسخهٔ اپ</span>
            <span className="num" dir="ltr">{cfg.apkVersion}</span>
          </div>
          <Button variant="outline" size="sm" className="w-full justify-start gap-2" onClick={logout}>
            <LogOut className="h-4 w-4" />
            خروج
          </Button>
        </div>
      </aside>

      {/* ── Main column ── */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Topbar — v1.9.13-dev.2 (user report #3) responsive shell kept:
            wrapping flex rows, nothing wider than the viewport on phones. */}
        <header className="sticky top-0 z-40 border-b bg-background/85 backdrop-blur">
          <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2.5 sm:px-4 sm:py-3">
            {/* mobile logo */}
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-primary to-brand2 font-bold text-white lg:hidden">
              M
            </div>
            <div className="min-w-0 flex-1">
              <h1 className="truncate text-base font-bold leading-tight">
                MedPad <span className="text-muted-foreground">— {activeTab?.label}</span>
              </h1>
              <p className="truncate text-xs text-muted-foreground lg:hidden">
                نسخهٔ پنل {cfg.panelVersion} • نسخهٔ اپ {cfg.apkVersion}
              </p>
            </div>
            <Badge
              variant="secondary"
              className={`gap-1 ${connected ? 'bg-success/15 text-success' : 'bg-muted text-muted-foreground'}`}
            >
              <span
                className={`h-2 w-2 rounded-full ${connected ? 'bg-success animate-pulse' : 'bg-muted-foreground/50'}`}
              />
              <span className="hidden sm:inline">{connected ? 'Real-time متصل' : 'در حال اتصال…'}</span>
              <span className="sm:hidden">{connected ? 'متصل' : '…'}</span>
            </Badge>
            <div className="flex shrink-0 items-center gap-0.5 sm:gap-1">
              <Button variant="ghost" size="icon" title="مرکز دانلود" onClick={() => window.open('/downloads.html', '_blank')}>
                <Download className="h-4 w-4" />
              </Button>
              {/* phase 4 — the gear now opens the unified settings TAB (11
                  categories) instead of the old security dialog. */}
              <Button variant="ghost" size="icon" title="تنظیمات" onClick={() => setTab('settings')} data-testid="open-settings-tab">
                <Settings className="h-4 w-4" />
              </Button>
              {/* package 5 / phase 5-C — persisted notification center: list +
                  unread badge + mark one/all; refreshSignal makes realtime
                  events trigger a refetch (H4); expired sessions surface
                  explicitly (H3). */}
              <NotificationsBell refreshSignal={refreshKey} onSessionExpired={logout} />
              {/* phase 4 — the duplicate «اعلان‌های مرورگر» header icon is
                  GONE (comprehensive instruction: «حذف آیکون‌های اعلان
                  تکراری/بدون کارکرد»). Browser-permission control moved to
                  the explicit Push setup box in Settings → اعلان‌ها; the
                  permission is no longer requested on every page load. */}
              {/* theme switcher — hidden on phones (the sidebar has it on
                  desktop; mobile gets it in the tabs row) */}
              <span className="hidden lg:flex">
                <ThemeToggle compact />
              </span>
              <Button variant="ghost" size="sm" className="lg:hidden" onClick={logout}>
                خروج
              </Button>
            </div>
          </div>
          {/* Tabs — horizontal pills on < lg (phones + tablets) */}
          <div className="mx-auto flex max-w-7xl items-center gap-2 overflow-x-auto px-3 pb-2 sm:px-4" style={{ WebkitOverflowScrolling: 'touch' }}>
            <div className="flex flex-1 gap-1.5 overflow-x-auto">
              {TABS.map((t) => (
                <button
                  key={t.key}
                  onClick={() => setTab(t.key)}
                  className={`flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-sm font-medium transition-colors ${
                    tab === t.key
                      ? 'bg-primary text-primary-foreground shadow-sm'
                      : 'bg-card text-muted-foreground hover:bg-muted hover:text-foreground'
                  }`}
                >
                  <t.icon className="h-4 w-4" />
                  {t.short}
                </button>
              ))}
            </div>
            <span className="lg:hidden">
              <ThemeToggle compact />
            </span>
          </div>
        </header>

        {/* Live event ticker */}
        {live.length > 0 && <div className="bg-warning/10 border-b px-4 py-1 text-xs">{faDateTime(live[0].createdAt)}</div>}

        {/* Content */}
        <main className="mx-auto w-full max-w-7xl flex-1 p-3 sm:p-4 lg:p-6">
          <div key={tab} className="mp-rise">
            {tab === 'overview' && <OverviewTab refreshKey={refreshKey} onNavigate={(k) => setTab(k as TabKey)} />}
            {tab === 'plans' && <PlansTab refreshKey={refreshKey} />}
            {tab === 'checkins' && <CheckinsTab refreshKey={refreshKey} />}
            {tab === 'customers' && <CustomersTab refreshKey={refreshKey} />}
            {tab === 'employees' && <EmployeesTab refreshKey={refreshKey} />}
            {tab === 'tracking' && <TrackingTab refreshKey={refreshKey} />}
            {tab === 'events' && <EventsTab refreshKey={refreshKey} />}
            {tab === 'holoo' && <HolooTab />}
            {tab === 'geo' && <GeoTab refreshKey={refreshKey} onNavigate={(k) => setTab(k as TabKey)} />}
            {tab === 'backup' && <BackupTab />}
            {tab === 'settings' && <SettingsTab cfg={cfg} />}
          </div>
        </main>

        <footer className="mt-auto border-t bg-background/60 py-3 text-center text-xs text-muted-foreground">
          MedPad v{cfg.panelVersion} — سیستم کنترل کارمندها با گزارش صوتی و اعلان لحظه‌ای
        </footer>
      </div>

    </div>
  )
}

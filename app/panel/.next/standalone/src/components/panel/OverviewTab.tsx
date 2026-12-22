'use client'

import { useEffect, useState } from 'react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { ScrollArea } from '@/components/ui/scroll-area'
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts'
import {
  Briefcase,
  CalendarCheck,
  CalendarClock,
  DoorOpen,
  MapPin,
  Package,
  Radar,
  TrendingUp,
  UserX,
  Users,
} from 'lucide-react'
import { faDateTime } from '@/lib/realtime'

interface Stats {
  employees: number
  customers: number
  activeCustomers?: number
  unassignedCustomers?: number
  openVisits: number
  todayCheckins: number
  todayVisits?: number
  weekCheckins: number
  checkinTrend?: { day: string; count: number }[]
  purchaseTotal?: number
  purchaseCount?: number
  recentVisits?: { id: string; startAt: string; endAt: string | null; open: boolean; employeeName: string; customerName: string; customerType: string }[]
  overduePlans?: { id: string; scheduledAt: string; employeeName: string; customerName: string }[]
}

interface Notif {
  id: string
  title: string
  body: string
  kind: string
  createdAt: string
  employee?: { name: string }
}

const fmt = (n: number | undefined) => (n === undefined ? '…' : n.toLocaleString('fa-IR'))

/** KPI card — the reference design: tinted icon chip, big tabular value,
 *  muted label, click navigates to the related tab. */
function Kpi({
  label, value, icon: Icon, chip, onClick,
}: {
  label: string; value: string; icon: React.ComponentType<{ className?: string }>; chip: string; onClick?: () => void
}) {
  const body = (
    <CardContent className="p-4">
      <div className="flex items-start justify-between gap-2">
        <span className="icon-chip" style={{ ['--chip' as string]: `var(--${chip})` }}>
          <Icon className="h-5 w-5" />
        </span>
      </div>
      <p className="num mt-3 text-2xl font-extrabold leading-none">{value}</p>
      <p className="mt-1.5 text-xs text-muted-foreground">{label}</p>
    </CardContent>
  )
  if (!onClick) return <Card className="border/60">{body}</Card>
  return (
    <Card className="border/60 transition-shadow hover:shadow-md" role="button" tabIndex={0} onClick={onClick} onKeyDown={(e) => e.key === 'Enter' && onClick()}>
      {body}
    </Card>
  )
}

export default function OverviewTab({
  refreshKey,
  onNavigate,
}: {
  refreshKey: number
  onNavigate?: (tab: string) => void
}) {
  const [stats, setStats] = useState<Stats | null>(null)
  const [notifs, setNotifs] = useState<Notif[]>([])

  useEffect(() => {
    fetch('/api/stats', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => d.ok && setStats(d))
      .catch(() => {})
    fetch('/api/notifications', { cache: 'no-store' })
      .then((r) => r.json())
      .then((d) => d.ok && setNotifs(d.notifications))
      .catch(() => {})
  }, [refreshKey])

  const trend = stats?.checkinTrend ?? []
  const chartData = trend.map((t) => ({
    ...t,
    label: new Date(t.day).toLocaleDateString('fa-IR', { month: 'numeric', day: 'numeric' }),
  }))
  const hasPurchases = (stats?.purchaseCount ?? 0) > 0

  return (
    <div className="space-y-4">
      {/* KPI row — every number is a REAL count from /api/stats */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        <Kpi label="مشتریان فعال" value={fmt(stats?.activeCustomers ?? stats?.customers)} icon={Briefcase} chip="primary" onClick={() => onNavigate?.('customers')} />
        <Kpi label="مدرپ‌های فعال" value={fmt(stats?.employees)} icon={Users} chip="brand2" onClick={() => onNavigate?.('employees')} />
        <Kpi label="ویزیت‌های امروز" value={fmt(stats?.todayVisits ?? stats?.todayCheckins)} icon={CalendarCheck} chip="success" onClick={() => onNavigate?.('checkins')} />
        <Kpi label="ویزیت‌های در جریان" value={fmt(stats?.openVisits)} icon={DoorOpen} chip="warning" />
        <Kpi label="در انتظار تخصیص" value={fmt(stats?.unassignedCustomers ?? 0)} icon={UserX} chip="warning" onClick={() => onNavigate?.('customers')} />
        <Kpi
          label={hasPurchases ? 'مجموع خرید (ثبت‌شده)' : 'خریدها (متصل نشده)'}
          value={hasPurchases ? fmt(stats?.purchaseTotal) : '—'}
          icon={Package}
          chip="chart-5"
        />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        {/* Activity chart — REAL check-in counts of the last 14 days */}
        <Card className="border/60 lg:col-span-2">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <TrendingUp className="h-4 w-4 text-primary" />
              روند فعالیت — چک‌این‌های ۱۴ روز اخیر
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="h-56" dir="ltr">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chartData} margin={{ top: 8, right: 8, bottom: 0, left: -18 }}>
                  <defs>
                    <linearGradient id="mpTrend" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--primary)" stopOpacity={0.35} />
                      <stop offset="100%" stopColor="var(--primary)" stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 6" stroke="var(--border)" vertical={false} />
                  <XAxis dataKey="label" tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }} tickLine={false} axisLine={false} />
                  <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: 'var(--muted-foreground)' }} tickLine={false} axisLine={false} />
                  <Tooltip
                    contentStyle={{
                      background: 'var(--popover)', border: '1px solid var(--border)',
                      borderRadius: 12, color: 'var(--foreground)', fontSize: 12, direction: 'rtl',
                    }}
                    formatter={(v) => [`${Number(v).toLocaleString('fa-IR')} چک‌این`, '']}
                  />
                  <Area type="monotone" dataKey="count" stroke="var(--primary)" strokeWidth={2.5} fill="url(#mpTrend)" dot={{ r: 3, fill: 'var(--primary)', strokeWidth: 0 }} activeDot={{ r: 5 }} />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          </CardContent>
        </Card>

        {/* Overdue plans — REAL scheduled-but-past plans */}
        <Card className="border/60">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <CalendarClock className="h-4 w-4 text-warning" />
              برنامه‌های عقب‌افتاده
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <ScrollArea className="h-56 rounded-lg">
              <div className="divide-y mp-scroll">
                {(stats?.overduePlans ?? []).length === 0 && (
                  <p className="p-6 text-center text-sm text-muted-foreground">برنامهٔ عقب‌افتاده‌ای وجود ندارد</p>
                )}
                {(stats?.overduePlans ?? []).map((p) => (
                  <div key={p.id} className="flex items-start gap-2 p-3 text-sm">
                    <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-warning" />
                    <div className="flex-1">
                      <p className="font-medium">{p.customerName}</p>
                      <p className="text-xs text-muted-foreground">{p.employeeName} — {faDateTime(p.scheduledAt)}</p>
                    </div>
                  </div>
                ))}
              </div>
            </ScrollArea>
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        {/* Latest REAL visits */}
        <Card className="border/60">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <DoorOpen className="h-4 w-4 text-primary" />
              آخرین ویزیت‌ها
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <ScrollArea className="h-64 rounded-lg">
              <div className="divide-y mp-scroll">
                {(stats?.recentVisits ?? []).length === 0 && (
                  <p className="p-6 text-center text-sm text-muted-foreground">هنوز ویزیتی ثبت نشده است</p>
                )}
                {(stats?.recentVisits ?? []).map((v) => (
                  <div key={v.id} className="flex items-center gap-3 p-3">
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-bold text-primary">
                      {v.employeeName.slice(0, 2)}
                    </span>
                    <div className="min-w-0 flex-1 text-sm">
                      <p className="truncate font-medium">{v.customerName}</p>
                      <p className="text-xs text-muted-foreground">{v.employeeName} — {faDateTime(v.startAt)}</p>
                    </div>
                    {v.open ? (
                      <Badge className="shrink-0 bg-success/15 text-success">در جریان</Badge>
                    ) : (
                      <Badge variant="secondary" className="shrink-0">پایان‌یافته</Badge>
                    )}
                  </div>
                ))}
              </div>
            </ScrollArea>
          </CardContent>
        </Card>

        {/* App notification feed (existing real feed) */}
        <Card className="border/60">
          <CardHeader className="pb-2">
            <CardTitle className="flex items-center gap-2 text-base">
              <Radar className="h-4 w-4 text-warning" />
              آخرین رویدادهای اپ (نوتیفیکیشن‌ها)
            </CardTitle>
          </CardHeader>
          <CardContent className="p-0">
            <ScrollArea className="h-64 rounded-lg">
              <div className="divide-y mp-scroll">
                {notifs.length === 0 && (
                  <p className="p-6 text-center text-sm text-muted-foreground">
                    هنوز رویدادی ثبت نشده — وقتی مدرپ وارد محدوده مشتری شود یا مشتری به او اختصاص یابد، اینجا نمایش داده می‌شود
                  </p>
                )}
                {notifs.map((n) => (
                  <div key={n.id} className="flex items-start gap-2 p-3">
                    <Badge
                      variant="secondary"
                      className={`shrink-0 ${
                        n.kind === 'proximity' ? 'bg-warning/15 text-warning' : 'bg-primary/10 text-primary'
                      }`}
                    >
                      {n.kind === 'proximity' ? 'حضور' : 'اختصاص'}
                    </Badge>
                    <div className="flex-1 text-sm">
                      <p>
                        {n.employee?.name ? `${n.employee.name}: ` : ''}
                        {n.body}
                      </p>
                      <p className="text-xs text-muted-foreground">{faDateTime(n.createdAt)}</p>
                    </div>
                  </div>
                ))}
              </div>
            </ScrollArea>
          </CardContent>
        </Card>
      </div>

      {/* geo shortcut — the customers map lives one click away */}
      {onNavigate && (
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" onClick={() => onNavigate('customers')}>
            <MapPin className="h-4 w-4 text-primary" />
            نقشه و مدیریت مشتریان
          </Button>
          <Button variant="outline" size="sm" onClick={() => onNavigate('plans')}>
            <CalendarClock className="h-4 w-4 text-primary" />
            برنامه‌های بازدید
          </Button>
          <Button variant="outline" size="sm" onClick={() => onNavigate('tracking')}>
            <Radar className="h-4 w-4 text-primary" />
            وضعیت زندهٔ مدرپ‌ها
          </Button>
        </div>
      )}
    </div>
  )
}

'use client'

import { useEffect, useState } from 'react'
import { Monitor, Moon, Sun } from 'lucide-react'
import { readThemePref, storeThemePref, type ThemePref } from '@/lib/theme'

/**
 * Theme switcher (UI/UX redesign §3.3): Light / Dark / System.
 * The choice persists (localStorage) and 'system' follows the OS live.
 * Rendered as a compact 3-segment control that fits the topbar and the
 * mobile header alike.
 */
export default function ThemeToggle({ compact = false }: { compact?: boolean }) {
  const [pref, setPref] = useState<ThemePref>('system')

  useEffect(() => {
    setPref(readThemePref())
  }, [])

  const choose = (p: ThemePref) => {
    setPref(p)
    storeThemePref(p)
  }

  const seg = (p: ThemePref, Icon: typeof Sun, label: string) => (
    <button
      key={p}
      onClick={() => choose(p)}
      title={label}
      aria-label={label}
      aria-pressed={pref === p}
      className={`flex h-7 items-center justify-center rounded-md transition-colors ${
        compact ? 'w-7' : 'w-8'
      } ${pref === p ? 'bg-primary text-primary-foreground shadow-sm' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`}
    >
      <Icon className="h-3.5 w-3.5" />
    </button>
  )

  return (
    <div
      role="group"
      aria-label="انتخاب تم"
      className="flex items-center gap-0.5 rounded-lg border bg-card p-0.5"
    >
      {seg('light', Sun, 'تم روشن')}
      {seg('dark', Moon, 'تم تیره')}
      {seg('system', Monitor, 'هماهنگ با سیستم')}
    </div>
  )
}

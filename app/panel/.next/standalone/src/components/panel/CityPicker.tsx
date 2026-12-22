'use client'

/**
 * package 8 — searchable Iran city picker (OFFLINE dataset).
 *
 * Combobox over src/lib/iran-cities.ts (451 cities, 31 provinces, bundled
 * into the client chunk — no network roundtrip, works with the panel
 * offline). The (province, city) PAIR is what gets stored — several city
 * names legitimately repeat across provinces (نیر، نور، محمودآباد،
 * حاجی‌آباد، نورآباد), so items are labelled «شهر — استان».
 *
 * Search is Persian-tolerant (ZWNJ / Arabic ي-ك / Persian digits stripped
 * via normalizeFa) — typing «يرا» still finds «یزد».
 */
import { useEffect, useMemo, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command'
import { CheckIcon, ChevronsUpDownIcon, MapPinIcon, XIcon } from 'lucide-react'
import { IRAN_CITIES, normalizeFa } from '@/lib/iran-cities'

export interface CityPickerProps {
  city: string
  province: string
  onChange: (city: string, province: string) => void
  disabled?: boolean
}

export default function CityPicker({ city, province, onChange, disabled }: CityPickerProps) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')

  useEffect(() => {
    if (!open) setQ('')
  }, [open])

  const filtered = useMemo(() => {
    const nq = normalizeFa(q)
    if (!nq) return IRAN_CITIES
    return IRAN_CITIES.filter(
      (c) => normalizeFa(c.city).includes(nq) || normalizeFa(c.province).includes(nq),
    )
  }, [q])

  return (
    <div className="flex items-center gap-1.5">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            role="combobox"
            aria-expanded={open}
            disabled={disabled}
            className="h-8 w-full justify-between font-normal"
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <MapPinIcon className="h-3.5 w-3.5 shrink-0 text-primary" />
              {city ? (
                <span className="truncate">
                  {city}
                  <span className="text-muted-foreground"> — {province}</span>
                </span>
              ) : (
                <span className="text-muted-foreground">انتخاب شهر (استان)…</span>
              )}
            </span>
            <ChevronsUpDownIcon className="h-3.5 w-3.5 shrink-0 opacity-50" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="w-[var(--radix-popover-trigger-width)] p-0" align="start">
          <Command shouldFilter={false}>
            <CommandInput
              value={q}
              onValueChange={setQ}
              placeholder="جست‌وجوی شهر یا استان…"
              className="h-9"
            />
            <CommandList className="max-h-64">
              <CommandEmpty>شهری با این نام پیدا نشد.</CommandEmpty>
              <CommandGroup>
                {filtered.slice(0, 200).map((c) => (
                  <CommandItem
                    key={`${c.province}\u0000${c.city}`}
                    value={`${c.city} ${c.province}`}
                    onSelect={() => {
                      onChange(c.city, c.province)
                      setOpen(false)
                    }}
                    className="data-[selected=true]:bg-muted/60"
                  >
                    <CheckIcon
                      className={`h-4 w-4 shrink-0 ${city === c.city && province === c.province ? 'opacity-100' : 'opacity-0'}`}
                    />
                    <span className="flex-1 truncate">{c.city}</span>
                    <span className="text-xs text-muted-foreground">{c.province}</span>
                  </CommandItem>
                ))}
                {filtered.length > 200 && (
                  <p className="px-2 py-1 text-xs text-muted-foreground">
                    … و {(filtered.length - 200).toLocaleString('fa-IR')} شهر دیگر — برای محدودکردن، جست‌وجو کنید
                  </p>
                )}
              </CommandGroup>
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {city && !disabled && (
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8 shrink-0"
          onClick={() => onChange('', '')}
          title="حذف شهر"
          aria-label="حذف شهر"
        >
          <XIcon className="h-4 w-4" />
        </Button>
      )}
    </div>
  )
}

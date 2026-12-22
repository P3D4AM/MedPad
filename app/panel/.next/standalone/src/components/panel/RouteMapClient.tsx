'use client'

/**
 * Client-only wrapper — Leaflet touches `window` at import time,
 * so it must never be evaluated during SSR (same pattern as MapViewClient).
 */
import dynamic from 'next/dynamic'

const RouteMap = dynamic(() => import('./RouteMap'), {
  ssr: false,
  loading: () => (
    <div className="flex h-[360px] w-full items-center justify-center rounded-lg border bg-muted/40 text-sm text-muted-foreground">
      در حال بارگذاری نقشه…
    </div>
  ),
})

export default RouteMap

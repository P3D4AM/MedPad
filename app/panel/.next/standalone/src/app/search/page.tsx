'use client'

/**
 * The STANDALONE customer-search results route (Phase 18, mission §4).
 *
 * A real page of the panel app — pressing Enter in the customers tab
 * navigates here (/search). Same origin, same session cookie, same shared
 * search engine: the page simply renders the results view starting from
 * the EXACT search the tab had. Not authenticated → back to the login
 * page (the standing access model of the panel).
 */
import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import CustomerSearchResultsPage from '@/components/panel/CustomerSearchResultsPage'

export default function SearchPage() {
  const router = useRouter()
  const [authed, setAuthed] = useState<boolean | null>(null)

  useEffect(() => {
    ;(async () => {
      // session check via a cheap authenticated endpoint
      try {
        const res = await fetch('/api/stats', { cache: 'no-store' })
        setAuthed(res.ok)
      } catch {
        setAuthed(false)
      }
    })()
  }, [router])

  if (authed === null) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
      </div>
    )
  }

  if (!authed) {
    router.replace('/')
    return (
      <div className="min-h-screen flex items-center justify-center">
        <p className="text-sm text-muted-foreground">در حال انتقال به صفحهٔ ورود…</p>
      </div>
    )
  }

  return <CustomerSearchResultsPage />
}

export interface Employee {
  id: string
  username: string
  name: string
  firstName?: string | null // mission item 2 — optional split (null on legacy rows)
  lastName?: string | null // mission item 2 — optional split (null on legacy rows)
  phone?: string | null
  active: boolean
  createdAt: string
  assignments?: { id: string; customer: { id: string; name: string } }[]
  _count?: { checkins: number; tokens: number } // tokens = app sessions (/api/employees selects both)
}

export interface Customer {
  id: string
  name: string
  type: string
  address?: string | null
  phone?: string | null
  province?: string | null // package 8 — offline Iran cities dataset
  city?: string | null // package 8 — offline Iran cities dataset
  lat: number
  lng: number
  radius: number
  updatedAt: string
  createdAt: string
  assignments?: { id: string; employee: { id: string; name: string; username: string } }[]
  _count?: { checkins: number }
}

export interface Checkin {
  id: string
  localId?: string | null
  employeeId: string
  employee: { id: string; name: string; username: string }
  customerId?: string | null
  customer?: { id: string; name: string } | null
  kind: 'checkin' | 'checkout'
  note?: string | null
  voicePath?: string | null
  lat?: number | null
  lng?: number | null
  createdAt: string
  // G-6 (phase 1 / task 2)
  accuracy?: number | null
  distanceM?: number | null
  outOfRadius?: boolean
  locationMissing?: boolean
  // phase 2 / §2 — report edit history (0 = never edited; >= 1 shows the
  // «ویرایش‌شده» badge + history button in the panel list)
  noteVersionCount?: number
  // mission 12 / item 9 — every recording of the event (ordered); the panel
  // renders one AudioPlayer per file. Legacy events fall back to voicePath.
  voiceFiles?: { id: string; path: string }[]
  /** Phase 19 — the event's check-in/out photos (panel display). */
  photos?: { id: string; path: string; mime: string }[]
}

// phase 2 / §2 — one append-only entry of a report's edit history
export interface CheckinNoteVersion {
  id: string
  oldNote?: string | null
  newNote?: string | null
  editor: { id: string; name: string; username: string }
  createdAt: string
}

export interface Assignment {
  id: string
  employee: { id: string; name: string; username: string }
  customer: { id: string; name: string }
}

// package 6 (phase 2 / task 4) — customer assignment requests (rep → admin).
// employee/customer are resolved lookups, null when the row was deleted
// (no FK by design — the request history survives).
export type AssignmentRequestStatus = 'pending' | 'approved' | 'rejected'

export interface AssignmentRequest {
  id: string
  status: AssignmentRequestStatus
  note?: string | null
  adminNote?: string | null
  createdAt: string
  decidedAt?: string | null
  decidedBy?: string | null
  employee: { id: string; name: string; username: string; active: boolean } | null
  customer: { id: string; name: string } | null
}

// phase 2 / task 1 — planned field visits (the INTENT layer; Visit stays the
// source of truth for what actually happened).
export type PlanStatus = 'scheduled' | 'done' | 'cancelled' | 'needs_reschedule'
export type PlanPriority = 'low' | 'normal' | 'high'

export interface PlannedVisit {
  id: string
  employeeId: string
  employee: { id: string; name: string; username: string; active: boolean }
  customerId: string
  customer: { id: string; name: string; type: string }
  scheduledAt: string
  // server-local "YYYY-MM-DDTHH:mm" — precomputed by the API for
  // <input type="datetime-local"> prefill (no browser timezone math)
  scheduledAtLocal?: string
  durationMin: number
  priority: PlanPriority
  status: PlanStatus
  note?: string | null
  visitId?: string | null
  // mission item 8 — the linked visit's persisted plan deviation
  // (negative = early / positive = late; absent = plan-less)
  visit?: { id: string; startAt: string; endAt?: string | null; open: boolean; deviationMin?: number | null } | null
  // same-day UNLINKED real visit for the same employee+customer (server-side
  // context — surfaces missed plan↔visit linkages to the admin)
  actualVisit?: { id: string; startAt: string; endAt?: string | null; open: boolean } | null
  createdById?: string | null
  createdAt: string
  updatedAt: string
}

/** alias — page.tsx + Dashboard import this historical name */
export type PanelConfigInfo = PanelConfig

export interface PanelConfig {
  panelVersion: string
  apkVersion: string
  socketMode: 'gateway' | 'direct'
}

export interface RealtimeEvent {
  id?: string
  employeeName?: string
  customerName?: string
  notePreview?: string
  hasVoice?: boolean
  voiceUrl?: string | null
  at?: string
  [k: string]: unknown
}

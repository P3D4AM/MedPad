/**
 * phase 1 / task 2 — runtime database migration (Next.js instrumentation).
 *
 * MedPad ships a prebuilt standalone bundle; existing installs keep their
 * SQLite database (panel/db/custom.db) across updates. New columns are
 * therefore added with idempotent `ALTER TABLE ... ADD COLUMN` statements
 * here, executed ONCE at server boot before any request is handled.
 * Fresh installs get the full schema from db/template.db (regenerated from
 * prisma/schema.prisma at build time), so the ALTERs are no-ops there.
 *
 * Every statement is wrapped in try/catch: "duplicate column name" (or
 * "table already exists") means the migration already ran — anything else
 * is logged loudly and the boot CONTINUES only when the missing column is
 * non-critical... no: a failed ALTER means the new code will hit "no such
 * column" at query time, so failures are logged as FATAL warnings. They
 * are not thrown to avoid bricking an otherwise-working panel; the
 * operator sees the message and can restore a backup or re-run install.
 *
 * G-2: AppToken.expiresAt / AppToken.revokedAt
 * (later findings append their statements below — see git history)
 *
 * phase 2 / task 1: PlannedVisit table (planned field visits). A brand-new
 * table — `CREATE TABLE IF NOT EXISTS` is fully idempotent and touches NO
 * existing table (the plan→visit FK lives ON PlannedVisit, so Visit gets no
 * new column). The DDL below is byte-identical to what `prisma db push`
 * generates from prisma/schema.prisma (verified against a probe database at
 * build time) so fresh installs (template.db) and upgraded installs end up
 * with the exact same table. The unique index on visitId enforces the 1:1
 * plan↔visit link at the database level even under concurrent check-ins.
 */

const MIGRATIONS: string[] = [
  // G-2 — token expiry + revocation
  'ALTER TABLE "AppToken" ADD COLUMN "expiresAt" DATETIME',
  'ALTER TABLE "AppToken" ADD COLUMN "revokedAt" DATETIME',
  // G-6 — GPS validation columns (nullable / defaulted -> safe on old rows:
  // legacy rows keep their stored coordinates; locationMissing defaults to
  // false which correctly describes them — they were recorded as located)
  'ALTER TABLE "Checkin" ADD COLUMN "accuracy" REAL',
  'ALTER TABLE "Checkin" ADD COLUMN "distanceM" REAL',
  'ALTER TABLE "Checkin" ADD COLUMN "outOfRadius" BOOLEAN NOT NULL DEFAULT 0',
  'ALTER TABLE "Checkin" ADD COLUMN "locationMissing" BOOLEAN NOT NULL DEFAULT 0',
  // mission item 2 (Oct 31) — optional first/last name split. Nullable →
  // historical rows keep their `name` and stay NULL here (no destructive
  // auto-split; the admin fills the fields explicitly from the panel).
  'ALTER TABLE "Employee" ADD COLUMN "firstName" TEXT',
  'ALTER TABLE "Employee" ADD COLUMN "lastName" TEXT',
  // mission item 3 (Oct 31) — entity-level notification routing. Nullable →
  // historical rows keep NULL and the app falls back to the kind mapping.
  'ALTER TABLE "AppNotification" ADD COLUMN "entityType" TEXT',
  'ALTER TABLE "AppNotification" ADD COLUMN "entityId" TEXT',
  // mission item 6 — auditable "geofence requirement was OFF for this
  // event" marker (defaults false = requirement was on; legacy rows keep
  // false which correctly describes the old always-computed policy).
  'ALTER TABLE "Checkin" ADD COLUMN "geoBypassed" BOOLEAN NOT NULL DEFAULT 0',
  // mission item 8 — plan deviation (nullable; set only when a check-in
  // links to a planned visit). Legacy rows stay NULL = plan-less.
  'ALTER TABLE "Visit" ADD COLUMN "deviationMin" INTEGER',
]

// G-3 — admin audit trail (new table; Prisma column layout, DateTime =
// epoch-ms INTEGER like every other MedPad table)
const AUDIT_TABLE_DDL = `CREATE TABLE IF NOT EXISTS "AuditLog" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "actorType" TEXT NOT NULL DEFAULT 'admin',
  "actorId" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "targetType" TEXT,
  "targetId" TEXT,
  "detail" TEXT,
  "outcome" TEXT NOT NULL DEFAULT 'success',
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
)`

// phase 2 / task 1 — planned visits (new table; layout = prisma db push output)
const PLANNED_VISIT_DDL = `CREATE TABLE IF NOT EXISTS "PlannedVisit" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "employeeId" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "scheduledAt" DATETIME NOT NULL,
  "durationMin" INTEGER NOT NULL DEFAULT 30,
  "priority" TEXT NOT NULL DEFAULT 'normal',
  "status" TEXT NOT NULL DEFAULT 'scheduled',
  "note" TEXT,
  "visitId" TEXT,
  "createdById" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL,
  CONSTRAINT "PlannedVisit_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PlannedVisit_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PlannedVisit_visitId_fkey" FOREIGN KEY ("visitId") REFERENCES "Visit" ("id") ON DELETE SET NULL ON UPDATE CASCADE
)`
const PLANNED_VISIT_INDEX_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "PlannedVisit_visitId_key" ON "PlannedVisit"("visitId")'

// package 4 (phase 2 / task 3) — notification infrastructure.
// AppNotification.eventKey: additive column + unique index (nullable →
// multiple NULLs are fine in SQLite, existing rows untouched).
const NOTIF_EVENTKEY_DDL = 'ALTER TABLE "AppNotification" ADD COLUMN "eventKey" TEXT'
const NOTIF_EVENTKEY_INDEX_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "AppNotification_eventKey_key" ON "AppNotification"("eventKey")'
// PanelNotification: NEW admin-facing table (layout = prisma db push output).
const PANEL_NOTIFICATION_DDL = `CREATE TABLE IF NOT EXISTS "PanelNotification" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "eventKey" TEXT NOT NULL,
  "kind" TEXT NOT NULL DEFAULT 'info',
  "title" TEXT NOT NULL,
  "body" TEXT NOT NULL,
  "employeeId" TEXT,
  "customerId" TEXT,
  "readAt" DATETIME,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
)`
const PANEL_NOTIFICATION_INDEX_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "PanelNotification_eventKey_key" ON "PanelNotification"("eventKey")'

// mission item 10 — the unified operational event log (layout = prisma db
// push output; DateTime = epoch-ms INTEGER like every other MedPad table).
const OP_EVENT_DDL = `CREATE TABLE IF NOT EXISTS "OpEvent" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "employeeId" TEXT,
  "type" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'success',
  "deviceAt" DATETIME,
  "serverAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "errorCode" TEXT,
  "message" TEXT,
  "relatedType" TEXT,
  "relatedId" TEXT,
  "requestId" TEXT,
  "attempt" INTEGER,
  "appVersion" TEXT
)`
const OP_EVENT_EMP_IDX_DDL =
  'CREATE INDEX IF NOT EXISTS "OpEvent_employeeId_serverAt_idx" ON "OpEvent"("employeeId", "serverAt")'
const OP_EVENT_TYPE_IDX_DDL =
  'CREATE INDEX IF NOT EXISTS "OpEvent_type_serverAt_idx" ON "OpEvent"("type", "serverAt")'
const OP_EVENT_TIME_IDX_DDL =
  'CREATE INDEX IF NOT EXISTS "OpEvent_serverAt_idx" ON "OpEvent"("serverAt")'
// unique requestId → a replayed client batch or a retried server write can
// never create a second LOGICAL row (multiple NULLs are fine in SQLite)
const OP_EVENT_REQUEST_ID_INDEX_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "OpEvent_requestId_key" ON "OpEvent"("requestId")'

// mission item 7 (Oct 31) — ONE open check-in (visit) per employee, at the
// DATABASE level. The partial unique index rejects a second open visit for
// the same employee no matter how many concurrent check-ins race (a P2002
// the route maps to 409). Two-step boot migration, both idempotent:
//  1. ONE-TIME RECONCILIATION: legacy databases (pre-mission behaviour
//     auto-closed previous visits, but buggy/duplicated rows may leave more
//     than one open visit) keep only the NEWEST open visit per employee —
//     exactly what the old auto-close would have done — so the index can be
//     created without a spurious failure. endAt never moves before startAt.
//  2. the partial unique index itself (same pattern as
//     AssignmentRequest_pending_key; SQLite supports partial indexes since
//     3.8.0/2013).
const VISIT_ONE_OPEN_RECONCILE_DDL =
  'UPDATE "Visit" SET "open" = 0, "endAt" = COALESCE("endAt", "startAt") ' +
  'WHERE "open" = 1 AND "id" NOT IN (' +
  '  SELECT "id" FROM "Visit" v2 WHERE v2."open" = 1 AND v2."employeeId" = "Visit"."employeeId" ' +
  '  ORDER BY v2."startAt" DESC LIMIT 1)'
const VISIT_ONE_OPEN_INDEX_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "Visit_one_open" ON "Visit"("employeeId") WHERE "open" = 1'

// package 6 (phase 2 / task 4) — customer assignment requests (new table;
// layout = prisma db push output). The PARTIAL unique index keeps at most
// one PENDING request per (employee, customer) at the database level —
// concurrent submits race into a unique violation instead of a duplicate.
// SQLite has supported partial indexes since 3.8.0 (2013); decided rows are
// excluded, so a rejected rep can file a fresh request later.
const ASSIGNMENT_REQUEST_DDL = `CREATE TABLE IF NOT EXISTS "AssignmentRequest" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "employeeId" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "note" TEXT,
  "adminNote" TEXT,
  "decidedAt" DATETIME,
  "decidedBy" TEXT,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" DATETIME NOT NULL
)`
const ASSIGNMENT_REQUEST_PENDING_INDEX_DDL =
  `CREATE UNIQUE INDEX IF NOT EXISTS "AssignmentRequest_pending_key" ` +
  `ON "AssignmentRequest"("employeeId","customerId") WHERE "status"='pending'`

// package 8 (phase 2 / task 5) — customer city/province (additive, nullable:
// existing rows keep NULL until the admin/rep edits them; no index needed —
// the dataset is small and lookups go through the app's in-memory index).
const CUSTOMER_CITY_DDL = [
  'ALTER TABLE "Customer" ADD COLUMN "province" TEXT',
  'ALTER TABLE "Customer" ADD COLUMN "city" TEXT',
]

// phase 2 / §2 (daily app capabilities) — report note version history.
// A brand-NEW table (layout = prisma db push output, verified against a
// probe database at build time) so upgraded installs and fresh installs
// (template.db) end up with the exact same structure. APPEND-ONLY rows;
// deleting a check-in cascades its history (ON DELETE CASCADE), the editor
// FK is RESTRICT like every other Employee reference in the schema.
const CHECKIN_NOTE_VERSION_DDL = `CREATE TABLE IF NOT EXISTS "CheckinNoteVersion" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "checkinId" TEXT NOT NULL,
  "oldNote" TEXT,
  "newNote" TEXT,
  "editorId" TEXT NOT NULL,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CheckinNoteVersion_checkinId_fkey" FOREIGN KEY ("checkinId") REFERENCES "Checkin" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "CheckinNoteVersion_editorId_fkey" FOREIGN KEY ("editorId") REFERENCES "Employee" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
)`
const CHECKIN_NOTE_VERSION_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "CheckinNoteVersion_checkinId_idx" ON "CheckinNoteVersion"("checkinId")'

// ── phase 3: background location tracking ─────────────────────────
// Two brand-NEW tables. The DDL below is BYTE-IDENTICAL to the `prisma db
// push` output for the package-14 schema (verified against a probe database
// at build time — 4-space indent, `DEFAULT false`, exact constraint text)
// except for the added IF NOT EXISTS, which SQLite strips when storing the
// statement in sqlite_master. Result: upgraded installs and fresh installs
// (template.db) end up with the EXACT same stored table SQL.
// LocationPing.localId carries a UNIQUE index = the idempotency key for
// upload replays; the composite (employeeId, recordedAt) index serves the
// live-status "last ping" and route-history queries.
const LOCATION_PING_DDL = `CREATE TABLE IF NOT EXISTS "LocationPing" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "employeeId" TEXT NOT NULL,
    "localId" TEXT NOT NULL,
    "lat" REAL NOT NULL,
    "lng" REAL NOT NULL,
    "accuracy" REAL,
    "recordedAt" DATETIME NOT NULL,
    "receivedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LocationPing_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE ON UPDATE CASCADE
)`
const LOCATION_PING_LOCALID_INDEX_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "LocationPing_localId_key" ON "LocationPing"("localId")'
const LOCATION_PING_ROUTE_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "LocationPing_employeeId_recordedAt_idx" ON "LocationPing"("employeeId", "recordedAt")'

const TRACK_STATUS_DDL = `CREATE TABLE IF NOT EXISTS "TrackStatus" (
    "employeeId" TEXT NOT NULL PRIMARY KEY,
    "locationPermission" TEXT NOT NULL DEFAULT 'unknown',
    "backgroundLocation" TEXT NOT NULL DEFAULT 'unknown',
    "serviceRunning" BOOLEAN NOT NULL DEFAULT false,
    "batteryUnrestricted" BOOLEAN NOT NULL DEFAULT false,
    "appVersion" TEXT,
    "lastReportAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "TrackStatus_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee" ("id") ON DELETE CASCADE ON UPDATE CASCADE
)`

// ── mission 12 / item 9 (Nov 2026): MULTIPLE voice files per event ──
// A brand-NEW table (layout = prisma db push output for the package-16
// schema). Every uploaded recording gets its OWN row (id + createdAt),
// `path` stays the relative path under uploads/ — the same namespace the
// legacy single Checkin.voicePath used, so old files are NOT moved on
// disk; the backfill below just registers them as VoiceFile rows.
const VOICE_FILE_DDL = `CREATE TABLE IF NOT EXISTS "VoiceFile" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "checkinId" TEXT NOT NULL,
  "path" TEXT NOT NULL,
  "seq" INTEGER NOT NULL DEFAULT 0,
  "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "VoiceFile_checkinId_fkey" FOREIGN KEY ("checkinId") REFERENCES "Checkin" ("id") ON DELETE CASCADE ON UPDATE CASCADE
)`
const VOICE_FILE_PATH_INDEX_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "VoiceFile_path_key" ON "VoiceFile"("path")'
const VOICE_FILE_CHECKIN_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "VoiceFile_checkinId_idx" ON "VoiceFile"("checkinId")'
// ONE-TIME backfill of legacy single-file events (idempotent: NOT EXISTS +
// the unique path index; deterministic id 'vfb_<checkinId>' makes a replay
// a no-op even without them). The createdAt COPIES the event's own value —
// whatever storage format it already has, the row lands in the same one.
const VOICE_FILE_BACKFILL_SQL =
  'INSERT INTO "VoiceFile" ("id", "checkinId", "path", "seq", "createdAt") ' +
  "SELECT 'vfb_' || c.\"id\", c.\"id\", c.\"voicePath\", 0, c.\"createdAt\" " +
  'FROM "Checkin" c ' +
  'WHERE c."voicePath" IS NOT NULL ' +
  'AND NOT EXISTS (SELECT 1 FROM "VoiceFile" vf WHERE vf."path" = c."voicePath")'

// ── Customer 360 (phase 1, Nov 2026) ────────────────────────────────
// 1) Customer: additive profile columns — all nullable except `active`
//    (NOT NULL DEFAULT 1: every legacy row is active; deactivation is the
//    project's logical-delete, history is never touched). `appLocalId` is
//    the app's offline-create idempotency key (unique among non-NULL).
const CUSTOMER_360_DDL = [
  'ALTER TABLE "Customer" ADD COLUMN "lastName" TEXT',
  'ALTER TABLE "Customer" ADD COLUMN "title" TEXT',
  'ALTER TABLE "Customer" ADD COLUMN "specialty" TEXT',
  'ALTER TABLE "Customer" ADD COLUMN "managerName" TEXT',
  'ALTER TABLE "Customer" ADD COLUMN "phone2" TEXT',
  'ALTER TABLE "Customer" ADD COLUMN "district" TEXT',
  'ALTER TABLE "Customer" ADD COLUMN "postalCode" TEXT',
  'ALTER TABLE "Customer" ADD COLUMN "notes" TEXT',
  'ALTER TABLE "Customer" ADD COLUMN "active" BOOLEAN NOT NULL DEFAULT true',
  'ALTER TABLE "Customer" ADD COLUMN "appLocalId" TEXT',
]
const CUSTOMER_APPLOCALID_INDEX_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "Customer_appLocalId_key" ON "Customer"("appLocalId")'

// 2) CustomerLink — physician↔clinic typed many-to-many (layout = prisma db
//    push output for the Customer-360 schema; see schema.prisma for the
//    design rationale). The unique (clinicId, physicianId) index makes
//    duplicate links impossible at the database level.
const CUSTOMER_LINK_DDL = `CREATE TABLE IF NOT EXISTS "CustomerLink" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "clinicId" TEXT NOT NULL,
    "physicianId" TEXT NOT NULL,
    "note" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "CustomerLink_clinicId_fkey" FOREIGN KEY ("clinicId") REFERENCES "Customer" ("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "CustomerLink_physicianId_fkey" FOREIGN KEY ("physicianId") REFERENCES "Customer" ("id") ON DELETE CASCADE ON UPDATE CASCADE
)`
const CUSTOMER_LINK_UNIQUE_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "CustomerLink_clinicId_physicianId_key" ON "CustomerLink"("clinicId", "physicianId")'
const CUSTOMER_LINK_PHYSICIAN_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "CustomerLink_physicianId_idx" ON "CustomerLink"("physicianId")'

// 3) Purchase + PurchaseItem — purchase history STRUCTURE (ready for the
//    future Holoo sync adapter; no real Holoo call exists in this phase).
//    externalId is the adapter's upsert key (unique among non-NULL).
const PURCHASE_DDL = `CREATE TABLE IF NOT EXISTS "Purchase" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "customerId" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'manual',
    "externalId" TEXT,
    "invoiceNo" TEXT,
    "date" DATETIME NOT NULL,
    "paymentStatus" TEXT,
    "discount" REAL,
    "notes" TEXT,
    "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "Purchase_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "Customer" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
)`
const PURCHASE_CUSTOMER_DATE_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "Purchase_customerId_date_idx" ON "Purchase"("customerId", "date")'
const PURCHASE_EXTERNALID_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "Purchase_externalId_idx" ON "Purchase"("externalId")'
const PURCHASE_EXTERNALID_UNIQUE_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "Purchase_externalId_key" ON "Purchase"("externalId")'

const PURCHASE_ITEM_DDL = `CREATE TABLE IF NOT EXISTS "PurchaseItem" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "purchaseId" TEXT NOT NULL,
    "productId" TEXT,
    "productName" TEXT NOT NULL,
    "productCode" TEXT,
    "brand" TEXT,
    "qty" REAL NOT NULL DEFAULT 1,
    "unitPrice" REAL NOT NULL DEFAULT 0,
    "total" REAL NOT NULL DEFAULT 0,
    "discount" REAL,
    CONSTRAINT "PurchaseItem_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "Purchase" ("id") ON DELETE CASCADE ON UPDATE CASCADE
)`
const PURCHASE_ITEM_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "PurchaseItem_purchaseId_idx" ON "PurchaseItem"("purchaseId")'

// ── phase 4: settings ack («اعمال‌شده روی دستگاه») + browser Push ──────
// 1) TrackStatus gains the acknowledged-config columns (schema.prisma has
//    the design rationale). Additive ALTERs — a device that never reports
//    an ack simply leaves them NULL.
const TRACK_STATUS_ACK_DDL = [
  'ALTER TABLE "TrackStatus" ADD COLUMN "appliedConfigJson" TEXT',
  'ALTER TABLE "TrackStatus" ADD COLUMN "configAckAt" DATETIME',
]
// 2) PushSubscription — one row per subscribed panel browser (layout =
//    prisma db push output for the phase-4 schema; see schema.prisma).
const PUSH_SUBSCRIPTION_DDL = `CREATE TABLE IF NOT EXISTS "PushSubscription" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "endpoint" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "userAgent" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PushSubscription_endpoint_key" UNIQUE ("endpoint")
)`

// ── Holoo integration (phase 1, Nov 2026) ─────────────────────────────
// 1) Customer.erpCode — the SINGLE bridge to Holoo (nullable; unique index
//    allows multiple NULLs in SQLite). Purchase.holooJson — raw invoice
//    header provenance. Both additive ALTERs, safe on every legacy row.
const HOLOO_CUSTOMER_DDL = [
  'ALTER TABLE "Customer" ADD COLUMN "erpCode" TEXT',
  'ALTER TABLE "Purchase" ADD COLUMN "holooJson" TEXT',
]
const HOLOO_CUSTOMER_ERPCODE_INDEX_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "Customer_erpCode_key" ON "Customer"("erpCode")'
// 2) The four Holoo tables (layout = prisma db push output for the phase-9
//    schema; ownership & no-delete policy documented in schema.prisma).
const ERP_CUSTOMER_DDL = `CREATE TABLE IF NOT EXISTS "ErpCustomer" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "erpCode" TEXT NOT NULL,
    "code" TEXT,
    "name" TEXT NOT NULL,
    "mandeh" REAL NOT NULL DEFAULT 0,
    "credit" REAL NOT NULL DEFAULT 0,
    "nationalId" TEXT,
    "economicId" TEXT,
    "tel" TEXT,
    "mobile" TEXT,
    "city" TEXT,
    "ostan" TEXT,
    "mantagheh" TEXT,
    "zipCode" TEXT,
    "address" TEXT,
    "job" TEXT,
    "email" TEXT,
    "bedSarfasl" TEXT,
    "besSarfasl" TEXT,
    "isPurchaser" BOOLEAN,
    "isSeller" BOOLEAN,
    "isVaseteh" BOOLEAN,
    "custType" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "contentHash" TEXT NOT NULL,
    "lastSyncedAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
)`
// Phase 15.2 (Task 76) — the accounting Sarfasl codes on EXISTING installs:
// additive nullable ALTERs (fresh installs get them via the DDL above and
// template.db; legacy rows keep NULL until the next Holoo sync writes the
// captured values — never destructive, never a rewrite).
const ERP_CUSTOMER_PHASE152_DDL = [
  'ALTER TABLE "ErpCustomer" ADD COLUMN "bedSarfasl" TEXT',
  'ALTER TABLE "ErpCustomer" ADD COLUMN "besSarfasl" TEXT',
]
// Phase 15.5 (Task 79) — the documented counterparty-type flags on
// EXISTING installs (additive nullable ALTERs; fresh installs get them in
// the DDL above; legacy rows keep NULL until the next customers sync —
// the payments section then selects the GetCustPay Sarfasl side from
// them; custType is captured as evidence only, never a selector).
const ERP_CUSTOMER_PHASE155_DDL = [
  'ALTER TABLE "ErpCustomer" ADD COLUMN "isPurchaser" BOOLEAN',
  'ALTER TABLE "ErpCustomer" ADD COLUMN "isSeller" BOOLEAN',
  'ALTER TABLE "ErpCustomer" ADD COLUMN "isVaseteh" BOOLEAN',
  'ALTER TABLE "ErpCustomer" ADD COLUMN "custType" TEXT',
]

// ── Phase 15.7 — the customer-search surface indexes. Contains-style
// LIKE '%…%' cannot use B-tree indexes (documented in the phase report);
// these serve the ORDER BY + equality-filter paths of the paginated search
// (name/lastName/createdAt/updatedAt sorts, type/active filters, the
// Holoo-code join lookups). Idempotent: fresh installs AND existing DBs.
const CUSTOMER_SEARCH_PHASE157_DDL = [
  'CREATE INDEX IF NOT EXISTS "Customer_name_idx" ON "Customer"("name")',
  'CREATE INDEX IF NOT EXISTS "Customer_lastName_idx" ON "Customer"("lastName")',
  'CREATE INDEX IF NOT EXISTS "Customer_createdAt_idx" ON "Customer"("createdAt")',
  'CREATE INDEX IF NOT EXISTS "Customer_updatedAt_idx" ON "Customer"("updatedAt")',
  'CREATE INDEX IF NOT EXISTS "Customer_active_idx" ON "Customer"("active")',
  'CREATE INDEX IF NOT EXISTS "Customer_type_idx" ON "Customer"("type")',
  'CREATE INDEX IF NOT EXISTS "ErpCustomer_code_idx" ON "ErpCustomer"("code")',
]
const CUSTOMER_ACTIVITY_DEV11_DDL = [
  // mission part 3 (v1.9.16-dev.11) — customer quick notes + gallery
  // images. Additive tables; the idempotent CREATE IF NOT EXISTS keeps
  // every existing install upgradeable with zero ALTER on live tables.
  `CREATE TABLE IF NOT EXISTS "CustomerNote" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "customerId" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "authorType" TEXT NOT NULL DEFAULT 'admin',
    "authorId" TEXT,
    "authorName" TEXT,
    "appLocalId" TEXT,
    "editedAt" DATETIME,
    "editedBy" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS "CustomerNote_appLocalId_key" ON "CustomerNote"("appLocalId")',
  'CREATE INDEX IF NOT EXISTS "CustomerNote_customerId_createdAt_idx" ON "CustomerNote"("customerId", "createdAt")',
  `CREATE TABLE IF NOT EXISTS "CustomerImage" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "customerId" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "caption" TEXT,
    "contentType" TEXT,
    "size" INTEGER,
    "authorType" TEXT NOT NULL DEFAULT 'admin',
    "authorId" TEXT,
    "authorName" TEXT,
    "appLocalId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS "CustomerImage_appLocalId_key" ON "CustomerImage"("appLocalId")',
  'CREATE INDEX IF NOT EXISTS "CustomerImage_customerId_createdAt_idx" ON "CustomerImage"("customerId", "createdAt")',
]
const ERP_CUSTOMER_UNIQUE_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "ErpCustomer_erpCode_key" ON "ErpCustomer"("erpCode")'
const ERP_CUSTOMER_ACTIVE_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "ErpCustomer_active_idx" ON "ErpCustomer"("active")'
const ERP_PRODUCT_DDL = `CREATE TABLE IF NOT EXISTS "ErpProduct" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "erpCode" TEXT NOT NULL,
    "code" TEXT,
    "name" TEXT NOT NULL,
    "few" TEXT,
    "buyPrice" REAL,
    "sellPrice" REAL,
    "group" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "contentHash" TEXT NOT NULL,
    "lastSyncedAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
)`
const ERP_PRODUCT_UNIQUE_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "ErpProduct_erpCode_key" ON "ErpProduct"("erpCode")'
const ERP_PAYMENT_DDL = `CREATE TABLE IF NOT EXISTS "ErpPayment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "customerErpCode" TEXT NOT NULL,
    "code" TEXT,
    "name" TEXT,
    "price" REAL NOT NULL DEFAULT 0,
    "date" DATETIME NOT NULL,
    "mandeh" REAL,
    "contentHash" TEXT NOT NULL,
    "lastSyncedAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
)`
const ERP_PAYMENT_UNIQUE_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "ErpPayment_customerErpCode_code_key" ON "ErpPayment"("customerErpCode", "code")'
const ERP_PAYMENT_CUSTOMER_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "ErpPayment_customerErpCode_idx" ON "ErpPayment"("customerErpCode")'
const HOLOO_SYNC_LOG_DDL = `CREATE TABLE IF NOT EXISTS "HolooSyncLog" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "startedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" DATETIME,
    "checked" INTEGER NOT NULL DEFAULT 0,
    "created" INTEGER NOT NULL DEFAULT 0,
    "updated" INTEGER NOT NULL DEFAULT 0,
    "unchanged" INTEGER NOT NULL DEFAULT 0,
    "deactivated" INTEGER NOT NULL DEFAULT 0,
    "errors" TEXT,
    "errorsTotal" INTEGER,
    "heartbeatAt" DATETIME,
    "sections" TEXT,
    "checkpoint" TEXT
)`
const HOLOO_SYNC_LOG_TIME_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "HolooSyncLog_startedAt_idx" ON "HolooSyncLog"("startedAt")'
// Phase 14 (Task 72): additive columns on EXISTING installs (the runner
// tolerates "duplicate column name" — the fresh-install CREATE TABLE
// above already includes them, and template.db is regenerated to match).
const HOLOO_SYNC_LOG_PHASE14_DDL = [
  'ALTER TABLE "HolooSyncLog" ADD COLUMN "errorsTotal" INTEGER',
  'ALTER TABLE "HolooSyncLog" ADD COLUMN "heartbeatAt" DATETIME',
  'ALTER TABLE "HolooSyncLog" ADD COLUMN "sections" TEXT',
]
// Phase 15.6 (Task 80) — the DURABLE per-source incremental-sync state
// (layout = prisma db push output for the phase-15.6 schema; a BRAND-NEW
// table — CREATE TABLE IF NOT EXISTS is fully idempotent and touches NO
// existing table). Never reset by boot: an ordinary upgrade keeps every
// checkpoint; resetting is an explicit admin action.
const HOLOO_SYNC_STATE_DDL = `CREATE TABLE IF NOT EXISTS "HolooSyncState" (
    "source" TEXT NOT NULL PRIMARY KEY,
    "checkpoint" TEXT,
    "lastSuccessAt" DATETIME,
    "lastAttemptAt" DATETIME,
    "updatedAt" DATETIME NOT NULL
)`
// 3) One-time cleanup: a "running" row left behind by a crash/server stop
//    (older than 30 min) is marked error so the status view never shows a
//    phantom in-flight sync. Idempotent by construction (status filter).
const HOLOO_SYNC_LOG_STALE_DDL =
  'UPDATE "HolooSyncLog" SET "status" = \'error\', "finishedAt" = CURRENT_TIMESTAMP, ' +
  '"errors" = COALESCE("errors", \'[]\') WHERE "status" = \'running\' AND ' +
  '"startedAt" < datetime(\'now\', \'-30 minutes\')'

// ── Phase 5 (geo / فاز پنج) — structured geography ────────────────────
// 1) Customer geo columns (additive ALTERs; SCALAR — no FK, like erpCode:
//    SQLite cannot attach FKs to an existing table, so neither the fresh
//    template nor a boot-migrated db declares one; integrity is enforced
//    by the API layer and guarded node deletion).
const GEO_CUSTOMER_DDL = [
  'ALTER TABLE "Customer" ADD COLUMN "geoNeighborhoodId" TEXT',
  'ALTER TABLE "Customer" ADD COLUMN "geoStreetId" TEXT',
  'ALTER TABLE "Customer" ADD COLUMN "geoStatus" TEXT',
  'ALTER TABLE "Customer" ADD COLUMN "geoSource" TEXT',
]
const GEO_CUSTOMER_NH_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "Customer_geoNeighborhoodId_idx" ON "Customer"("geoNeighborhoodId")'
const GEO_CUSTOMER_ST_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "Customer_geoStreetId_idx" ON "Customer"("geoStreetId")'
// 2) The GeoArea tree table (layout = prisma db push output for the
//    phase-5 schema; self-referencing parent FK with ON DELETE SET NULL —
//    the admin API refuses to delete a node that still has children, so
//    the SET NULL is a last-resort safety, not a routine path).
const GEO_AREA_DDL = `CREATE TABLE IF NOT EXISTS "GeoArea" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "type" TEXT NOT NULL,
    "parentId" TEXT,
    "name" TEXT NOT NULL,
    "normalizedName" TEXT NOT NULL,
    "code" TEXT,
    "lat" REAL,
    "lng" REAL,
    "source" TEXT,
    "sourceDate" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "GeoArea_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "GeoArea" ("id") ON DELETE SET NULL ON UPDATE CASCADE
)`
const GEO_AREA_UNIQUE_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "GeoArea_parentId_type_normalizedName_key" ON "GeoArea"("parentId", "type", "normalizedName")'
const GEO_AREA_CODE_UNIQUE_DDL =
  'CREATE UNIQUE INDEX IF NOT EXISTS "GeoArea_code_key" ON "GeoArea"("code")'
const GEO_AREA_TYPE_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "GeoArea_type_idx" ON "GeoArea"("type")'
const GEO_AREA_PARENT_INDEX_DDL =
  'CREATE INDEX IF NOT EXISTS "GeoArea_parentId_idx" ON "GeoArea"("parentId")'

export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  const { PrismaClient } = await import('@prisma/client')
  const db = new PrismaClient()
  let applied = 0
  // ── Phase 18 (v1.9.16-dev.13, mission §3) — the stored norm-column
  // layer for the shared customer search: shadow norm/digits columns on
  // Customer + ErpCustomer, maintained by AFTER INSERT / AFTER UPDATE
  // OF <source columns> triggers, plus the idempotent backfill for
  // pre-existing rows. Every statement is generated from the SAME fold
  // tables the search engine compiles (lib/customer-search-store.ts) —
  // stored-column LIKE returns the rows the inline REPLACE chains
  // returned, by construction. Appended LAST so it runs after all
  // earlier ALTERs; idempotent (duplicate-column / trigger-exists errors
  // are skipped by the loop's try/catch, the established pattern).
  const { CUSTOMER_SEARCH_FAST_DDL } = await import('./lib/customer-search-store')
  // ── Phase 19 (v1.9.16-dev.14, mission item 2) — the GROUP-planning
  // layer: PlannedVisitGroup + the PlannedVisitGroupItem relation table
  // (group↔customer↔materialized plan). Purely additive (IF NOT EXISTS,
  // no existing table/column/row is touched); the documented reversible
  // DOWN path is PLAN_GROUP_DOWN_DDL (never auto-run — see
  // lib/planned-visit-group.ts). Runs BEFORE the search layer so the
  // norm-trigger re-creation stays the layer's final step.
  const {
    PLANNED_VISIT_GROUP_DDL,
    PLANNED_VISIT_GROUP_INDEX_DDL,
    PLANNED_VISIT_GROUP_ITEM_DDL,
    PLANNED_VISIT_GROUP_ITEM_INDEX_DDL,
    PLANNED_VISIT_GROUP_ITEM_CUSTOMER_INDEX_DDL,
    PLANNED_VISIT_GROUP_ITEM_UNIQUE_DDL,
  } = await import('./lib/planned-visit-group')
  // ── Phase 19 (mission item 3) — the CHECK-IN/CHECK-OUT PHOTO layer:
  // the CheckinPhoto table (one row per image, the VoiceFile pattern).
  // Additive + reversible (CHECKIN_PHOTO_DOWN_DDL documents the drop).
  const { CHECKIN_PHOTO_DDL, CHECKIN_PHOTO_PATH_INDEX_DDL, CHECKIN_PHOTO_CHECKIN_INDEX_DDL } =
    await import('./lib/checkin-photo')
  // mission item 7 — the reconcile MUST run BEFORE the partial unique
  // index is created (a violating legacy row would otherwise fail the
  // index creation loudly); both are idempotent, so every boot just
  // re-applies them as no-ops.
  for (const sql of [...MIGRATIONS, AUDIT_TABLE_DDL, PLANNED_VISIT_DDL, PLANNED_VISIT_INDEX_DDL, NOTIF_EVENTKEY_DDL, NOTIF_EVENTKEY_INDEX_DDL, PANEL_NOTIFICATION_DDL, PANEL_NOTIFICATION_INDEX_DDL, ASSIGNMENT_REQUEST_DDL, ASSIGNMENT_REQUEST_PENDING_INDEX_DDL, ...CUSTOMER_CITY_DDL, CHECKIN_NOTE_VERSION_DDL, CHECKIN_NOTE_VERSION_INDEX_DDL, LOCATION_PING_DDL, LOCATION_PING_LOCALID_INDEX_DDL, LOCATION_PING_ROUTE_INDEX_DDL, TRACK_STATUS_DDL, VISIT_ONE_OPEN_RECONCILE_DDL, VISIT_ONE_OPEN_INDEX_DDL, OP_EVENT_DDL, OP_EVENT_EMP_IDX_DDL, OP_EVENT_TYPE_IDX_DDL, OP_EVENT_TIME_IDX_DDL, OP_EVENT_REQUEST_ID_INDEX_DDL, VOICE_FILE_DDL, VOICE_FILE_PATH_INDEX_DDL, VOICE_FILE_CHECKIN_INDEX_DDL, VOICE_FILE_BACKFILL_SQL, ...CUSTOMER_360_DDL, CUSTOMER_APPLOCALID_INDEX_DDL, CUSTOMER_LINK_DDL, CUSTOMER_LINK_UNIQUE_DDL, CUSTOMER_LINK_PHYSICIAN_INDEX_DDL, PURCHASE_DDL, PURCHASE_CUSTOMER_DATE_INDEX_DDL, PURCHASE_EXTERNALID_INDEX_DDL, PURCHASE_EXTERNALID_UNIQUE_DDL, PURCHASE_ITEM_DDL, PURCHASE_ITEM_INDEX_DDL, ...TRACK_STATUS_ACK_DDL, PUSH_SUBSCRIPTION_DDL, ...HOLOO_CUSTOMER_DDL, HOLOO_CUSTOMER_ERPCODE_INDEX_DDL, ERP_CUSTOMER_DDL, ...ERP_CUSTOMER_PHASE152_DDL, ...ERP_CUSTOMER_PHASE155_DDL, ERP_CUSTOMER_UNIQUE_DDL, ERP_CUSTOMER_ACTIVE_INDEX_DDL, ERP_PRODUCT_DDL, ERP_PRODUCT_UNIQUE_DDL, ERP_PAYMENT_DDL, ERP_PAYMENT_UNIQUE_DDL, ERP_PAYMENT_CUSTOMER_INDEX_DDL, HOLOO_SYNC_LOG_DDL, HOLOO_SYNC_LOG_TIME_INDEX_DDL, ...HOLOO_SYNC_LOG_PHASE14_DDL, HOLOO_SYNC_STATE_DDL, HOLOO_SYNC_LOG_STALE_DDL, ...GEO_CUSTOMER_DDL, GEO_CUSTOMER_NH_INDEX_DDL, GEO_CUSTOMER_ST_INDEX_DDL, GEO_AREA_DDL, GEO_AREA_UNIQUE_DDL, GEO_AREA_CODE_UNIQUE_DDL, GEO_AREA_TYPE_INDEX_DDL, GEO_AREA_PARENT_INDEX_DDL, ...CUSTOMER_SEARCH_PHASE157_DDL, ...CUSTOMER_ACTIVITY_DEV11_DDL, PLANNED_VISIT_GROUP_DDL, PLANNED_VISIT_GROUP_INDEX_DDL, PLANNED_VISIT_GROUP_ITEM_DDL, PLANNED_VISIT_GROUP_ITEM_INDEX_DDL, PLANNED_VISIT_GROUP_ITEM_CUSTOMER_INDEX_DDL, PLANNED_VISIT_GROUP_ITEM_UNIQUE_DDL, CHECKIN_PHOTO_DDL, CHECKIN_PHOTO_PATH_INDEX_DDL, CHECKIN_PHOTO_CHECKIN_INDEX_DDL, ...CUSTOMER_SEARCH_FAST_DDL]) {
    try {
      await db.$executeRawUnsafe(sql)
      applied++
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (/duplicate column name|already exists/i.test(msg)) continue // already migrated
      console.error(`[medpad][migrate] FAILED: ${sql} -> ${msg}`)
    }
  }
  // phase 4 — VAPID keys for Web Push: generated ONCE on first boot and
  // stored in Config (zero-config upgrade; keys survive restarts and are
  // never logged). Length sanity: a P-256 VAPID public key is 65 bytes →
  // 87 base64url chars, the private key is 32 bytes → 43 chars — the
  // thresholds below accept those EXACT shapes and anything longer, so a
  // valid pair is NEVER regenerated (regenerating would silently break
  // every existing push subscription). Missing/short keys regenerate; the
  // private key stays in the DB only.
  try {
    const pub = await db.config.findUnique({ where: { key: 'vapidPublicKey' } })
    const priv = await db.config.findUnique({ where: { key: 'vapidPrivateKey' } })
    const looksValid = (v: string | null | undefined, min: number) =>
      typeof v === 'string' && v.length >= min
    if (!looksValid(pub?.value, 80) || !looksValid(priv?.value, 40)) {
      const wp = (await import('web-push')).default
      const keys = wp.generateVAPIDKeys()
      await db.config.upsert({
        where: { key: 'vapidPublicKey' },
        update: { value: keys.publicKey },
        create: { key: 'vapidPublicKey', value: keys.publicKey },
      })
      await db.config.upsert({
        where: { key: 'vapidPrivateKey' },
        update: { value: keys.privateKey },
        create: { key: 'vapidPrivateKey', value: keys.privateKey },
      })
      console.log('edpad][push] generated VAPID key pair (stored in Config)')
    }
  } catch (e) {
    // push is optional infrastructure — a failure here must never block
    // the server; the settings page shows push as unavailable.
    console.error('edpad][push] VAPID bootstrap failed:', e instanceof Error ? e.message : e)
  }
  // phase 3 — retention prune at boot (receivedAt-based, through the client
  // so the DateTime storage format is never hand-rolled; the 6h gate row is
  // left stale on purpose: boot prunes unconditionally, uploads re-gate it)
  try {
    const row = await db.config.findUnique({ where: { key: 'trackRetentionDays' } })
    const raw = row ? Number(row.value) : NaN
    const days = Number.isFinite(raw) && raw >= 7 && raw <= 365 ? Math.trunc(raw) : 30
    const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000)
    const res = await db.locationPing.deleteMany({ where: { receivedAt: { lt: cutoff } } })
    if (res.count > 0) console.log(`[medpad][tracking] pruned ${res.count} ping(s) older than ${days} day(s)`)
  } catch {
    // best-effort at boot — never block the server on retention cleanup
  }
  // mission item 10 — operational event log retention prune at boot
  // (serverAt-based; the AuditLog admin trail is NEVER pruned here)
  try {
    const row = await db.config.findUnique({ where: { key: 'eventRetentionDays' } })
    const raw = row ? Number(row.value) : NaN
    const days = Number.isFinite(raw) && raw >= 30 && raw <= 730 ? Math.trunc(raw) : 90
    const cutoff = new Date(Date.now() - days * 24 * 3600 * 1000)
    const res = await db.opEvent.deleteMany({ where: { serverAt: { lt: cutoff } } })
    if (res.count > 0) console.log(`edpad][op-event] pruned ${res.count} event(s) older than ${days} day(s)`)
  } catch {
    // best-effort at boot
  }
  // ── Phase 5 (geo): seed the structured geography tree (Mashhad dataset).
  // Idempotent UPSERT by (parent, normalized name); NO-DELETE on re-seed.
  // A failure must never block the server — geo features degrade to
  // "no data" honestly (empty tree, auto-detect returns nothing).
  try {
    const { seedGeoAreas } = await import('./lib/geo-seed')
    const stats = await seedGeoAreas()
    if (stats.created > 0) {
      console.log(
        `edpad][geo] seeded ${stats.created} node(s), refreshed ${stats.updated}, unchanged ${stats.unchanged}`,
      )
    }
  } catch (e) {
    console.error('edpad][geo] seed failed:', e instanceof Error ? e.message : e)
  }
  // ── Phase 15.3 — Holoo token-cache drop at boot (one fresh login per
  // server start). The pre-15.3 client cached the Authorization header
  // value AFTER adding a "Bearer " prefix to a bare Login.Token — such a
  // cached value is NOT what the proven PowerShell reference sends
  // (Authorization = Login.Token VERBATIM, no prefix). The cache is
  // renewable by design: clearing it costs exactly ONE fresh login per
  // boot and guarantees no legacy-normalized token is ever replayed after
  // this upgrade (best-effort — a failure only means one stale token may
  // be tried once; the one-relogin-on-401 path still recovers).
  try {
    await db.config.updateMany({ where: { key: 'holoo.token' }, data: { value: '' } })
    await db.config.updateMany({ where: { key: 'holoo.tokenAt' }, data: { value: '' } })
  } catch {
    /* never block the server on this */
  }
  await db.$disconnect()
  if (applied > 0) console.log(`[medpad][migrate] applied ${applied} migration statement(s)`)
  // ── Holoo integration (phase 1): the periodic sync scheduler. NO new
  // infrastructure — a single timer inside the existing Next.js server
  // process, started at every boot and re-reading its config from the
  // Config KV on every tick (interval changes apply without a restart).
  // The tick only FIRES the sync when enabled + interval elapsed + no run
  // in progress; all real work lives in lib/holoo-sync.ts.
  try {
    const { startHolooScheduler } = await import('./lib/holoo-sync')
    startHolooScheduler()
  } catch (e) {
    // the panel must ALWAYS boot, with or without the Holoo integration
    console.error('[medpad][holoo] scheduler failed to start:', e instanceof Error ? e.message : e)
  }

  // ── mission part 2 (dev.11): the DAILY AUTO-BACKUP schedule. Same
  // pattern as the Holoo scheduler — one timer in this server process,
  // re-reading its config on every tick (config changes apply without a
  // restart). The tick itself is guarded (enabled/hour/already-today)
  // and NEVER throws into the boot path.
  try {
    const { scheduleTick } = await import('./lib/backup/store')
    setTimeout(() => { void scheduleTick('boot') }, 30_000).unref?.()
    setInterval(() => { void scheduleTick('6h') }, 6 * 60 * 60 * 1000).unref?.()
  } catch (e) {
    console.error('[medpad] auto-backup scheduler failed to start:', e instanceof Error ? e.message : e)
  }
}

package com.medpad.tracker.db

import androidx.room.Dao
import androidx.room.Delete
import androidx.room.Entity
import androidx.room.Index
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Update
import java.io.File

/**
 * Customer/doctor entity cached locally (synced with LWW from panel).
 * Package 8: province/city come from the server's offline Iran-cities
 * dataset — nullable and absent on old servers, so they parse tolerantly
 * (optString default null) and default to null for legacy rows.
 *
 * Customer 360 (phase 1): the new profile fields are NULLABLE with default
 * null — rows synced from an OLD server (no such columns in its JSON)
 * parse fine and keep null; the local table migrates additively (v14).
 * `active` mirrors the server's logical-delete flag (default true — every
 * legacy row is active); `pendingLocalId` is non-null ONLY on rows created
 * OFFLINE in the pending queue (see PendingCustomerOp) — it maps the temp
 * local row to the server row once the create is confirmed.
 */
@Entity(tableName = "doctors")
data class Doctor(
    @PrimaryKey val id: String,
    val name: String,
    val type: String = "doctor",
    val address: String? = null,
    val phone: String? = null,
    val province: String? = null,
    val city: String? = null,
    val lat: Double,
    val lng: Double,
    val radius: Double = 150.0,
    val updatedAt: Long = 0L, // epoch ms — LWW key
    val assigned: Boolean = false,
    // ── Customer 360 (phase 1) — additive, nullable, default-null ──
    val lastName: String? = null,
    val title: String? = null,
    val specialty: String? = null,
    val managerName: String? = null,
    val phone2: String? = null,
    val district: String? = null,
    val postalCode: String? = null,
    val notes: String? = null,
    val active: Boolean = true,
    /** non-null only on rows created offline (pending queue); null otherwise */
    val pendingLocalId: String? = null,
    // ── Holoo integration (phase 1) — additive, nullable, default-null.
    // erpCode is the bridge to the Holoo mirror; mandeh/credit are the
    // READ-ONLY accounting values synced from the server's ErpCustomer
    // (never edited on the device — ownership stays Holoo-side).
    val erpCode: String? = null,
    val erpMandeh: Double? = null,
    val erpCredit: Double? = null,
) {
    /** Display name — given + family name when the split exists. */
    val fullName: String get() = if (lastName.isNullOrBlank()) name else "$name $lastName"
}

@Dao
interface DoctorDao {
    @Query("SELECT * FROM doctors WHERE assigned = 1 ORDER BY name")
    suspend fun assigned(): List<Doctor>

    @Query("SELECT * FROM doctors ORDER BY name")
    suspend fun all(): List<Doctor>

    @Query("SELECT * FROM doctors WHERE id = :id")
    suspend fun byId(id: String): Doctor?

    @Query("SELECT * FROM doctors WHERE pendingLocalId = :localId LIMIT 1")
    suspend fun byPendingLocalId(localId: String): Doctor?

    @Query("SELECT MAX(updatedAt) FROM doctors")
    suspend fun maxUpdatedAt(): Long?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(doctors: List<Doctor>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(doctor: Doctor)

    @Query("DELETE FROM doctors")
    suspend fun clear()

    /** G-1 (phase 1 / task 2): drop local rows whose id is no longer assigned. */
    @Query("DELETE FROM doctors WHERE id NOT IN (:keepIds)")
    suspend fun keepOnly(keepIds: List<String>)

    /** Customer 360 — offline-created rows must survive the keepOnly sweep
     *  (they are not on the server yet; their id starts with "local-"). */
    @Query("DELETE FROM doctors WHERE id NOT IN (:keepIds) AND pendingLocalId IS NULL")
    suspend fun keepOnlyExceptPending(keepIds: List<String>)

    /** Customer 360 — the empty-assignment sweep: same rule as
     *  keepOnlyExceptPending but without the (invalid) empty IN list. */
    @Query("DELETE FROM doctors WHERE pendingLocalId IS NULL")
    suspend fun clearExceptPending()

    @Query("DELETE FROM doctors WHERE id = :id")
    suspend fun deleteById(id: String)
}

/**
 * Customer 360 (phase 1) — cached physician↔clinic links. Read-only mirror
 * of the server's CustomerLink rows that reference customers ASSIGNED to
 * this rep (the server masks everything else). Replaced whole-table on
 * every sync (no local edits to arbitrate — same pattern as planned visits).
 */
@Entity(
    tableName = "customer_links",
    indices = [Index("clinicId"), Index("physicianId")],
)
data class CustomerLinkEntity(
    @PrimaryKey val id: String,
    val clinicId: String,
    val physicianId: String,
    val clinicName: String? = null,
    val physicianName: String? = null,
    val note: String? = null,
    val active: Boolean = true,
)

@Dao
interface CustomerLinkDao {
    @Query("SELECT * FROM customer_links WHERE clinicId = :clinicId AND active = 1")
    suspend fun byClinic(clinicId: String): List<CustomerLinkEntity>

    @Query("SELECT * FROM customer_links WHERE physicianId = :physicianId AND active = 1")
    suspend fun byPhysician(physicianId: String): List<CustomerLinkEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(items: List<CustomerLinkEntity>)

    @Query("DELETE FROM customer_links")
    suspend fun clear()

    /** Backup & Restore — full-table read for the JSON export. */
    @Query("SELECT * FROM customer_links")
    suspend fun all(): List<CustomerLinkEntity>
}

/**
 * Customer 360 (phase 1) — offline cache of the customer 360 profile
 * response (visits, purchase summary, links) so the profile page opens
 * OFFLINE with the last synced state. One row per customer; `payload` is
 * the raw server JSON; `fetchedAt` powers the honest «آخرین به‌روزرسانی»
 * banner. A profile never blocks on this cache — online refresh replaces
 * it atomically.
 */
@Entity(tableName = "customer_profiles")
data class CustomerProfileCache(
    @PrimaryKey val customerId: String,
    val payload: String,
    val fetchedAt: Long = System.currentTimeMillis(),
)

@Dao
interface CustomerProfileDao {
    @Query("SELECT * FROM customer_profiles WHERE customerId = :customerId")
    suspend fun byId(customerId: String): CustomerProfileCache?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(cache: CustomerProfileCache)

    @Query("DELETE FROM customer_profiles")
    suspend fun clear()

    /** Backup & Restore — full-table read (export) + batch write (import). */
    @Query("SELECT * FROM customer_profiles")
    suspend fun all(): List<CustomerProfileCache>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(items: List<CustomerProfileCache>)
}

/**
 * Customer 360 (phase 1) — OFFLINE create/edit/link queue for customers.
 * Same durability contract as the check-in queue:
 *  * localId (UUID) is the idempotency key — the server's create path
 *    stores it on the customer row (appLocalId) and returns the existing
 *    row on replay, so a crash mid-sync can never create a duplicate;
 *  * rows are deleted ONLY after the server confirmed them (or after a
 *    PERMANENT 4xx rejection — recorded with the Persian error text);
 *  * status lifecycle: pending → sending → (confirmed | failed).
 *
 * op: "create" — payload carries the full new-customer form; a TEMP doctor
 *                row (id "local-<uuid>", assigned=false, pendingLocalId=uuid)
 *                is visible in the local list immediately.
 *      "edit"  — payload carries the changed fields + the client's known
 *                updatedAt (LWW); the local row is updated optimistically.
 *      "link"  — payload carries clinicId/physicianId/note.
 */
const val CUSTOP_STATUS_PENDING = "pending"
const val CUSTOP_STATUS_SENDING = "sending"
const val CUSTOP_STATUS_FAILED = "failed"

@Entity(tableName = "pending_customer_ops", indices = [Index("status"), Index("customerId")])
data class PendingCustomerOp(
    @PrimaryKey(autoGenerate = true) val uid: Long = 0,
    val localId: String,               // UUID — idempotency key (create/link)
    val op: String,                    // create | edit | link
    val customerId: String? = null,    // null for create (server assigns id)
    val payload: String,               // JSON form data
    val createdAt: Long = System.currentTimeMillis(),
    val attempts: Int = 0,
    val lastError: String? = null,
    val status: String = CUSTOP_STATUS_PENDING,
)

@Dao
interface PendingCustomerOpDao {
    @Query("SELECT * FROM pending_customer_ops ORDER BY createdAt")
    suspend fun all(): List<PendingCustomerOp>

    @Query("SELECT COUNT(*) FROM pending_customer_ops WHERE status != 'failed'")
    suspend fun pendingCount(): Int

    @Query("SELECT * FROM pending_customer_ops WHERE status = 'failed' ORDER BY createdAt")
    suspend fun failed(): List<PendingCustomerOp>

    @Query("SELECT * FROM pending_customer_ops WHERE status != 'failed' ORDER BY createdAt")
    suspend fun pending(): List<PendingCustomerOp>

    /** crash recovery — anything marked sending goes back to pending */
    @Query("UPDATE pending_customer_ops SET status = 'pending' WHERE status = 'sending'")
    suspend fun resetSending(): Int

    @Query("UPDATE pending_customer_ops SET status = 'pending' WHERE status = 'failed'")
    suspend fun requeueFailed(): Int

    @Insert
    suspend fun insert(op: PendingCustomerOp): Long

    @Update
    suspend fun update(op: PendingCustomerOp)

    @Query("DELETE FROM pending_customer_ops WHERE uid = :uid")
    suspend fun deleteById(uid: Long)

    @Query("DELETE FROM pending_customer_ops")
    suspend fun clearAll()
}

/**
 * Offline queue entry — the heart of "data never gets lost".
 * v1.9.1: localId is a UUID used for server-side idempotency (anti double-submit).
 * G-6 (phase 1 / task 2): accuracy = GPS accuracy in meters for the queued
 * fix (null when the device reported none). lat/lng null = no location —
 * the server then records the event as explicitly location-missing (the
 * customer's coordinates are NEVER used as a substitute).
 * Package 1 (phase 2 / task 3): explicit lifecycle status so the app can
 * distinguish LOCAL (pending), IN-FLIGHT (sending) and PERMANENTLY FAILED
 * (failed). A 4xx answer from the server (customer deleted, checkout without
 * an open visit, strict-radius rejection…) marks the item 'failed' — the
 * event data is kept for the user to read/retry, but it no longer blocks the
 * rest of the queue (the old code retried such items forever and 'break'-ed
 * the whole flush — root cause of the "stuck queue" report).
 */
const val QUEUE_STATUS_PENDING = "pending"
const val QUEUE_STATUS_SENDING = "sending"
const val QUEUE_STATUS_FAILED = "failed"

@Entity(tableName = "pending_checkins")
data class PendingCheckin(
    @PrimaryKey(autoGenerate = true) val uid: Long = 0,
    val localId: String,               // UUID — idempotency key
    val kind: String,                  // "checkin" | "checkout"
    val customerId: String? = null,    // checkin only
    val note: String,
    val voicePath: String? = null,     // LEGACY single local file path (pre-v13 rows)
    /** mission 12 / item 9 — JSON array of local voice file paths (multiple
     *  recordings per event). Null on legacy rows (see [voiceFiles]). */
    val voicePaths: String? = null,
    /** Phase 19 (mission item 3) — JSON array of local PHOTO file paths
     *  (check-in / check-out images). Null when the event has no photos. */
    val photoPaths: String? = null,
    val lat: Double? = null,
    val lng: Double? = null,
    val accuracy: Double? = null,      // G-6: GPS accuracy (meters)
    val createdAt: Long = System.currentTimeMillis(),
    val attempts: Int = 0,
    val lastError: String? = null,
    val status: String = QUEUE_STATUS_PENDING, // pending | sending | failed
) {
    /** mission 12 / item 9 — every local voice file of this item, old and
     *  new: the v13 JSON array when present, else the legacy single path.
     *  Missing files are filtered by the callers (upload/delete paths). */
    fun voiceFiles(): List<File> {
        voicePaths?.let { json ->
            val out = ArrayList<File>()
            try {
                val arr = org.json.JSONArray(json)
                for (i in 0 until arr.length()) {
                    val p = arr.optString(i)
                    if (p.isNotEmpty() && p != "null") out.add(File(p))
                }
            } catch (_: Exception) { /* corrupt JSON → fall back below */ }
            if (out.isNotEmpty()) return out
        }
        return voicePath?.takeIf { it.isNotEmpty() }?.let { listOf(File(it)) } ?: emptyList()
    }

    /** Phase 19 (mission item 3) — every local photo file of this item
     *  (the compressed JPEG copies the picker produced). Missing files
     *  are filtered by the callers, exactly like the voices. */
    fun photoFiles(): List<File> {
        val json = photoPaths ?: return emptyList()
        val out = ArrayList<File>()
        try {
            val arr = org.json.JSONArray(json)
            for (i in 0 until arr.length()) {
                val p = arr.optString(i)
                if (p.isNotEmpty() && p != "null") out.add(File(p))
            }
        } catch (_: Exception) { }
        return out
    }
}

@Dao
interface PendingCheckinDao {
    @Query("SELECT * FROM pending_checkins ORDER BY createdAt")
    suspend fun all(): List<PendingCheckin>

    @Query("SELECT COUNT(*) FROM pending_checkins")
    suspend fun count(): Int

    /** Package 1: transport backlog = waiting + in-flight (excludes failed). */
    @Query("SELECT COUNT(*) FROM pending_checkins WHERE status != 'failed'")
    suspend fun pendingCount(): Int

    /** Package 1: permanently failed items (kept with their error text). */
    @Query("SELECT COUNT(*) FROM pending_checkins WHERE status = 'failed'")
    suspend fun failedCount(): Int

    @Query("SELECT * FROM pending_checkins WHERE status = 'failed' ORDER BY createdAt")
    suspend fun failed(): List<PendingCheckin>

    /** Package 1: crash recovery — anything marked 'sending' by a process
     *  that died mid-upload goes back to 'pending' before a new flush. */
    @Query("UPDATE pending_checkins SET status = 'pending' WHERE status = 'sending'")
    suspend fun resetSending(): Int

    /** Package 1: manual retry of failed items (safe — server localId
     *  idempotency makes a replay of an already-recorded event a no-op). */
    @Query("UPDATE pending_checkins SET status = 'pending' WHERE status = 'failed'")
    suspend fun requeueFailed(): Int

    @Insert
    suspend fun insert(item: PendingCheckin): Long

    @Update
    suspend fun update(item: PendingCheckin)

    @Delete
    suspend fun delete(item: PendingCheckin)

    @Query("DELETE FROM pending_checkins WHERE uid = :uid")
    suspend fun deleteById(uid: Long)

    /** phase 2 / §5 (dev.4) — drop the whole offline queue (a server
     *  switch to a DIFFERENT database makes every queued item not the new
     *  server's business; the user confirms with the exact count first). */
    @Query("DELETE FROM pending_checkins")
    suspend fun clearAll()

    @Query("SELECT COUNT(*) FROM pending_checkins WHERE kind = 'checkin' AND customerId = :customerId AND createdAt > :since")
    suspend fun recentCount(customerId: String, since: Long): Int

    /** mission item 6 — read one item back by its idempotency key (the
     *  submit dialogs use this to surface the SERVER's Persian rejection
     *  text — e.g. the 422 geofence message with the exact distance and
     *  allowed radius — instead of a generic sync error). */
    @Query("SELECT * FROM pending_checkins WHERE localId = :localId LIMIT 1")
    suspend fun byLocalId(localId: String): PendingCheckin?
}

/**
 * Planned visit cached from the server (phase 2 / task 2).
 *
 * READ-ONLY cache: the app can never write a plan — status 'done' is set
 * exclusively by the server's check-in linkage, so the local table is a
 * mirror of the last successful sync, nothing more. A sync REPLACES the
 * whole table (plans for the requested window arrive complete from the
 * server; there is no LWW to arbitrate because there is no local edit).
 *
 * All display fields are server-computed mirrors (dayKey / timeLocal /
 * visitStartLocal) — the device never does timezone arithmetic on plan
 * times, so a device clock or timezone can never shift a plan to another
 * day. Customer data is denormalized here (NOT joined with `doctors`)
 * because plans may reference customers that are no longer assigned —
 * those arrive from the server already MASKED (name/address/phone null,
 * customerAssigned=false).
 */
@Entity(tableName = "planned_visits", indices = [Index("dayKey")])
data class PlannedVisitEntity(
    @PrimaryKey val id: String,
    val customerId: String,
    val dayKey: String,               // server-local YYYY-MM-DD — canonical grouping key
    val timeLocal: String,            // server-local HH:mm — rendered verbatim
    val scheduledAtMs: Long,          // epoch ms — ordering only
    val durationMin: Int,
    val priority: String,             // low | normal | high
    val status: String,               // scheduled | done | cancelled | needs_reschedule
    val note: String? = null,
    val visitId: String? = null,      // linked REAL visit (set by the server only)
    val visitStartLocal: String? = null,
    val visitOpen: Boolean = false,
    val overdue: Boolean = false,     // computed on the SERVER clock — every device agrees
    val customerName: String? = null, // null when the customer is no longer assigned (masked)
    val customerType: String? = null,
    val customerAddress: String? = null,
    val customerPhone: String? = null,
    val customerAssigned: Boolean = false,
)

@Dao
interface PlannedVisitDao {
    @Query("SELECT * FROM planned_visits WHERE dayKey = :dayKey ORDER BY timeLocal")
    suspend fun byDay(dayKey: String): List<PlannedVisitEntity>

    /** mission item 3 — notification tap-through: find the exact plan the
     *  notification is about (any cached day), to jump to its day + row. */
    @Query("SELECT * FROM planned_visits WHERE id = :id LIMIT 1")
    suspend fun byId(id: String): PlannedVisitEntity?

    @Query("SELECT COUNT(*) FROM planned_visits")
    suspend fun count(): Int

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(items: List<PlannedVisitEntity>)

    @Query("DELETE FROM planned_visits")
    suspend fun clear()

    /** Backup & Restore — full-table read for the JSON export. */
    @Query("SELECT * FROM planned_visits ORDER BY scheduledAtMs")
    suspend fun all(): List<PlannedVisitEntity>
}

/**
 * Location track points — phase 3.
 *
 * v1.9.1..dev.4 kept these purely LOCAL (never uploaded, blindly purged
 * after 24h). Phase 3 turns them into an upload queue with the same
 * durability rules as the check-in queue:
 *  - localId (UUID) is the idempotency key — a replay after a crash
 *    mid-upload can never create a duplicate server row.
 *  - rows are deleted ONLY after the server confirmed them (or after a
 *    PERMANENT 400 rejection — structurally invalid data). Internet cuts
 *    never lose data silently: there is NO time-based purge any more.
 *  - legacy rows from pre-dev.5 installs (localId == "") get a UUID
 *    assigned at upload time (they were never uploaded by old versions,
 *    so fresh ids are duplicate-safe).
 */
@Entity(tableName = "pending_locations")
data class PendingLocation(
    @PrimaryKey(autoGenerate = true) val uid: Long = 0,
    val localId: String = "",
    val lat: Double,
    val lng: Double,
    val accuracy: Double? = null,   // GPS accuracy in meters, when known
    val createdAt: Long = System.currentTimeMillis(),
)

@Dao
interface PendingLocationDao {
    @Insert
    suspend fun insert(loc: PendingLocation): Long

    @Query("SELECT * FROM pending_locations ORDER BY createdAt DESC LIMIT 1")
    suspend fun last(): PendingLocation?

    /** oldest-first batch for upload (order preserved — route history) */
    @Query("SELECT * FROM pending_locations ORDER BY createdAt ASC LIMIT :limit")
    suspend fun oldest(limit: Int): List<PendingLocation>

    /** Backup & Restore — full-table read for the JSON export. */
    @Query("SELECT * FROM pending_locations ORDER BY createdAt ASC")
    suspend fun all(): List<PendingLocation>

    /** delete server-confirmed (or permanently rejected) rows by primary key */
    @Query("DELETE FROM pending_locations WHERE uid IN (:uids)")
    suspend fun deleteByUids(uids: List<Long>)

    /** assign the idempotency id to a legacy row before its first upload */
    @Query("UPDATE pending_locations SET localId = :localId WHERE uid = :uid")
    suspend fun assignLocalId(uid: Long, localId: String)

    @Query("SELECT COUNT(*) FROM pending_locations")
    suspend fun count(): Int

    /** full wipe — ONLY on logout / server change to a different database
     *  (the rows belong to the old server's employee) */
    @Query("DELETE FROM pending_locations")
    suspend fun clear()
}

/**
 * Operational events — mission item 10 (Oct 31).
 *
 * The DEVICE half of the admin's «گزارش رویدادها»: meaningful operational
 * events (offline-queue lifecycle, notification display results, location
 * permission changes) are recorded locally and uploaded in IDEMPOTENT
 * batches (POST /api/app/events; localId is the idempotency key — a replay
 * after a crash mid-ack counts as a duplicate server-side, never a second
 * logical row). Rows are deleted ONLY after the server acknowledged them;
 * an internet cut never loses an event silently.
 *
 * Recorded events are deliberately NARROW (supervision-relevant only) —
 * never page opens or routine polls, and never secrets.
 */
@Entity(tableName = "op_events", indices = [Index("createdAt")])
data class OpEventEntity(
    @PrimaryKey(autoGenerate = true) val uid: Long = 0,
    val localId: String,               // UUID — idempotency key for upload
    val type: String,                  // fixed taxonomy (server-validated)
    val status: String = "success",    // success | failed
    val createdAt: Long = System.currentTimeMillis(), // DEVICE time of the event
    val errorCode: String? = null,
    val message: String? = null,       // SAFE summary — no secrets, ever
    val relatedType: String? = null,
    val relatedId: String? = null,
    val attempt: Int? = null,
)

@Dao
interface OpEventDao {
    @Insert
    suspend fun insert(e: OpEventEntity): Long

    /** oldest-first batch for upload (order preserved) */
    @Query("SELECT * FROM op_events ORDER BY createdAt ASC LIMIT :limit")
    suspend fun oldest(limit: Int): List<OpEventEntity>

    /** delete server-acknowledged (or permanently rejected) rows by pk */
    @Query("DELETE FROM op_events WHERE uid IN (:uids)")
    suspend fun deleteByUids(uids: List<Long>)

    @Query("SELECT COUNT(*) FROM op_events")
    suspend fun count(): Int

    /** Backup & Restore — full-table read for the JSON export. */
    @Query("SELECT * FROM op_events ORDER BY createdAt ASC")
    suspend fun all(): List<OpEventEntity>

    /** full wipe — ONLY on logout / server change (rows belong to the old
     *  server's employee; the queue clear confirms with the user first) */
    @Query("DELETE FROM op_events")
    suspend fun clear()
}

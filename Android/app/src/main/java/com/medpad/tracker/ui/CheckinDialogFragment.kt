package com.medpad.tracker.ui

import android.annotation.SuppressLint
import android.app.Dialog
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.LayoutInflater
import android.view.View
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.Spinner
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.fragment.app.DialogFragment
import com.google.android.material.textfield.TextInputEditText
import com.medpad.tracker.R
import java.io.File
import com.medpad.tracker.api.ApiClient
import com.medpad.tracker.db.AppDatabase
import com.medpad.tracker.db.Doctor
import com.medpad.tracker.location.DeviceGps
import com.medpad.tracker.sync.CheckinSync
import com.medpad.tracker.sync.PlansSync
import com.medpad.tracker.sync.TrackerContext
import com.medpad.tracker.voice.VoiceRecorder
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Locale

/**
 * Check-in dialog with text + voice.
 * v1.9.1: startNow() actually called, live recording timer, localId idempotency.
 * phase 2 / task 2: optional preselectCustomerId — when the dialog is opened
 * from a planned visit, the customer is preselected in the spinner (the
 * flow itself is UNCHANGED: same GPS/voice/queue/idempotency path).
 */
// Package 2 (crash hardening): ALL constructor params have defaults so Kotlin
// generates the no-arg constructor the framework needs to re-instantiate the
// fragment on configuration change (rotation). Without it, rotating the screen
// with the dialog open crashed the app ("Fragment could not be instantiated").
// After a rotation the dialog reappears without its callback — the cancel
// button still works and nothing is lost (the queue owns the data).
class CheckinDialogFragment(
    private val preselectCustomerId: String? = null,
    private val onDone: () -> Unit = {},
) : DialogFragment() {

    private val scope = CoroutineScope(Dispatchers.Main)
    private val handler = Handler(Looper.getMainLooper())
    private val recorder = VoiceRecorder(TrackerContext.app)

    // ── Phase 19 (mission item 3) — the photo picker. registerForActivityResult
    // MUST run before the fragment reaches CREATED — a field initializer is
    // the standing pattern. The strip re-renders on every change.
    private val photoPicker = PhotoPicker(
        fragment = this,
        onChanged = { renderPhotoStrip() },
        onError = { msg -> tvRecState?.text = msg },
    )
    private var boxPhotos: LinearLayout? = null
    private val recTicker = object : Runnable {
        override fun run() {
            val sec = ((System.currentTimeMillis() - startedAt) / 1000).toInt()
            tvRecState?.text = getString(R.string.recording, String.format(Locale.US, "%02d:%02d", sec / 60, sec % 60))
            handler.postDelayed(this, 500)
        }
    }
    private var startedAt = 0L
    private var tvRecState: TextView? = null
    private var btnRec: ImageButton? = null
    private var btnPlay: ImageButton? = null
    private var boxTakes: LinearLayout? = null
    private var doctors: List<Doctor> = emptyList()

    // mission item 8 — live device clock + plan-window comparison state
    private var tvClock: TextView? = null
    private var tvPlan: TextView? = null
    private val clockTicker = object : Runnable {
        override fun run() {
            renderClock()
            handler.postDelayed(this, 1_000)
        }
    }

    /** renders the CURRENT device time (the time the check-in will carry —
     *  distinct from the server's final record time, which may differ on
     *  clock skew; the server stores both) */
    private fun renderClock() {
        val cal = java.util.Calendar.getInstance().apply {
            timeZone = java.util.TimeZone.getTimeZone("Asia/Tehran")
        }
        val time = "%02d:%02d:%02d".format(
            cal.get(java.util.Calendar.HOUR_OF_DAY),
            cal.get(java.util.Calendar.MINUTE),
            cal.get(java.util.Calendar.SECOND),
        )
        val j = JalaliDate.fromGregorian(
            cal.get(java.util.Calendar.YEAR),
            cal.get(java.util.Calendar.MONTH) + 1,
            cal.get(java.util.Calendar.DAY_OF_MONTH),
        )
        tvClock?.text = getString(R.string.checkin_now_time, time, JalaliDate.formatFa(j))
    }

    /** mission item 8 — compare NOW with TODAY's plan for the SELECTED
     *  customer: the window, the status (early / on-time / late with the
     *  exact minutes) or an explicit «بدون برنامه» (no deviation is ever
     *  computed for a plan that does not exist). */
    private fun refreshPlanStatus(spCustomer: android.widget.Spinner) {
        val cus = doctors.getOrNull(spCustomer.selectedItemPosition)
        val tv = tvPlan ?: return
        if (cus == null) {
            tv.text = ""
            tv.visibility = android.view.View.GONE
            return
        }
        scope.launch {
            val today = PlansSync.serverToday().ifEmpty { PlansSync.deviceDayKey(0) }
            val plans = withContext(Dispatchers.IO) {
                try {
                    AppDatabase.get(TrackerContext.app).plannedVisitDao().byDay(today)
                } catch (_: Exception) {
                    emptyList()
                }
            }
            val plan = PlanWindow.findPlan(plans, cus.id, today)
            withContext(Dispatchers.Main) {
                if (plan == null) {
                    tv.text = getString(R.string.checkin_planless)
                    tv.setTextColor(0xFF57534E.toInt())
                    tv.visibility = android.view.View.VISIBLE
                    return@withContext
                }
                val a = PlanWindow.assess(System.currentTimeMillis(), plan.scheduledAtMs, plan.durationMin)
                val startCal = java.util.Calendar.getInstance().apply {
                    timeZone = java.util.TimeZone.getTimeZone("Asia/Tehran")
                    timeInMillis = plan.scheduledAtMs
                }
                val endCal = java.util.Calendar.getInstance().apply {
                    timeZone = java.util.TimeZone.getTimeZone("Asia/Tehran")
                    timeInMillis = a.planEndMs
                }
                val windowLabel = "%02d:%02d تا %02d:%02d".format(
                    startCal.get(java.util.Calendar.HOUR_OF_DAY), startCal.get(java.util.Calendar.MINUTE),
                    endCal.get(java.util.Calendar.HOUR_OF_DAY), endCal.get(java.util.Calendar.MINUTE),
                )
                val statusLabel = when (a.status) {
                    PlanWindow.Status.EARLY -> getString(R.string.checkin_plan_early, a.diffMinutes.toString())
                    PlanWindow.Status.ON_TIME -> getString(R.string.checkin_plan_ontime)
                    PlanWindow.Status.LATE -> getString(R.string.checkin_plan_late, a.diffMinutes.toString())
                }
                tv.text = getString(R.string.checkin_plan_window, windowLabel, statusLabel)
                tv.setTextColor(
                    when (a.status) {
                        PlanWindow.Status.ON_TIME -> 0xFF166534.toInt()
                        PlanWindow.Status.EARLY -> 0xFF92400E.toInt()
                        PlanWindow.Status.LATE -> 0xFFB91C1C.toInt()
                    },
                )
                tv.visibility = android.view.View.VISIBLE
            }
        }
    }

    @SuppressLint("InflateParams")
    override fun onCreateDialog(savedInstanceState: Bundle?): Dialog {
        val view = LayoutInflater.from(requireContext()).inflate(R.layout.dialog_checkin, null)
        tvRecState = view.findViewById(R.id.tvRecState)
        btnRec = view.findViewById(R.id.btnRec)
        btnPlay = view.findViewById(R.id.btnPlay)
        boxTakes = view.findViewById(R.id.boxTakes)
        // mission 12 / item 5 — the shared voice section is OPTIONAL here
        // (the server contract: check-in voice is optional, checkout's is
        // required) — the label says so up front, the same rule the server
        // enforces.
        tvRecState?.text = getString(R.string.record_voice_optional)

        // ── Phase 19 (mission item 3) — the PHOTO section: camera + gallery
        // pickers + a live multi-image preview strip (removable). Added
        // programmatically (the committed layout stays untouched for
        // translation compat), right under the voice section.
        (view as? android.view.ViewGroup)?.let { vg ->
            val pad = (6 * resources.displayMetrics.density).toInt()
            val row = LinearLayout(requireContext()).apply {
                orientation = LinearLayout.VERTICAL
            }
            val btns = LinearLayout(requireContext()).apply {
                orientation = LinearLayout.HORIZONTAL
            }
            fun smallButton(label: String, onClick: () -> Unit): Button = Button(requireContext()).apply {
                text = label
                isAllCaps = false
                textSize = 12f
                minHeight = 0
                minWidth = 0
                setPadding(pad * 2, pad / 2, pad * 2, pad / 2)
                setOnClickListener { onClick() }
            }
            val tvLabel = TextView(requireContext()).apply {
                text = getString(R.string.photo_section)
                textSize = 13f
                setPadding(0, pad, 0, 0)
            }
            btns.addView(smallButton(getString(R.string.photo_take_camera)) { photoPicker.openCamera() })
            btns.addView(smallButton(getString(R.string.photo_pick_gallery)) { photoPicker.openGallery() })
            boxPhotos = LinearLayout(requireContext()).apply {
                orientation = LinearLayout.HORIZONTAL
            }
            row.addView(tvLabel)
            row.addView(btns)
            row.addView(boxPhotos)
            vg.addView(row, vg.childCount)
        }

        // mission item 8 — a live device clock + the plan-window comparison
        // sit at the TOP of the form (before the customer spinner): the rep
        // sees the exact time the check-in will carry and the plan status
        // BEFORE confirming. The views are added programmatically to keep
        // the committed layout untouched for older-translations compat.
        (view as? android.view.ViewGroup)?.let { vg ->
            val pad = (6 * resources.displayMetrics.density).toInt()
            tvClock = TextView(requireContext()).apply {
                textSize = 14f
                setTypeface(null, android.graphics.Typeface.BOLD)
                setPadding(0, 0, 0, pad)
            }
            tvPlan = TextView(requireContext()).apply {
                textSize = 13f
                setPadding(0, 0, 0, pad)
            }
            vg.addView(tvClock, 1) // right under the dialog title
            vg.addView(tvPlan, 2)
        }
        renderClock()
        handler.postDelayed(clockTicker, 1_000)

        val spCustomer = view.findViewById<Spinner>(R.id.spCustomer)
        val edNote = view.findViewById<TextInputEditText>(R.id.edNote)
        val btnCancel = view.findViewById<Button>(R.id.btnCancel)
        val btnSubmit = view.findViewById<Button>(R.id.btnSubmit)
        val progress = view.findViewById<ProgressBar>(R.id.progress)

        scope.launch {
            doctors = withContext(Dispatchers.IO) {
                AppDatabase.get(TrackerContext.app).doctorDao().assigned()
            }
            if (doctors.isEmpty()) {
                tvRecState?.text = getString(R.string.no_customers_yet)
            } else {
                val adapter = ArrayAdapter(requireContext(), android.R.layout.simple_spinner_dropdown_item, doctors.map { it.fullName })
                spCustomer.adapter = adapter
                // phase 2 / task 2: opened from a planned visit → preselect its
                // customer (only if it is still in the assigned list; a masked /
                // unassigned customer is surfaced honestly instead)
                preselectCustomerId?.let { pid ->
                    val idx = doctors.indexOfFirst { it.id == pid }
                    if (idx >= 0) spCustomer.setSelection(idx)
                    else tvRecState?.text = getString(R.string.plan_customer_not_in_list)
                }
                // mission item 8 — re-assess the plan window whenever the
                // customer selection changes (and once at open)
                refreshPlanStatus(spCustomer)
                spCustomer.onItemSelectedListener = object : android.widget.AdapterView.OnItemSelectedListener {
                    override fun onItemSelected(p: android.widget.AdapterView<*>?, v: android.view.View?, pos: Int, id: Long) {
                        refreshPlanStatus(spCustomer)
                    }
                    override fun onNothingSelected(p: android.widget.AdapterView<*>?) {}
                }
            }
        }

        btnRec?.setOnClickListener {
            if (recorder.isRecording) {
                stopRec()
            } else {
                // v1.9.1: real call — recording starts even when permission pre-granted
                if (recorder.startNow()) {
                    startedAt = System.currentTimeMillis()
                    btnRec?.setImageResource(R.drawable.ic_stop)
                    btnRec?.setBackgroundResource(R.drawable.rec_active)
                    handler.post(recTicker)
                } else {
                    // mission 12 / item 10 — the recorder never started;
                    // honest reason, nothing registered
                    tvRecState?.text = getString(R.string.voice_start_failed)
                    scope.launch {
                        com.medpad.tracker.sync.OpEvents.record(
                            type = "voice.invalid",
                            status = "failed",
                            errorCode = recorder.lastInvalidReason,
                            message = "شروع ضبط ناموفق بود",
                        )
                    }
                }
            }
        }

        btnPlay?.setOnClickListener {
            // mission 12 / item 9 — quick preview of the LATEST take
            btnPlay?.isEnabled = false
            recorder.play(recorder.currentFile, onDone = { btnPlay?.isEnabled = true }, onError = {
                btnPlay?.isEnabled = true
                tvRecState?.text = getString(R.string.voice_play_failed)
            })
        }

        btnCancel.setOnClickListener {
            recorder.discard()
            dismiss()
        }

        btnSubmit.setOnClickListener {
            val cus = doctors.getOrNull(spCustomer.selectedItemPosition)
            if (cus == null) {
                tvRecState?.text = getString(R.string.need_customer)
                return@setOnClickListener
            }
            // mission 12 / item 10 — NEVER attach a file that is still being
            // written: finalize the active take first (a mid-write upload
            // used to produce unplayable server-side files)
            recorder.stopIfRecording()
            renderTakes()
            val voices = recorder.takes.map { it.file }
            btnSubmit.isEnabled = false
            progress.visibility = View.VISIBLE
            scope.launch {
                // mission item 6 — track the item so a PERMANENT server
                // rejection (e.g. 422 geofence: «فاصلهٔ شما … بیشتر از شعاع
                // مجاز چک‌این …») surfaces its Persian text HERE, in the
                // dialog, instead of a generic sync error buried in the
                // queue screen.
                var serverError: String? = null
                var enqueued = false
                val ok = try {
                    withContext(Dispatchers.IO) {
                        // G-6 (phase 1 / task 2): the REAL device GPS fix (with
                        // accuracy), or NO location at all — the customer's
                        // coordinates are never sent as the employee position.
                        val fix = DeviceGps.snapshot()
                        val item = CheckinSync.enqueue(
                            "checkin", cus.id, edNote.text.toString(), voices,
                            fix?.lat, fix?.lng, fix?.accuracyM,
                            photoFiles = photoPicker.files(),
                        )
                        enqueued = true
                        CheckinSync.flush() >= 0
                        val after = CheckinSync.itemByLocalId(item.localId)
                        if (after != null && after.status == com.medpad.tracker.db.QUEUE_STATUS_FAILED) {
                            serverError = after.lastError
                        }
                        after == null // confirmed by the server → left the queue
                    }
                } catch (e: Exception) {
                    false
                }
                // mission 12 / item 10 — the queue item now owns the files
                // (whether the flush succeeded or the item is waiting/failed):
                // a later dialog cancel must never delete files a queued
                // item still points at. Main-thread hand-over.
                if (enqueued) recorder.handOverTakes()
                if (enqueued) photoPicker.handOver()
                recorder.release()
                progress.visibility = View.GONE
                if (ok) {
                    onDone()
                    dismiss()
                } else {
                    btnSubmit.isEnabled = true
                    tvRecState?.text = serverError ?: getString(R.string.sync_error)
                }
            }
        }

        return AlertDialog.Builder(requireContext())
            .setView(view)
            .create()
    }

    private fun stopRec() {
        // mission 12 / item 10 — FINALIZING with the validity gate: a take
        // registers only when stop() returned cleanly AND the file is
        // non-empty; a 0-byte/failed take is discarded with its honest
        // reason (and lands in the admin's op-event log).
        val ms = recorder.stop()
        handler.removeCallbacks(recTicker)
        btnRec?.setImageResource(R.drawable.ic_mic)
        btnRec?.setBackgroundResource(R.drawable.voice_btn_bg)
        if (ms <= 0 || recorder.state == VoiceRecorder.State.FAILED) {
            val reason = recorder.lastInvalidReason ?: "empty"
            tvRecState?.text = getString(R.string.voice_invalid, reason)
            renderTakes()
            scope.launch {
                com.medpad.tracker.sync.OpEvents.record(
                    type = "voice.invalid",
                    status = "failed",
                    errorCode = reason,
                    relatedType = "checkin",
                    message = "ضبط نامعتبر — در صف ثبت نشد",
                )
            }
            return
        }
        val sec = ms / 1000
        tvRecState?.text = getString(
            R.string.voice_recorded_more,
            String.format(Locale.US, "%02d:%02d", sec / 60, sec % 60),
        )
        renderTakes()
    }

    /** Phase 19 (mission item 3) — the photo preview strip: a thumbnail
     *  per attached image with a remove button (the mission's multi-image
     *  preview). Submitting sends ALL remaining images. */
    private fun renderPhotoStrip() {
        val box = boxPhotos ?: return
        box.removeAllViews()
        val size = (56 * resources.displayMetrics.density).toInt()
        val pad = (4 * resources.displayMetrics.density).toInt()
        for (f in photoPicker.files()) {
            val cell = LinearLayout(requireContext()).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(pad, pad, pad, pad)
            }
            val iv = android.widget.ImageView(requireContext()).apply {
                layoutParams = LinearLayout.LayoutParams(size, size)
                scaleType = android.widget.ImageView.ScaleType.CENTER_CROP
                setImageBitmap(decodeThumb(f, size))
            }
            val del = Button(requireContext()).apply {
                text = getString(R.string.photo_remove)
                textSize = 10f
                isAllCaps = false
                minHeight = 0
                minWidth = 0
                setPadding(pad, 0, pad, 0)
                setOnClickListener { photoPicker.remove(f) }
            }
            cell.addView(iv)
            cell.addView(del)
            box.addView(cell)
        }
    }

    private fun decodeThumb(f: File, size: Int): android.graphics.Bitmap? = try {
        val opts = android.graphics.BitmapFactory.Options().apply {
            inJustDecodeBounds = true
        }
        android.graphics.BitmapFactory.decodeFile(f.absolutePath, opts)
        var sample = 1
        while (opts.outWidth / (sample * 2) >= size || opts.outHeight / (sample * 2) >= size) sample *= 2
        android.graphics.BitmapFactory.decodeFile(
            f.absolutePath,
            android.graphics.BitmapFactory.Options().apply { inSampleSize = sample },
        )
    } catch (_: Exception) {
        null
    }

    /** mission 12 / item 9 — the takes list: one row per validated recording
     *  (number, duration, preview, delete). Deleting one take never touches
     *  the others; the submit sends ALL remaining takes. */
    private fun renderTakes() {
        val box = boxTakes ?: return
        box.removeAllViews()
        val pad = (4 * resources.displayMetrics.density).toInt()
        recorder.takes.forEachIndexed { idx, take ->
            val row = LinearLayout(requireContext()).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = android.view.Gravity.CENTER_VERTICAL
                setPadding(0, pad, 0, pad)
            }
            val sec = take.durationMs / 1000
            val label = TextView(requireContext()).apply {
                text = getString(
                    R.string.voice_take_label,
                    (idx + 1).toString(),
                    String.format(Locale.US, "%02d:%02d", sec / 60, sec % 60),
                )
                textSize = 13f
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            val btnPlayTake = ImageButton(requireContext()).apply {
                setImageResource(R.drawable.ic_play)
                background = null
                contentDescription = getString(R.string.play)
                setOnClickListener {
                    recorder.play(take.file, onError = {
                        tvRecState?.text = getString(R.string.voice_play_failed)
                    })
                }
            }
            val btnDel = android.widget.Button(requireContext()).apply {
                text = getString(R.string.voice_take_delete)
                textSize = 12f
                isAllCaps = false
                minHeight = 0
                minWidth = 0
                setPadding(pad * 3, pad, pad * 3, pad)
                setOnClickListener {
                    recorder.removeTake(take)
                    renderTakes()
                }
            }
            row.addView(label)
            row.addView(btnPlayTake)
            row.addView(btnDel)
            box.addView(row)
        }
        btnPlay?.visibility = if (recorder.takes.isNotEmpty()) View.VISIBLE else View.GONE
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        recorder.release()
        super.onDestroy()
    }

    override fun onStop() {
        // mission item 8 — stop the 1s clock ticker when the dialog is not
        // visible (battery honesty)
        handler.removeCallbacks(clockTicker)
        super.onStop()
    }
}

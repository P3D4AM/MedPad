package com.medpad.tracker.ui

import android.content.Intent
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.HorizontalScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import com.medpad.tracker.R
import com.medpad.tracker.api.ApiClient
import com.medpad.tracker.db.AppDatabase
import com.medpad.tracker.db.Doctor
import com.medpad.tracker.sync.Customers360
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Customer 360 (phase 1) — the customers list screen.
 *
 * v1.9.16-dev.11 (mission part 5) — the SERVER-SIDE ADVANCED SEARCH:
 * a «جستجوی سرور» chip toggles a server-search mode that hits the SAME
 * shared engine the panel uses (GET /api/app/customers/search) with the
 * employee's app token — G-1 scoped, Persian-normalized (ي/ي/ك/ك + digits
 * folding), server-paginated (25 per page, honest «نتیجه‌های بیشتر»
 * footer, §1.2 page clamping). Design rules:
 *
 *  - LOCAL memory search stays the DEFAULT and the offline fallback —
 *    a server error falls back to it with an honest banner, never a spin;
 *  - typing is debounced 350ms; only the LAST query wins;
 *  - a tap on a result that is NOT in the local cache first runs ONE
 *    unique sync of that customer (Customers360.loadProfile — fetch +
 *    cache) and THEN opens the 360 profile;
 *  - the status line shows the real total/page numbers the server
 *    reported — never an invented count.
 */
class CustomersActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_OPEN_CREATE = "medpad.extra.OPEN_CREATE"
        /** the dev.11 server-search debounce window (ms). */
        private const val SEARCH_DEBOUNCE_MS = 350L
    }

    private val scope = CoroutineScope(Dispatchers.Main)
    private lateinit var recycler: RecyclerView
    private lateinit var tvEmpty: TextView
    private lateinit var tvQueueBanner: TextView
    private lateinit var adapter: CustomersAdapter
    private lateinit var hitsAdapter: ServerHitsAdapter

    private var all: List<Doctor> = emptyList()
    private var query = ""
    private var fType = "all"     // all | doctor | clinic | pharmacy | other
    private var fActive = "all"   // all | active | inactive

    // ── v1.9.16-dev.11 — server-search mode state ─────────────────────
    /** true = hits from the server engine; false (default) = local cache. */
    private var serverMode = false
    private var serverHits: MutableList<ApiClient.ServerHit> = mutableListOf()
    private var serverTotal = 0
    private var serverPage = 1
    private var serverHasMore = false
    /** generation counter — only the LAST issued search may render. */
    private var searchGen = 0
    private val debounce = Handler(Looper.getMainLooper())

    // filter chip pair: (key, label, tint color)
    private data class Chip(val key: String, val label: String, val tint: Int)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_customers)

        findViewById<android.view.View>(R.id.btnBack).setOnClickListener { finish() }
        findViewById<android.view.View>(R.id.btnAdd).setOnClickListener {
            CustomerFormDialog.show(this, null)
        }

        recycler = findViewById(R.id.recycler)
        tvEmpty = findViewById(R.id.tvEmpty)
        tvQueueBanner = findViewById(R.id.tvQueueBanner)
        adapter = CustomersAdapter()
        hitsAdapter = ServerHitsAdapter()
        recycler.layoutManager = LinearLayoutManager(this)
        recycler.adapter = adapter

        (findViewById<android.view.View>(R.id.edSearch) as? android.widget.EditText)?.addTextChangedListener(object : android.text.TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun afterTextChanged(s: android.text.Editable?) {
                query = s?.toString()?.trim().orEmpty()
                if (serverMode) scheduleServerSearch() else applyFilter()
            }
        })

        buildChips()

        // opened from the home card's long-press / direct create intent
        if (intent.getBooleanExtra(EXTRA_OPEN_CREATE, false)) {
            CustomerFormDialog.show(this, null)
        }
    }

    override fun onResume() {
        super.onResume()
        reload()
        // resume = a flush opportunity (same rule as the home screen)
        scope.launch(Dispatchers.IO) {
            try { Customers360.flush() } catch (_: Exception) { }
            withContext(Dispatchers.Main) { reload() }
        }
    }

    private fun reload() {
        scope.launch {
            val (rows, waiting, failed) = withContext(Dispatchers.IO) {
                val db = AppDatabase.get(this@CustomersActivity)
                Triple(db.doctorDao().all(), Customers360.pendingCount(), Customers360.failedItems().size)
            }
            all = rows
            when {
                failed > 0 -> {
                    tvQueueBanner.text = getString(R.string.customers_queue_failed, failed.toString())
                    tvQueueBanner.setTextColor(ContextCompat.getColor(this@CustomersActivity, R.color.status_err))
                    tvQueueBanner.visibility = View.VISIBLE
                }
                waiting > 0 -> {
                    tvQueueBanner.text = getString(R.string.customers_queue_waiting, waiting.toString())
                    tvQueueBanner.setTextColor(ContextCompat.getColor(this@CustomersActivity, R.color.status_warn))
                    tvQueueBanner.visibility = View.VISIBLE
                }
                else -> if (!serverMode) tvQueueBanner.visibility = View.GONE
            }
            if (!serverMode) applyFilter()
        }
    }

    /** type + status filter chips — a horizontal row of small toggle buttons. */
    private fun buildChips() {
        val box = findViewById<android.widget.LinearLayout>(R.id.boxChips)
        box.removeAllViews()
        val pad = (10 * resources.displayMetrics.density).toInt()

        fun chip(label: String, selected: Boolean, tint: Int, onClick: () -> Unit): Button {
            val b = Button(this).apply {
                text = label
                isAllCaps = false
                textSize = 12f
                minHeight = 0
                minWidth = 0
                setPadding(pad, pad / 2, pad, pad / 2)
                gravity = Gravity.CENTER
                val lp = android.widget.LinearLayout.LayoutParams(
                    android.widget.LinearLayout.LayoutParams.WRAP_CONTENT,
                    android.widget.LinearLayout.LayoutParams.WRAP_CONTENT,
                )
                lp.marginEnd = pad / 2
                layoutParams = lp
                if (selected) {
                    setTextColor(0xFFFFFFFF.toInt())
                    background.setTint(tint)
                } else {
                    setTextColor(ContextCompat.getColor(this@CustomersActivity, R.color.gray_500))
                    background.setTint(ContextCompat.getColor(this@CustomersActivity, R.color.gray_200))
                }
                setOnClickListener { onClick() }
            }
            return b
        }

        val types = listOf(
            "all" to getString(R.string.filter_all),
            "doctor" to getString(R.string.type_doctor),
            "clinic" to getString(R.string.type_clinic),
            "pharmacy" to getString(R.string.type_pharmacy),
            "other" to getString(R.string.type_other),
        )
        types.forEach { (k, label) ->
            box.addView(chip(label, fType == k, 0xFF2563EB.toInt()) {
                fType = k; buildChips(); if (serverMode) scheduleServerSearch() else applyFilter()
            })
        }
        box.addView(chip(getString(R.string.filter_active_only), fActive == "active", 0xFF059669.toInt()) {
            fActive = if (fActive == "active") "all" else "active"; buildChips(); if (serverMode) scheduleServerSearch() else applyFilter()
        })
        // ── v1.9.16-dev.11 — the server-search mode chip (mission §5) ──
        box.addView(chip(getString(R.string.search_server_chip), serverMode, 0xFF7C3AED.toInt()) {
            serverMode = !serverMode
            serverHits.clear(); serverTotal = 0; serverPage = 1; serverHasMore = false
            buildChips()
            if (serverMode) {
                scheduleServerSearch(immediate = true)
            } else {
                tvQueueBanner.visibility = View.GONE
                recycler.adapter = adapter
                applyFilter()
            }
        })
    }

    // ── v1.9.16-dev.11 — the server-search mode ─────────────────────────
    //
    // One debounced (350ms) trigger per keystroke burst; page navigation is
    // immediate. Only the LAST generation may render (stale responses are
    // dropped). Any failure falls back to the LOCAL cache filter with an
    // honest Persian banner — never a silent empty list.

    private fun scheduleServerSearch(immediate: Boolean = false) {
        debounce.removeCallbacksAndMessages(null)
        if (!serverMode) return
        if (immediate) serverSearch(1) else debounce.postDelayed({ serverSearch(1) }, SEARCH_DEBOUNCE_MS)
    }

    private fun serverSearch(page: Int) {
        if (!serverMode) return
        val gen = ++searchGen
        // honest in-flight status (only when we are still the latest intent)
        if (gen == searchGen && page == 1) {
            tvQueueBanner.text = "…"
            tvQueueBanner.setTextColor(ContextCompat.getColor(this, R.color.gray_500))
            tvQueueBanner.visibility = View.VISIBLE
        }
        scope.launch {
            try {
                val resp = withContext(Dispatchers.IO) {
                    ApiClient.searchCustomers(query, page = page, pageSize = 25)
                }
                if (gen != searchGen) return@launch // a newer search superseded us
                val hits = ApiClient.hitsOf(resp)
                if (page == 1) serverHits.clear()
                serverHits.addAll(hits)
                serverTotal = resp.optInt("total", serverHits.size)
                serverPage = resp.optInt("page", page)
                serverHasMore = serverPage < resp.optInt("pages", 1)
                renderServerHits()
            } catch (e: Exception) {
                if (gen != searchGen) return@launch
                // honest fallback: local memory results + a visible reason
                tvQueueBanner.text = getString(R.string.search_server_error)
                tvQueueBanner.setTextColor(ContextCompat.getColor(this@CustomersActivity, R.color.status_err))
                tvQueueBanner.visibility = View.VISIBLE
                serverMode = false
                buildChips()
                recycler.adapter = adapter
                applyFilter()
            }
        }
    }

    private fun renderServerHits() {
        recycler.adapter = hitsAdapter
        hitsAdapter.notifyDataSetChanged()
        tvQueueBanner.text = getString(
            R.string.search_server_status,
            serverHits.size.toString(), serverTotal.toString(), serverPage.toString(),
        )
        tvQueueBanner.setTextColor(ContextCompat.getColor(this, R.color.gray_500))
        tvQueueBanner.visibility = View.VISIBLE
        tvEmpty.visibility = if (serverHits.isEmpty()) View.VISIBLE else View.GONE
        tvEmpty.setText(R.string.search_server_empty)
    }

    private fun applyFilter() {
        val q = query.replace(Regex("\\s+"), " ")
        val list = all.filter { d ->
            if (fType != "all" && d.type != fType) return@filter false
            if (fActive == "active" && !d.active) return@filter false
            if (q.isEmpty()) return@filter true
            val hay = listOfNotNull(
                d.name, d.lastName, d.phone, d.phone2, d.address, d.city,
                d.district, d.specialty, d.title,
            ).joinToString(" ")
            hay.contains(q)
        }
        adapter.items = list
        adapter.notifyDataSetChanged()
        tvEmpty.setText(R.string.customers_empty)
        tvEmpty.visibility = if (list.isEmpty()) View.VISIBLE else View.GONE
        recycler.visibility = if (list.isEmpty()) View.GONE else View.VISIBLE
    }

    // ── the local list adapter ────────────────────────────
    inner class CustomersAdapter : RecyclerView.Adapter<CustomersAdapter.VH>() {
        var items: List<Doctor> = emptyList()

        inner class VH(v: View) : RecyclerView.ViewHolder(v) {
            val tvBadgeType: TextView = v.findViewById(R.id.tvBadgeType)
            val tvBadgeState: TextView = v.findViewById(R.id.tvBadgeState)
            val tvName: TextView = v.findViewById(R.id.tvName)
            val tvSub: TextView = v.findViewById(R.id.tvSub)
        }

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH =
            VH(LayoutInflater.from(parent.context).inflate(R.layout.item_customer, parent, false))

        override fun getItemCount() = items.size

        override fun onBindViewHolder(h: VH, pos: Int) {
            val d = items[pos]
            h.tvBadgeType.text = when (d.type) {
                "doctor" -> getString(R.string.type_doctor)
                "clinic" -> getString(R.string.type_clinic)
                "pharmacy" -> getString(R.string.type_pharmacy)
                else -> getString(R.string.type_other)
            }
            // state badge: offline-pending / inactive
            when {
                d.pendingLocalId != null -> {
                    h.tvBadgeState.text = getString(R.string.customer_pending_sync)
                    h.tvBadgeState.setTextColor(ContextCompat.getColor(this@CustomersActivity, R.color.status_warn))
                    h.tvBadgeState.setBackgroundResource(R.drawable.bg_badge_amber)
                    h.tvBadgeState.visibility = View.VISIBLE
                }
                !d.active -> {
                    h.tvBadgeState.text = getString(R.string.customer_inactive)
                    h.tvBadgeState.setTextColor(ContextCompat.getColor(this@CustomersActivity, R.color.status_err))
                    h.tvBadgeState.setBackgroundResource(R.drawable.bg_badge_red)
                    h.tvBadgeState.visibility = View.VISIBLE
                }
                else -> h.tvBadgeState.visibility = View.GONE
            }
            h.tvName.text = d.fullName
            val sub = mutableListOf<String>()
            if (!d.specialty.isNullOrEmpty()) sub.add(d.specialty)
            if (!d.city.isNullOrEmpty()) sub.add(d.city)
            if (!d.phone.isNullOrEmpty()) sub.add(d.phone)
            h.tvSub.text = sub.joinToString(" · ")
            h.itemView.setOnClickListener {
                // 360 profile — assigned OR own offline-created rows only;
                // unassigned server rows are not in the local cache anyway
                startActivity(
                    Intent(this@CustomersActivity, CustomerProfileActivity::class.java)
                        .putExtra(CustomerProfileActivity.EXTRA_CUSTOMER_ID, d.id)
                )
            }
            h.itemView.setOnLongClickListener {
                CustomerFormDialog.show(this@CustomersActivity, d) { reload() }
                true
            }
        }
    }

    // ── v1.9.16-dev.11 — the server hits adapter (mission §5) ───────────
    //
    // Same row layout; the LAST row (when more pages exist) is the honest
    // «نتیجه‌های بیشتر» footer that loads the next 25. A tap on a hit:
    // already-cached → straight to the profile; not cached → ONE unique
    // sync (Customers360.loadProfile — fetch + cache) then the profile.

    inner class ServerHitsAdapter : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
        // (fix v1.9.16-dev.13: Kotlin forbids companion objects inside inner
        // classes — the two view-type constants are plain instance vals.)
        private val TYPE_HIT = 0
        private val TYPE_MORE = 1

        inner class HitVH(v: View) : RecyclerView.ViewHolder(v) {
            val tvBadgeType: TextView = v.findViewById(R.id.tvBadgeType)
            val tvBadgeState: TextView = v.findViewById(R.id.tvBadgeState)
            val tvName: TextView = v.findViewById(R.id.tvName)
            val tvSub: TextView = v.findViewById(R.id.tvSub)
        }

        override fun getItemViewType(pos: Int): Int =
            if (serverHasMore && pos == serverHits.size) TYPE_MORE else TYPE_HIT

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder =
            if (viewType == TYPE_MORE) {
                // a plain full-width button row (no custom layout needed)
                val ctx = parent.context
                val b = Button(ctx).apply {
                    text = getString(R.string.search_server_more)
                    isAllCaps = false
                    layoutParams = RecyclerView.LayoutParams(
                        RecyclerView.LayoutParams.MATCH_PARENT, RecyclerView.LayoutParams.WRAP_CONTENT,
                    )
                }
                object : RecyclerView.ViewHolder(b) {}
            } else {
                HitVH(LayoutInflater.from(parent.context).inflate(R.layout.item_customer, parent, false))
            }

        override fun getItemCount(): Int = serverHits.size + if (serverHasMore) 1 else 0

        override fun onBindViewHolder(h: RecyclerView.ViewHolder, pos: Int) {
            if (getItemViewType(pos) == TYPE_MORE) {
                (h.itemView as? Button)?.setOnClickListener { serverSearch(serverPage + 1) }
                return
            }
            val hit = serverHits[pos]
            val h2 = h as HitVH
            h2.tvBadgeType.text = when (hit.type) {
                "doctor" -> getString(R.string.type_doctor)
                "clinic" -> getString(R.string.type_clinic)
                "pharmacy" -> getString(R.string.type_pharmacy)
                else -> getString(R.string.type_other)
            }
            h2.tvBadgeState.visibility = if (!hit.active) {
                h2.tvBadgeState.text = getString(R.string.customer_inactive)
                h2.tvBadgeState.setTextColor(ContextCompat.getColor(this@CustomersActivity, R.color.status_err))
                h2.tvBadgeState.setBackgroundResource(R.drawable.bg_badge_red)
                View.VISIBLE
            } else View.GONE
            h2.tvName.text = hit.fullName
            val sub = mutableListOf<String>()
            if (!hit.specialty.isNullOrEmpty()) sub.add(hit.specialty)
            if (!hit.city.isNullOrEmpty()) sub.add(hit.city)
            if (!hit.phone.isNullOrEmpty()) sub.add(hit.phone)
            h2.tvSub.text = sub.joinToString(" · ")
            h.itemView.setOnClickListener { openHit(hit) }
        }
    }

    /** open a server hit — cached rows go straight; uncached rows run ONE
     *  unique sync (profile fetch + cache) before the 360 profile opens. */
    private fun openHit(hit: ApiClient.ServerHit) {
        scope.launch {
            val cached = withContext(Dispatchers.IO) {
                try {
                    AppDatabase.get(this@CustomersActivity).doctorDao()
                        .byId(hit.id) != null
                } catch (_: Exception) {
                    false
                }
            }
            if (!cached) {
                Toast.makeText(this@CustomersActivity, R.string.search_server_opening, Toast.LENGTH_SHORT).show()
                withContext(Dispatchers.IO) {
                    try { Customers360.loadProfile(hit.id) } catch (_: Exception) { }
                }
            }
            startActivity(
                Intent(this@CustomersActivity, CustomerProfileActivity::class.java)
                    .putExtra(CustomerProfileActivity.EXTRA_CUSTOMER_ID, hit.id)
            )
        }
    }
}
